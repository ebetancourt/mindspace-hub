// The ctx connector code runs with. It holds the decrypted credential in a
// closure and exposes only a signed fetch, so connectors never see a secret.
import type { Db } from '@mindspace-hub/db'
import { schema, withTenant } from '@mindspace-hub/db'
import { type Connector, type Ctx, type OAuth2Static, UpstreamError } from '@mindspace-hub/sdk'
import { and, eq, sql } from 'drizzle-orm'
import type { Secrets } from './secrets.ts'
import { type SessionSecret, sessionAuthFor, sessionCtx, type StorageState, mergeState } from './session.ts'
import { formSignIn } from './sign-in.ts'
import { type McpTokenClient, readJson } from './mcp-auth.ts'
import { checkHost, checkUrl, guardedDispatcher, guardedFetch } from './ssrf.ts'

/** What `credentials.ciphertext` decrypts to. OAuth: tokens (MCP discovery: and the client that refreshes them).
 * API key: the connect form's fields. Session: see session.ts. */
export type OAuthSecret = { accessToken: string; refreshToken?: string; mcp?: McpTokenClient }
export type ApiKeySecret = Record<string, string>

export type CtxDeps = { db: Db; secrets: Secrets; /** Playwright server for ctx.browser (BROWSER_WS_URL). */ browserWsUrl?: string }
/** baseUrl: the connection's own, for a connector with an `instance` (connections.settings.baseUrl). */
export type ConnectionRef = { id: string; workspaceId: string; baseUrl?: string }

/** The connection can't be used until the person connects it again. */
export class NeedsReconnect extends Error {}

/** Refresh this long before the upstream expiry, so a token doesn't die mid-request. */
const SKEW_MS = 60_000

/** Loads the connection's credential (refreshing an expired OAuth token) and returns a signed ctx. */
export async function buildCtx(deps: CtxDeps, connector: Connector, connection: ConnectionRef): Promise<Ctx> {
  const secret = await loadSecret(deps, connector, connection)
  if (connector.auth.kind === 'session') return buildSessionCtx(deps, connector, secret as SessionSecret, connection)
  return signedCtx(connector, secret, connection)
}

/** A session ctx, checked live first. A dead session signs in again with saved form fields if the person kept
 * them; otherwise the connection moves to needs_reconnect. */
async function buildSessionCtx({ db, secrets, browserWsUrl }: CtxDeps, connector: Connector, secret: SessionSecret, conn: ConnectionRef): Promise<Ctx> {
  if (connector.auth.kind !== 'session') throw new Error(`${connector.id}: not a session connector`)
  const auth = sessionAuthFor(connector.auth, conn.baseUrl)
  const where = eq(schema.credentials.connectionId, conn.id)
  const save = (before: StorageState, after: StorageState) =>
    withTenant(db, conn.workspaceId, async (tx) => {
      await tx.execute(sql`set local lock_timeout = '15s'`)
      const [row] = await tx.select().from(schema.credentials).where(where).for('update')
      if (!row) throw new Error(`no credential for connection ${conn.id}`)
      const current = secrets.decrypt(row) as SessionSecret
      // Merged under the lock, so concurrent calls keep each other's cookies and an identical change writes once.
      const merged = mergeState(current.state, before, after)
      if (merged) await tx.update(schema.credentials).set(secrets.encrypt({ ...current, state: merged })).where(where)
      return merged ?? current.state
    })
  const open = (state: StorageState) =>
    sessionCtx({ connectorId: connector.id, connectionId: conn.id, auth, state, save, resolve: (url) => resolve(connector, url, conn.baseUrl), browserWsUrl, guard: guardFor(connector) })
  let session = open(secret.state)
  if (!(await session.alive())) {
    const fresh = secret.form && browserWsUrl ? await formSignIn(browserWsUrl, auth, secret.form).catch(() => null) : null
    if (fresh) session = open(await save(secret.state, fresh))
    else {
      const lastError = 'signed out: sign in again'
      await withTenant(db, conn.workspaceId, (tx) =>
        tx
          .update(schema.connections)
          .set({ status: 'needs_reconnect', lastError })
          .where(and(eq(schema.connections.id, conn.id), eq(schema.connections.status, 'active'))),
      )
      throw new NeedsReconnect(lastError)
    }
  }
  return { connectionId: conn.id, workspaceId: conn.workspaceId, fetch: session.fetch, json: jsonVia(connector, session.fetch), browser: session.browser }
}

