// MCP authorization (the MCP spec's Authorization section, 2025-06-18 and later) for
// oauth2({ discover: 'mcp' }): find the MCP server's authorization server (RFC 9728, then RFC 8414),
// register a client there (RFC 7591, cached per workspace in oauth_clients), then the connect runs the
// usual authorization-code flow with PKCE (S256) and the `resource` parameter (RFC 8707). Every URL here
// comes from an upstream, so every request goes through the SSRF guard (guardedFetch).
import { type Db, schema, withTenant } from '@mindspace-hub/db'
import { and, eq } from 'drizzle-orm'
import type { Secrets } from './secrets.ts'
import { guardedFetch } from './ssrf.ts'

const { oauthClients } = schema

/** The server doesn't offer MCP authorization we can use. The message is for logs, never the caller. */
export class McpAuthError extends Error {}

/** What a connect needs: where to send the person, where to exchange the code, and for which resource. */
export type McpAuth = {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  /** The MCP server's resource identifier, sent as `resource` with the authorization and token requests. */
  resource: string
  scope?: string
  clientId: string
}

/** What a connection's credential keeps, beside its tokens, to refresh them. */
export type McpTokenClient = { tokenUrl: string; clientId: string; clientSecret?: string; resource: string }

const PROTOCOL = '2025-06-18'
const MAX_JSON = 64 * 1024

/** A metadata or registration body: small JSON, or an error rather than reading a large one into memory. */
export async function readJson(res: Response): Promise<any> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length
    if (size > MAX_JSON) throw new McpAuthError(`${res.url}: body over ${MAX_JSON} bytes`)
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new McpAuthError(`${res.url}: not JSON`)
  }
}

async function getJson(url: URL) {
  const res = await guardedFetch(url, { headers: { accept: 'application/json', 'mcp-protocol-version': PROTOCOL } })
  if (!res.ok) return void (await res.body?.cancel())
  const json = await readJson(res)
  return json && typeof json === 'object' ? (json as Record<string, unknown>) : undefined
}

/** A URL the person's browser or the token exchange will use: https, or http to loopback (dev). */
function endpoint(value: unknown, what: string): string {
  let u: URL
  try {
    u = new URL(String(value))
  } catch {
    throw new McpAuthError(`${what} is not a URL`)
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new McpAuthError(`${what} must be https`)
  return u.toString()
}

const trimSlash = (s: string) => s.replace(/\/$/, '')

/** RFC 9728: the protected resource's metadata, from the 401's WWW-Authenticate or the well-known URIs. */
async function resourceMetadata(mcpUrl: URL) {
  // An MCP request without a token, as a client's first request: the server answers 401 and points at its metadata.
  const probe = await guardedFetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': PROTOCOL },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'Mindspace Hub', version: '0.1.0' } } }),
  })
  await probe.body?.cancel()
  const challenge = probe.status === 401 ? (probe.headers.get('www-authenticate') ?? '') : ''
  const hinted = /resource_metadata="([^"]+)"/.exec(challenge)?.[1]
  const path = trimSlash(mcpUrl.pathname)
  const candidates = hinted ? [hinted] : [`/.well-known/oauth-protected-resource${path}`, '/.well-known/oauth-protected-resource']
  for (const c of candidates) {
    const metadata = await getJson(new URL(c, mcpUrl))
    if (metadata) return { metadata, scope: /scope="([^"]+)"/.exec(challenge)?.[1] }
  }
  throw new McpAuthError('no protected resource metadata')
}

/** RFC 8414 (and OpenID discovery) for an issuer, path-inserted first. The issuer in the document must be the one asked for. */
async function serverMetadata(issuer: string) {
  const u = new URL(issuer)
  const path = trimSlash(u.pathname)
  const candidates = path
    ? [`/.well-known/oauth-authorization-server${path}`, `/.well-known/openid-configuration${path}`, `${path}/.well-known/openid-configuration`]
    : ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']
  for (const c of candidates) {
    const metadata = await getJson(new URL(c, u))
    if (!metadata) continue
    if (typeof metadata.issuer !== 'string' || trimSlash(metadata.issuer) !== trimSlash(issuer)) throw new McpAuthError('authorization server metadata names another issuer')
    return metadata
  }
  throw new McpAuthError('no authorization server metadata')
}

