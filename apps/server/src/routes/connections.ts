// The workspace's connections: connect (OAuth, API key or browser sign-in), list, label, disconnect. Every
// query runs under withTenant with the session's workspace, so another
// workspace's row is a 404.
import { createHash, randomBytes } from 'node:crypto'
import { connectorById } from '@mindspace-hub/connectors'
import { schema, withTenant } from '@mindspace-hub/db'
import type { Connector, Ctx, Identity, Instance, OAuth2Static } from '@mindspace-hub/sdk'
import { asc, eq } from 'drizzle-orm'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { App, Deps } from '../app.ts'
import { scheduleSync, syncQueue, unscheduleSync } from '../jobs/sync.ts'
import { type ApiKeySecret, buildCtxFromToken, credentialSafe, oauthClient, type OAuthSecret, sessionCtxFromState } from '../services/ctx.ts'
import { type SessionSecret, sessionAuthFor } from '../services/session.ts'
import { Input, type SignIn, startSignIn } from '../services/sign-in.ts'
import { forgetMcpClient, type McpAuth, mcpClient, readJson, startMcpAuth } from '../services/mcp-auth.ts'
import { checkHost, guardedFetch } from '../services/ssrf.ts'
import { limiter, sessionOf } from './auth.ts'

const { connections, credentials } = schema

/** A started OAuth connect, in Redis under oauth:<state> for 10 minutes, used once. `mcp`: what MCP discovery
 * found (no secret: the client's lives in oauth_clients), and the MCP server's address for an instance connector. */
type Pending = {
  workspaceId: string
  userId: string
  connectorId: string
  verifier: string
  mcp?: Pick<McpAuth, 'issuer' | 'tokenEndpoint' | 'resource' | 'scope' | 'clientId'> & { baseUrl?: string }
}
/** A started browser sign-in, in Redis under signin:<state> for 10 minutes, used once by the WebSocket. */
type PendingSignIn = { workspaceId: string; userId: string; connectorId: string; baseUrl?: string }
const STATE_TTL_S = 600

const Connection = z.object({
  id: z.uuid(),
  connectorId: z.string(),
  /** The upstream account, from the connector's identify(): e.g. an email. */
  displayName: z.string(),
  label: z.string().nullable(),
  status: z.enum(['active', 'needs_reconnect', 'disabled', 'error']),
  lastSyncAt: z.iso.datetime().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.iso.datetime(),
})
const Err = z.object({ error: z.string() })
const Params = z.object({ id: z.uuid() })

const columns = {
  id: connections.id,
  connectorId: connections.connectorId,
  displayName: connections.displayName,
  label: connections.label,
  status: connections.status,
  lastSyncAt: connections.lastSyncAt,
  lastError: connections.lastError,
  createdAt: connections.createdAt,
}
const view = (r: { lastSyncAt: Date | null; createdAt: Date } & Omit<z.infer<typeof Connection>, 'lastSyncAt' | 'createdAt'>) => ({
  ...r,
  lastSyncAt: r.lastSyncAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
})