/** A session on an address the person typed goes through the SSRF guard; declared domains are the connector's own. */
const guardFor = (connector: Connector) => (connector.instance ? (u: URL) => checkHost(u.hostname) : undefined)

/** For the sign-in: identify() on a just-captured session, before a connection row exists. `state()` is the
 * session as identify() left it (a site may set cookies on the way). */
export function sessionCtxFromState(connector: Connector, state: StorageState, baseUrl: string | undefined, browserWsUrl: string) {
  if (connector.auth.kind !== 'session') throw new Error(`${connector.id}: not a session connector`)
  let current = state
  const session = sessionCtx({
    connectorId: connector.id,
    connectionId: '',
    auth: sessionAuthFor(connector.auth, baseUrl),
    state,
    save: async (before, after) => (current = mergeState(current, before, after) ?? current),
    resolve: (url) => resolve(connector, url, baseUrl),
    browserWsUrl,
    guard: guardFor(connector),
  })
  const ctx: Ctx = { connectionId: '', workspaceId: '', fetch: session.fetch, json: jsonVia(connector, session.fetch), browser: session.browser }
  return { ctx, state: () => current }
}

/** For the connect flows: run identify() with a fresh token before a connection row exists. */
export function buildCtxFromToken(connector: Connector, token: OAuthSecret | ApiKeySecret, baseUrl?: string): Ctx {
  return signedCtx(connector, token, { id: '', workspaceId: '', baseUrl })
}

async function loadSecret({ db, secrets }: CtxDeps, connector: Connector, conn: ConnectionRef) {
  const where = eq(schema.credentials.connectionId, conn.id)
  const expired = (row: { expiresAt: Date | null }) => !!row.expiresAt && row.expiresAt.getTime() - SKEW_MS <= Date.now()

  const result = await withTenant(db, conn.workspaceId, async (tx) => {
    const [row] = await tx.select().from(schema.credentials).where(where)
    if (!row) throw new Error(`no credential for connection ${conn.id}`)
    if (!expired(row)) return { secret: secrets.decrypt(row) }

    // Serialize refreshes: the first caller exchanges, the rest wait here and then see a fresh row.
    // Bounds each wait behind a slow token endpoint (per lock attempt, not in total).
    await tx.execute(sql`set local lock_timeout = '15s'`)
    const [locked] = await tx.select().from(schema.credentials).where(where).for('update')
    if (!locked) throw new Error(`no credential for connection ${conn.id}`)
    const current = secrets.decrypt(locked) as OAuthSecret
    if (!expired(locked)) return { secret: current }
    // A caller queued behind a rejected refresh must not exchange the dead token again.
    const [connRow] = await tx
      .select({ status: schema.connections.status, lastError: schema.connections.lastError })
      .from(schema.connections)
      .where(eq(schema.connections.id, conn.id))
    if (!connRow) throw new Error(`no connection ${conn.id}`)
    if (connRow.status === 'needs_reconnect' || connRow.status === 'disabled') return { error: connRow.lastError ?? `connection is ${connRow.status}` }

    const refreshed = await refresh(connector, current)
    if ('error' in refreshed) {
      // Committed with the transaction; the caller throws after it.
      if (refreshed.forgetClient) await tx.delete(schema.oauthClients).where(eq(schema.oauthClients.clientId, refreshed.forgetClient))
      await tx
        .update(schema.connections)
        .set({ status: 'needs_reconnect', lastError: refreshed.error })
        .where(and(eq(schema.connections.id, conn.id), eq(schema.connections.status, 'active'))) // never undo a concurrent disable
      return refreshed
    }
    await tx
      .update(schema.credentials)
      .set({ ...secrets.encrypt(refreshed.secret), expiresAt: refreshed.expiresAt })
      .where(where)
    return { secret: refreshed.secret }
  })
  if ('error' in result) throw new NeedsReconnect(result.error)
  return result.secret
}

/** The connector's OAuth client from the env, one pair per connector: MINDSPACE_GOOGLE_CLIENT_ID, … */
export function oauthClient(connector: Connector): { id: string; secret?: string } | undefined {
  const prefix = `MINDSPACE_${connector.id.toUpperCase().replaceAll('-', '_')}_CLIENT_`
  const id = process.env[`${prefix}ID`]
  return id ? { id, secret: process.env[`${prefix}SECRET`] || undefined } : undefined
}