/** Discovery and the client, for a connect to the MCP server at `mcpUrl`. */
export async function startMcpAuth(deps: { db: Db; secrets: Secrets }, workspaceId: string, mcpUrl: string, redirectUri: string): Promise<McpAuth> {
  const target = new URL(mcpUrl)
  const { metadata: prm, scope: challenged } = await resourceMetadata(target)

  // The metadata must describe this server: same origin, and a path that contains ours.
  const resource = new URL(endpoint(prm.resource, 'resource'))
  if (resource.origin !== target.origin || !`${trimSlash(target.pathname)}/`.startsWith(`${trimSlash(resource.pathname)}/`)) throw new McpAuthError('resource metadata is for another resource')
  const servers = prm.authorization_servers
  if (!Array.isArray(servers) || typeof servers[0] !== 'string') throw new McpAuthError('no authorization server')
  const as = await serverMetadata(endpoint(servers[0], 'authorization server'))
  const methods = as.code_challenge_methods_supported
  if (!Array.isArray(methods) || !methods.includes('S256')) throw new McpAuthError('the authorization server does not offer PKCE S256')
  const issuer = as.issuer as string // checked against the URL we asked for

  const scopes = Array.isArray(prm.scopes_supported) ? prm.scopes_supported.filter((s): s is string => typeof s === 'string').join(' ') : ''
  const scope = challenged || scopes
  const authorizationEndpoint = endpoint(as.authorization_endpoint, 'authorization_endpoint')
  const tokenEndpoint = endpoint(as.token_endpoint, 'token_endpoint')
  const client = await mcpClient(deps, workspaceId, { issuer, registrationEndpoint: as.registration_endpoint }, redirectUri)
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    resource: prm.resource as string,
    ...(scope && { scope }),
    clientId: client.id,
  }
}

const clientWhere = (issuer: string, redirectUri: string) => and(eq(oauthClients.issuer, issuer), eq(oauthClients.redirectUri, redirectUri))

/** The workspace's client at this authorization server, registering one (RFC 7591) the first time. */
export async function mcpClient(
  { db, secrets }: { db: Db; secrets: Secrets },
  workspaceId: string,
  as: { issuer: string; registrationEndpoint?: unknown },
  redirectUri: string,
): Promise<{ id: string; secret?: string }> {
  const view = (row: typeof oauthClients.$inferSelect) => ({
    id: row.clientId,
    ...(row.ciphertext && { secret: (secrets.decrypt({ ciphertext: row.ciphertext, keyVersion: row.keyVersion! }) as { clientSecret: string }).clientSecret }),
  })
  const where = clientWhere(as.issuer, redirectUri)
  const [found] = await withTenant(db, workspaceId, (tx) => tx.select().from(oauthClients).where(where))
  if (found) return view(found)

  if (!as.registrationEndpoint) throw new McpAuthError('the authorization server has no registration endpoint')
  const res = await guardedFetch(new URL(endpoint(as.registrationEndpoint, 'registration_endpoint')), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'Mindspace Hub',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  })
  const body = res.ok ? await readJson(res) : void (await res.body?.cancel())
  if (typeof body?.client_id !== 'string' || !body.client_id) throw new McpAuthError(`registration failed (${res.status})`)
  const sealed = typeof body.client_secret === 'string' && body.client_secret ? secrets.encrypt({ clientSecret: body.client_secret }) : {}
  // Two connects at once may both register: the first row wins, and both use it.
  const [saved] = await withTenant(db, workspaceId, async (tx) => {
    await tx
      .insert(oauthClients)
      .values({ workspaceId, issuer: as.issuer, redirectUri, clientId: body.client_id, ...sealed })
      .onConflictDoNothing()
    return tx.select().from(oauthClients).where(where)
  })
  return view(saved!)
}

/** The authorization server no longer knows the client (invalid_client): the next connect registers again. */
export function forgetMcpClient(db: Db, workspaceId: string, issuer: string, redirectUri: string, clientId: string) {
  return withTenant(db, workspaceId, (tx) => tx.delete(oauthClients).where(and(clientWhere(issuer, redirectUri), eq(oauthClients.clientId, clientId))))
}