export async function connectionRoutes(app: App, deps: Deps) {
  const { db } = deps
  const tags = ['Connections']

  const allow = limiter(deps.redis)
  const redirectUri = `${deps.env.PUBLIC_URL}/v1/oauth/callback`

  /** The session's workspace, or a 401. Web session only, like token management (#9): a bearer token gets 401 here. */
  async function workspaceOf(req: FastifyRequest, reply: FastifyReply) {
    const me = await sessionOf(deps, req)
    if (!me) void reply.code(401).send({ error: 'unauthenticated' })
    return me?.workspace.id
  }

  /** Upsert on (workspace, connector, external_account_id), so the same account
   * updates its row (connect again, or reconnect) and another account adds one.
   * With an instance, the account is keyed by its base URL too (two servers can
   * reuse an id), and the base URL goes into settings for ctx.fetch. */
  async function saveConnection(workspaceId: string, connector: Connector, identity: Identity, secret: OAuthSecret | ApiKeySecret | SessionSecret, expiresAt: Date | null, grantedScopes: string[], baseUrl?: string) {
    const sealed = deps.secrets.encrypt(secret)
    const externalAccountId = baseUrl ? `${baseUrl} ${identity.externalId}` : identity.externalId
    const settings = baseUrl ? { settings: { baseUrl } } : {}
    const row = await withTenant(db, workspaceId, async (tx) => {
      const [row] = await tx
        .insert(connections)
        .values({ workspaceId, connectorId: connector.id, externalAccountId, displayName: identity.name, grantedScopes, ...settings })
        .onConflictDoUpdate({
          target: [connections.workspaceId, connections.connectorId, connections.externalAccountId],
          set: { displayName: identity.name, grantedScopes, status: 'active', lastError: null, ...settings },
        })
        .returning(columns)
      await tx
        .insert(credentials)
        .values({ connectionId: row!.id, workspaceId, ...sealed, expiresAt })
        .onConflictDoUpdate({ target: credentials.connectionId, set: { ...sealed, expiresAt } })
      return row!
    })
    // After the commit, so the first run finds the connection. A reconnect upserts the same schedulers.
    // A failure here leaves the account connected; connecting it again schedules it.
    await scheduleSync(syncQueue(deps), connector, workspaceId, row.id).catch((err) => app.log.error({ err, connectionId: row.id }, 'scheduling sync failed'))
    return row
  }

  app.post(
    '/v1/connections',
    {
      schema: {
        operationId: 'connect',
        tags,
        summary: 'Connect an account',
        description:
          'OAuth connectors: returns 200 `{authorizeUrl}` to send the person to; the provider redirects back to `/v1/oauth/callback`, which stores the connection and redirects to `/?connected=<connectorId>` or `/?connect_error=<reason>`. API-key connectors: send `fields` (the catalogue\'s JSON Schema); the server checks them, runs identify() and returns 201 `{connection}`. Browser-session connectors: returns 202 `{signIn: {state}}`; the web app opens the WebSocket `/v1/connections/sign-in/{state}` within 10 minutes, from the same session, for the live sign-in view.',
        /** instance: the service's address, for a connector with an `instance` (catalogue). */
        body: z.object({ connectorId: z.string(), fields: z.record(z.string(), z.unknown()).optional(), instance: z.string().max(2048).optional() }),
        response: {
          200: z.object({ authorizeUrl: z.url() }),
          201: z.object({ connection: Connection }),
          202: z.object({ signIn: z.object({ state: z.string() }) }),
          400: Err.extend({ fields: z.record(z.string(), z.string()).optional() }),
          401: Err,
          403: Err,
          404: Err,
          429: Err,
        },
      },
    },
    async (req, reply) => {
      const me = await sessionOf(deps, req)
      if (!me) return reply.code(401).send({ error: 'unauthenticated' })
      const connector = connectorById(req.body.connectorId)
      if (!connector) return reply.code(404).send({ error: 'unknown_connector' })
      const auth = connector.auth
      // Each OAuth start parks a key in Redis (noeviction) and each API-key connect calls the
      // upstream, so a signed-in user gets 20 a minute.
      const limited = async () => !(await allow(`connect:user:${me.user.id}`, 20)) && reply.code(429).header('retry-after', 60).send({ error: 'rate_limited' })

      /** The connection's base URL from the address the person typed, checked against the SSRF guard. */
      const reachable = async (baseUrl: string | undefined) => {
        if (!baseUrl) return true
        try {
          await checkHost(new URL(baseUrl).hostname)
          return true
        } catch (e) {
          // One message for private and unresolvable alike, so it can't map internal DNS.
          req.log.warn({ err: e, connector: connector.id }, 'instance refused')
          void reply.code(400).send({ error: 'invalid_fields', fields: { instance: UNREACHABLE } })
          return false
        }
      }
      const at = connector.instance ? instanceBaseUrl(connector.instance, req.body.instance) : undefined
      const baseUrl = at && 'baseUrl' in at ? at.baseUrl : undefined

      if (auth.kind === 'session') {
        if (!deps.env.BROWSER_WS_URL) return reply.code(404).send({ error: 'not_configured' })
        if (at && 'error' in at) return reply.code(400).send({ error: 'invalid_fields', fields: { instance: at.error } })
        if ((await limited()) || !(await reachable(baseUrl))) return reply
        const state = randomBytes(32).toString('base64url')
        const pending: PendingSignIn = { workspaceId: me.workspace.id, userId: me.user.id, connectorId: connector.id, ...(baseUrl && { baseUrl }) }
        await deps.redis.set(`signin:${state}`, JSON.stringify(pending), 'EX', STATE_TTL_S)
        return reply.code(202).send({ signIn: { state } })
      }

      if (auth.kind === 'api_key') {
        const parsed = auth.fields.safeParse(req.body.fields ?? {})
        if (!parsed.success || (at && 'error' in at)) {
          const fields = Object.fromEntries(parsed.error?.issues.map((i) => [String(i.path[0] ?? ''), i.message]) ?? [])
          if (at && 'error' in at) fields.instance = at.error
          return reply.code(400).send({ error: 'invalid_fields', fields })
        }
        if ((await limited()) || !(await reachable(baseUrl))) return reply
        let identity
        try {
          identity = await identifyWith(connector, buildCtxFromToken(connector, parsed.data, baseUrl))
        } catch (e) {
          req.log.warn({ err: e, connector: connector.id }, 'identify failed')
          return reply.code(400).send({ error: 'identify_failed' })
        }
        const row = await saveConnection(me.workspace.id, connector, identity, parsed.data, null, [], baseUrl)
        return reply.code(201).send({ connection: view(row) })
      }

      if (auth.kind === 'oauth2' && 'discover' in auth) {
        // A query can narrow what the server allows (a project, read-only); dropping it would quietly widen access.
        // ponytail: refused, not carried; keep it in baseUrl and resolve() when a server people use needs it.
        if (connector.instance && req.body.instance?.includes('?')) return reply.code(400).send({ error: 'invalid_fields', fields: { instance: NO_QUERY } })
        if (at && 'error' in at) return reply.code(400).send({ error: 'invalid_fields', fields: { instance: at.error } })
        if ((await limited()) || !(await reachable(baseUrl))) return reply
        let found: McpAuth
        try {
          found = await startMcpAuth(deps, me.workspace.id, baseUrl ?? connector.mcp!.url!, redirectUri)
        } catch (e) {
          // One answer for every failure: what an upstream said, or which hosts resolve where, stays in the log.
          req.log.warn({ err: e, connector: connector.id }, 'MCP discovery failed')
          return reply.code(400).send(connector.instance ? { error: 'invalid_fields', fields: { instance: NOT_MCP } } : { error: 'discovery_failed' })
        }
        const state = randomBytes(32).toString('base64url')
        const verifier = randomBytes(32).toString('base64url')
        const { authorizationEndpoint, ...mcp } = found
        const pending: Pending = { workspaceId: me.workspace.id, userId: me.user.id, connectorId: connector.id, verifier, mcp: { ...mcp, ...(baseUrl && { baseUrl }) } }
        await deps.redis.set(`oauth:${state}`, JSON.stringify(pending), 'EX', STATE_TTL_S)
        const as = { authorizeUrl: authorizationEndpoint, scopes: found.scope ? [found.scope] : [], authorizeParams: { resource: found.resource } }
        return { authorizeUrl: authorizeUrl(as, found.clientId, redirectUri, state, verifier) }
      }

      if (auth.kind !== 'oauth2' || !('tokenUrl' in auth)) return reply.code(400).send({ error: 'unsupported_auth' })
      const client = oauthClient(connector)
      if (!client) return reply.code(404).send({ error: 'not_configured' })
      if (await limited()) return reply

      const state = randomBytes(32).toString('base64url')
      const verifier = randomBytes(32).toString('base64url')
      const pending: Pending = { workspaceId: me.workspace.id, userId: me.user.id, connectorId: connector.id, verifier }
      await deps.redis.set(`oauth:${state}`, JSON.stringify(pending), 'EX', STATE_TTL_S)
      return { authorizeUrl: authorizeUrl(auth, client.id, redirectUri, state, verifier) }
    },
  )

  app.get(
    '/v1/oauth/callback',
    {
      schema: {
        operationId: 'finishConnect',
        tags,
        summary: 'The provider redirects here; stores the connection and redirects to the app',
        querystring: z.object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional() }),
      },
    },
    async (req, reply) => {
      const fail = (why: string) => reply.redirect(`/?connect_error=${why}`)
      // Every outcome is a redirect: this is a top-level navigation, so a raw 500 would strand the person.
      try {
        // Single use: a replayed or expired state finds nothing.
        const raw = req.query.state ? await deps.redis.getdel(`oauth:${req.query.state}`) : null
        const pending = raw ? (JSON.parse(raw) as Pending) : undefined
        // The flow must finish in the session that started it, or someone could
        // land their own account in another person's workspace (or the reverse).
        const me = await sessionOf(deps, req)
        if (!pending || !me || me.user.id !== pending.userId || me.workspace.id !== pending.workspaceId) return fail('state')
        if (req.query.error || !req.query.code) return fail('denied')
        const connector = connectorById(pending.connectorId)!
        const auth = connector.auth as OAuth2Static
        const { mcp } = pending
        // MCP: the client registered at connect start (its secret, if any, from oauth_clients), PKCE always.
        const client = mcp
          ? await mcpClient(deps, pending.workspaceId, { issuer: mcp.issuer }, redirectUri).catch(() => undefined)
          : oauthClient(connector)
        if (!client || (mcp && client.id !== mcp.clientId)) return fail(mcp ? 'exchange' : 'not_configured')

        const body = new URLSearchParams({ grant_type: 'authorization_code', code: req.query.code, redirect_uri: redirectUri, client_id: client.id })
        if (client.secret) body.set('client_secret', client.secret)
        if (mcp || auth.pkce !== false) body.set('code_verifier', pending.verifier)
        if (mcp) body.set('resource', mcp.resource)
        const init = { method: 'POST', body, headers: { accept: 'application/json' } }
        // A token endpoint MCP discovery found goes through the SSRF guard; a connector's own is trusted.
        const res = await (mcp
          ? guardedFetch(new URL(mcp.tokenEndpoint), init)
          : fetch(credentialSafe(connector, new URL(auth.tokenUrl)), { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) })
        ).catch(() => undefined)
        const token = (res ? await (mcp ? readJson(res) : res.json()).catch(() => null) : null) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string } | null
        // The server forgot our client (expired, revoked, reset): register again on the next connect.
        if (mcp && token?.error === 'invalid_client') await forgetMcpClient(db, pending.workspaceId, mcp.issuer, redirectUri, client.id)
        if (!res?.ok || typeof token?.access_token !== 'string') return fail('exchange')
        // An expiring token with no refresh token would die within the hour.
        if (token.expires_in && !token.refresh_token) return fail('no_refresh_token')

        const secret: OAuthSecret = {
          accessToken: token.access_token,
          ...(token.refresh_token && { refreshToken: token.refresh_token }),
          ...(mcp && { mcp: { tokenUrl: mcp.tokenEndpoint, clientId: client.id, ...(client.secret && { clientSecret: client.secret }), resource: mcp.resource } }),
        }
        let identity
        try {
          identity = await identifyWith(connector, buildCtxFromToken(connector, secret, mcp?.baseUrl))
        } catch (e) {
          req.log.warn({ err: e, connector: connector.id }, 'identify failed')
          return fail('identify')
        }
        const granted = token.scope ? token.scope.split(/[ ,]+/).filter(Boolean) : mcp ? (mcp.scope?.split(' ') ?? []) : auth.scopes
        const expiresAt = token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : null
        await saveConnection(pending.workspaceId, connector, identity, secret, expiresAt, granted, mcp?.baseUrl)
        return reply.redirect(`/?connected=${connector.id}`)
      } catch (e) {
        req.log.error({ err: e }, 'oauth callback failed') // e.g. a deadlock with a concurrent refresh; a new connect retries
        return fail('server')
      }
    },
  )

  // The live sign-in for a browser-session connector (ADR 0005). Frames go out as binary JPEG messages; status
  // goes out as JSON text: {type:'status', status}, then {type:'connected', connection} or {type:'error', error}.
  // In: the JSON `Input` messages (sign-in.ts). Only the session and workspace that started it may open it, from
  // this app's own origin (a page on another site could otherwise open it with the person's cookie).
  const signIns = new WeakMap<FastifyRequest, PendingSignIn>()
  // Each open sign-in holds a browser on the shared service for up to 10 minutes.
  // ponytail: per API process; count in Redis when the API runs more than one.
  const openSignIns = new Map<string, number>()
  const MAX_PER_USER = 2
  const MAX_TOTAL = 20
  app.route({
    method: 'GET',
    url: '/v1/connections/sign-in/:state',
    schema: { hide: true, params: z.object({ state: z.string().max(64) }) },
    preValidation: async (req, reply) => {
      const me = await sessionOf(deps, req)
      if (!me) return reply.code(401).send({ error: 'unauthenticated' })
      if (req.ws && req.headers.origin !== new URL(deps.env.PUBLIC_URL).origin) return reply.code(403).send({ error: 'forbidden' })
      // Single use: the WebSocket takes the state (a plain GET only looks), once it is the right person's.
      const key = `signin:${(req.params as { state: string }).state}`
      const raw = await deps.redis.get(key)
      const pending = raw ? (JSON.parse(raw) as PendingSignIn) : undefined
      const mine = pending?.userId === me.user.id && pending.workspaceId === me.workspace.id
      if (!pending || !mine || (req.ws && (await deps.redis.getdel(key)) !== raw)) return reply.code(404).send({ error: 'not_found' })
      signIns.set(req, pending)
    },
    handler: (_req, reply) => reply.code(426).send({ error: 'upgrade_required' }),
    wsHandler: async (socket, req) => {
      const pending = signIns.get(req)!
      const connector = connectorById(pending.connectorId)!
      const browserWsUrl = deps.env.BROWSER_WS_URL!
      const open = () => socket.readyState === socket.OPEN
      const send = (m: object) => open() && socket.send(JSON.stringify(m))
      const fail = (error: string) => (send({ type: 'error', error }), socket.close(1000))
      const mine = openSignIns.get(pending.userId) ?? 0
      const total = [...openSignIns.values()].reduce((a, b) => a + b, 0)
      if (mine >= MAX_PER_USER || total >= MAX_TOTAL) return fail(mine >= MAX_PER_USER ? 'too_many' : 'browser_unavailable')
      openSignIns.set(pending.userId, mine + 1)
      // Freed when the browser has closed, not when the socket does: a close handshake can take a while.
      const release = () => {
        const left = (openSignIns.get(pending.userId) ?? 1) - 1
        if (left) openSignIns.set(pending.userId, left)
        else openSignIns.delete(pending.userId)
      }
      let run: SignIn
      try {
        run = await startSignIn({
          browserWsUrl,
          auth: sessionAuthFor(connector.auth as Extract<Connector['auth'], { kind: 'session' }>, pending.baseUrl),
          // A client that doesn't keep up misses frames instead of growing this process's buffer; the next frame repaints.
          onFrame: (jpeg) => open() && socket.bufferedAmount < 1 << 20 && socket.send(jpeg),
          onStatus: (status) => send({ type: 'status', status }),
        })
      } catch (e) {
        release()
        req.log.error({ err: e, connector: connector.id }, 'sign-in browser failed to start')
        return fail('browser_unavailable')
      }
      run.done.then(release, release)
      // Never logged: input may be a password.
      socket.on('message', (data: Buffer, binary: boolean) => {
        if (binary) return
        let json: unknown
        try {
          json = JSON.parse(String(data))
        } catch {
          return
        }
        const msg = Input.safeParse(json)
        if (msg.success) void run.input(msg.data)
      })
      socket.on('close', () => void run.close())
      if (!open()) void run.close() // closed while the browser started
      let signedIn
      try {
        signedIn = await run.done
      } catch (e) {
        const why = (e as Error).message
        if (why !== 'cancelled') req.log.warn({ connector: connector.id, why: why.split('\n')[0] }, 'sign-in ended')
        return fail(why === 'timed out' ? 'expired' : why === 'cancelled' ? 'cancelled' : 'browser_failed')
      }
      try {
        const { ctx, state } = sessionCtxFromState(connector, signedIn.state, pending.baseUrl, browserWsUrl)
        const identity = await identifyWith(connector, ctx)
        const secret: SessionSecret = { state: state(), ...(signedIn.fields && { form: signedIn.fields }) }
        const row = await saveConnection(pending.workspaceId, connector, identity, secret, null, [], pending.baseUrl)
        send({ type: 'connected', connection: view(row) })
        socket.close(1000)
      } catch (e) {
        req.log.warn({ err: e, connector: connector.id }, 'sign-in identify or save failed')
        fail('identify_failed')
      }
    },
  })

  app.get(
    '/v1/connections',
    { schema: { operationId: 'listConnections', tags, summary: "The workspace's connected accounts", response: { 200: z.object({ connections: z.array(Connection) }), 401: Err } } },
    async (req, reply) => {
      const ws = await workspaceOf(req, reply)
      if (!ws) return reply
      const rows = await withTenant(db, ws, (tx) => tx.select(columns).from(connections).orderBy(asc(connections.createdAt), asc(connections.id)))
      return { connections: rows.map(view) }
    },
  )

  app.patch(
    '/v1/connections/:id',
    {
      schema: {
        operationId: 'updateConnection',
        tags,
        summary: "Set or clear a connection's label",
        params: Params,
        /** null or blank clears it. */
        body: z.object({ label: z.string().trim().max(100).nullable() }),
        response: { 200: Connection, 400: Err, 401: Err, 403: Err, 404: Err },
      },
    },
    async (req, reply) => {
      const ws = await workspaceOf(req, reply)
      if (!ws) return reply
      const label = req.body.label || null
      const [row] = await withTenant(db, ws, (tx) => tx.update(connections).set({ label }).where(eq(connections.id, req.params.id)).returning(columns))
      return row ? view(row) : reply.code(404).send({ error: 'not_found' })
    },
  )

  app.delete(
    '/v1/connections/:id',
    {
      schema: {
        operationId: 'deleteConnection',
        tags,
        summary: 'Disconnect: delete the connection with its credential and synced data',
        description: 'Needs the header `Confirm: true`, sent only after the person confirmed.',
        params: Params,
        headers: z.object({ confirm: z.literal('true').optional() }),
        response: { 204: z.null(), 400: Err, 401: Err, 403: Err, 404: Err },
      },
    },
    async (req, reply) => {
      const ws = await workspaceOf(req, reply)
      if (!ws) return reply
      if (req.headers.confirm !== 'true') return reply.code(400).send({ error: 'confirmation_required' })
      // credentials, sync_state, sync_runs, records and audit_log go with it (ON DELETE CASCADE), and its sync schedulers after.
      const [row] = await withTenant(db, ws, (tx) => tx.delete(connections).where(eq(connections.id, req.params.id)).returning({ id: connections.id, connectorId: connections.connectorId }))
      if (!row) return reply.code(404).send({ error: 'not_found' })
      // A scheduler left behind by a failure here is dropped by the worker on its next run (the job is refused).
      const connector = connectorById(row.connectorId)
      if (connector) await unscheduleSync(syncQueue(deps), connector, row.id).catch((err) => req.log.error({ err, connectionId: row.id }, 'unscheduling sync failed'))
      return reply.code(204).send(null)
    },
  )
}