type Refreshed = { secret: OAuthSecret; expiresAt: Date | null } | { error: string; forgetClient?: string }

async function refresh(connector: Connector, current: OAuthSecret): Promise<Refreshed> {
  const auth = connector.auth
  if (auth.kind !== 'oauth2') throw new Error(`${connector.id}: cannot refresh ${auth.kind} credentials`)
  // MCP discovery: the token endpoint and client came from the server at connect time, so they go through the SSRF guard.
  const mcp = 'discover' in auth ? current.mcp : undefined
  if ('discover' in auth && !mcp) throw new Error(`${connector.id}: credential has no MCP client`)
  if (!current.refreshToken) return { error: 'access token expired and there is no refresh token' }

  const client = mcp ? { id: mcp.clientId, secret: mcp.clientSecret } : oauthClient(connector)
  if (!client) throw new Error(`${connector.id}: no OAuth client configured`)
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: current.refreshToken, client_id: client.id })
  if (client.secret) body.set('client_secret', client.secret)
  if (mcp) body.set('resource', mcp.resource)

  // The row lock is held across this call, so it is bounded and never redirected.
  const init = { method: 'POST', body, headers: { accept: 'application/json' } }
  const res = mcp
    ? await guardedFetch(new URL(mcp.tokenUrl), init)
    : await fetch(credentialSafe(connector, new URL((auth as OAuth2Static).tokenUrl)), { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) })
  const json = ((mcp ? await readJson(res).catch(() => null) : await res.json().catch(() => null)) ?? {}) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string }
  if (json.error === 'invalid_grant') return { error: 'refresh token rejected (invalid_grant): connect the account again' }
  // A discovered server that forgot our registered client: reconnecting registers a new one.
  if (mcp && json.error === 'invalid_client') return { error: 'the MCP server no longer knows this client (invalid_client): connect the account again', forgetClient: mcp.clientId }
  if (!res.ok || !json.access_token) throw new Error(`${connector.id}: token refresh failed with ${res.status} ${json.error ?? ''}`.trim())
  return {
    // Providers that rotate refresh tokens send a new one; the rest keep the old.
    secret: { ...current, accessToken: json.access_token, refreshToken: json.refresh_token ?? current.refreshToken },
    expiresAt: json.expires_in ? new Date(Date.now() + json.expires_in * 1000) : null,
  }
}

function signedCtx(connector: Connector, secret: unknown, conn: ConnectionRef): Ctx {
  const auth = connector.auth
  // An API key's template, filled from the connect form's fields. Errors name the field, never its value.
  const fill = (template: string) =>
    template.replace(/\{(\w+)\}/g, (_, f: string) => {
      const v = (secret as ApiKeySecret)[f]
      if (typeof v !== 'string') throw new Error(`${connector.id}: credential has no "${f}" field`)
      return v
    })
  const sign = (headers: Headers, target: URL) => {
    if (auth.kind === 'oauth2') return headers.set('authorization', `Bearer ${(secret as OAuthSecret).accessToken}`)
    if (auth.kind !== 'api_key') throw new Error(`${connector.id}: session credentials need buildCtx`)
    const set: [string, string][] = Object.entries(auth.headers ?? {}).map(([name, t]) => [name, fill(t)])
    if (auth.header && auth.format !== undefined) set.push([auth.header, fill(auth.format)])
    if (auth.basic) {
      const user = fill(auth.basic.user)
      if (user.includes(':')) throw new Error(`${connector.id}: the Basic user name may not contain ":"`)
      set.push(['authorization', `Basic ${Buffer.from(`${user}:${fill(auth.basic.pass)}`).toString('base64')}`])
    }
    for (const [name, value] of set) {
      try {
        headers.set(name, value)
      } catch {
        throw new Error(`${connector.id}: credential is not a valid header value`) // the TypeError would quote the key
      }
    }
    if (auth.query) withQuery(target, Object.entries(auth.query).map(([name, t]) => [name, fill(t)]))
  }

  const fetchSigned = async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    // ponytail: a redirect fails rather than carry the credential to another origin (undici keeps
    // custom headers like an API key across origins). Follow same-origin hops by hand when a connector needs it.
    const target = resolve(connector, url, conn.baseUrl)
    sign(headers, target)
    checkUrl(target) // an IP literal; a hostname is checked by the dispatcher's DNS lookup
    // A slow upstream can't hold a request open for undici's 5-minute default.
    const signal = init?.signal ?? AbortSignal.timeout(30_000)
    const res = await fetch(target, { ...init, headers, signal, redirect: 'error', dispatcher: guardedDispatcher } as RequestInit)
    if (!(auth.kind === 'api_key' && auth.query)) return res
    // A query-string key would show in res.url: hand connector code a copy without one. The pipe locks the original
    // body, which undici would otherwise cancel when the original Response is garbage collected.
    // new Response() takes only 200-599 (an upstream may send 999): such a status is an upstream failure.
    if (res.status < 200 || res.status > 599) throw new UpstreamError(res.status, `${connector.id}: ${init?.method ?? 'GET'} ${url} returned ${res.status}`)
    // No statusText: a non-ASCII reason phrase (allowed on the wire) is not a valid ByteString for new Response().
    return new Response(res.body?.pipeThrough(new TransformStream()) ?? null, { status: res.status, headers: res.headers })
  }

  return {
    connectionId: conn.id,
    workspaceId: conn.workspaceId,
    fetch: fetchSigned,
    json: jsonVia(connector, fetchSigned),
    browser: () => Promise.reject(new Error(`${connector.id}: ctx.browser needs session auth`)),
  }
}

/** How long a 429 asks us to wait, in seconds: the Retry-After header (seconds or a date), else Todoist's
 * `error_extra.retry_after` in the body. Undefined when it doesn't say. */
async function retryAfter(res: Response): Promise<number | undefined> {
  const header = res.headers.get('retry-after')
  const seconds = header === null ? NaN : /^\d+$/.test(header) ? Number(header) : Math.ceil((Date.parse(header) - Date.now()) / 1000)
  if (Number.isFinite(seconds)) return Math.max(0, seconds)
  const body = await res.json().catch(() => null)
  const said = (body as { error_extra?: { retry_after?: unknown } } | null)?.error_extra?.retry_after
  return typeof said === 'number' && Number.isFinite(said) && said >= 0 ? Math.ceil(said) : undefined
}

/** ctx.json: fetch, throw on non-2xx, parse. An empty body (a 204) is null; a body that isn't JSON throws. */
const jsonVia =
  (connector: Connector, fetch: Ctx['fetch']): Ctx['json'] =>
  async <T>(url: string, init?: RequestInit) => {
    const res = await fetch(url, init)
    const said = `${connector.id}: ${init?.method ?? 'GET'} ${url} returned ${res.status}`
    if (res.status === 429) throw new UpstreamError(429, said, await retryAfter(res))
    if (!res.ok) throw new UpstreamError(res.status, said)
    const text = await res.text()
    if (!text) return null as T
    try {
      return JSON.parse(text) as T
    } catch {
      throw new UpstreamError(res.status, `${said} with a body that is not JSON`)
    }
  }

/** Puts `params` in the URL's query, replacing any of the same name and leaving the rest exactly as they were. */
function withQuery(target: URL, params: [string, string][]) {
  const names = new Set(params.map(([n]) => n))
  const kept = target.search.slice(1).split('&').filter((p) => p && !names.has([...new URLSearchParams(p).keys()][0] ?? ''))
  target.search = [...kept, ...params.map(([n, v]) => `${encodeURIComponent(n)}=${encodeURIComponent(v)}`)].join('&')
}

/** Relative URLs append to baseUrl (keeping its path); '' is baseUrl itself. Credentials only travel over https, or plain http to loopback. */
function resolve(connector: Connector, url: string, connectionBaseUrl?: string): URL {
  const baseUrl = connectionBaseUrl ?? connector.baseUrl
  let target: URL
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) target = new URL(url)
  else if (baseUrl) target = new URL(url ? baseUrl.replace(/\/$/, '') + (url.startsWith('/') ? url : `/${url}`) : baseUrl) // '' is the base URL itself
  else throw new Error(`${connector.id}: relative URL ${url} but no baseUrl`)
  return credentialSafe(connector, target)
}

export function credentialSafe(connector: Connector, target: URL): URL {
  // fetch refuses a URL with user:pass@ and quotes it, signed query and all, in its error.
  if (target.username || target.password) throw new Error(`${connector.id}: refusing a URL with a user name or password in it`)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && loopback)) {
    throw new Error(`${connector.id}: refusing to send credentials to ${target.protocol}//${target.host}`)
  }
  return target
}