/** Runs the connector's identify() with a fresh credential, and refuses an answer
 * with no account id (say, a 200 from a proxy page) before it reaches the upsert. */
async function identifyWith(connector: Connector, ctx: Ctx): Promise<Identity> {
  const id = await connector.identify(ctx)
  if (typeof id?.externalId !== 'string' || !id.externalId || typeof id.name !== 'string') throw new Error(`${connector.id}: identify() returned no account id`)
  return id
}

const UNREACHABLE = "Mindspace Hub can't reach that address. Use the service's public https address."
const NO_QUERY = "Mindspace Hub doesn't support MCP addresses with a ?… part yet."
const NOT_MCP = "Mindspace Hub couldn't sign in to an MCP server at that address. Check it's the server's MCP address, which supports sign-in."

/** The connection's base URL from the address the person typed: https (or http to
 * loopback, which only a dev allowlist lets through), no credentials, plus `path`. */
function instanceBaseUrl(instance: Instance, raw = ''): { baseUrl: string } | { error: string } {
  if (!raw.trim()) return { error: `Enter the ${instance.label.toLowerCase()}` }
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return { error: `Enter a full address, like ${instance.example}` }
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) return { error: 'The address must start with https://' }
  if (u.username || u.password) return { error: 'Leave the user name and password out of the address' }
  return { baseUrl: `${u.origin}${u.pathname.replace(/\/+$/, '')}${instance.path ?? ''}` }
}

/** PKCE unless `pkce: false`; no `scope` parameter when there are none to ask for. */
function authorizeUrl(auth: Pick<OAuth2Static, 'authorizeUrl' | 'scopes' | 'scopeSeparator' | 'pkce' | 'authorizeParams'>, clientId: string, redirectUri: string, state: string, verifier: string) {
  const url = new URL(auth.authorizeUrl)
  const q = url.searchParams
  q.set('response_type', 'code')
  q.set('client_id', clientId)
  q.set('redirect_uri', redirectUri)
  if (auth.scopes.length) q.set('scope', auth.scopes.join(auth.scopeSeparator ?? ' '))
  q.set('state', state)
  if (auth.pkce !== false) {
    q.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'))
    q.set('code_challenge_method', 'S256')
  }
  for (const [k, v] of Object.entries(auth.authorizeParams ?? {})) q.set(k, v)
  return url.toString()
}
