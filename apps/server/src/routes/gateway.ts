import { Readable } from 'node:stream'
import { connectorById, connectors } from '@mindspace-hub/connectors'
import { schema, withTenant } from '@mindspace-hub/db'
import { type Action, type Connector, type Ctx, RevisionMismatch, UpstreamError } from '@mindspace-hub/sdk'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { App, Deps } from '../app.ts'
import { buildCtx, NeedsReconnect } from '../services/ctx.ts'
import { BlockedAddress } from '../services/ssrf.ts'
import { sha256 } from './auth.ts'
import { bearer } from './tokens.ts'

/** Every gateway error. `upstreamStatus` and `retried` are set when the upstream failed, `revision` (the item's current one) on a 412,
 * `retryAfter` (seconds, also the Retry-After header) when the upstream is rate limiting the connection. */
export const GatewayErr = z.object({
  error: z.string(),
  message: z.string().optional(),
  upstreamStatus: z.number().int().optional(),
  retried: z.boolean().optional(),
  revision: z.string().optional(),
  retryAfter: z.number().int().optional(),
})
type Reply = { status: number; body: unknown; headers?: Record<string, string> }

const DAY_S = 24 * 3600
/** A claimed key whose call never finished (a crash) frees itself after this. */
const PENDING_S = 300

/**
 * Mounts every connector action as a typed route:
 *   {method} /v1/{connectorId}/{connectionId}{action.path}
 * so each connector appears in the OpenAPI spec and the generated client. Each call
 * runs the steps in docs/architecture.md (The gateway): bearer token and scope,
 * connection under RLS, input validation, confirmation and idempotency, the signed
 * ctx, action.run, then the audit row. A connector with `proxy` also gets the raw proxy
 * (mountProxy), and one with `mcp` the MCP proxy at /mcp/{connectionId} (mcpProxy).
 */
export async function gatewayRoutes(app: App, deps: Deps) {
  for (const c of connectors) {
    mountConnector(app, deps, c)
    if (c.proxy) mountProxy(app, deps, c)
  }
  await app.register(mcpProxy, deps) // its own scope: it reads bodies as bytes
}

/** One connector's actions. Exported so tests can mount a connector that isn't in the registry. */
export function mountConnector(app: App, deps: Deps, c: Connector) {
  const { authenticate, connection } = bearer(deps)
  for (const [name, a] of Object.entries(c.actions ?? {})) {
    const write = a.method !== 'GET'
    const idempotent = write && a.idempotent !== false
    const headers = z.looseObject({
      ...(idempotent && { 'idempotency-key': z.string().optional().meta({ description: 'Required. 1-255 characters. A retry with the same key gets the stored response for 24 hours.' }) }),
      ...(a.confirm && { confirm: z.string().optional().meta({ description: 'Required: `true`.' }) }),
      ...(a.revision && { 'if-match': z.string().optional().meta({ description: "Optional: the item's `revision` from a read, as it was (1-255 characters, no spaces, `*` or commas). If the item has changed since, the write is not made and the answer is 412." }) }),
    })
    app.route({
      method: a.method,
      url: `/v1/${c.id}/:connectionId${a.path}`,
      config: { bearerOnly: true },
      exposeHeadRoute: false, // a HEAD would run the action
      schema: {
        operationId: `${c.id}.${name}`,
        tags: [c.name],
        summary: a.summary,
        description: [
          `Requires the \`${a.scope}\` scope.`,
          idempotent && 'Send an `Idempotency-Key`; a replay returns the stored response with `Idempotent-Replayed: true`.',
          a.confirm && 'Send `Confirm: true`.',
          a.revision && 'Send `If-Match: <revision>` to write only if the item is unchanged since that read (412 otherwise).',
        ]
          .filter(Boolean)
          .join(' '),
        security: [{ token: [] }],
        params: z.object({ connectionId: z.uuid() }),
        ...(Object.keys(headers.shape).length && { headers }),
        ...(a.input ? (a.method === 'GET' ? { querystring: a.input } : { body: a.input }) : {}),
        response: {
          ...(a.output && { 200: a.output }),
          400: GatewayErr,
          401: GatewayErr,
          403: GatewayErr,
          404: GatewayErr,
          409: GatewayErr,
          ...(a.revision && { 412: GatewayErr }),
          ...(idempotent && { 422: GatewayErr }),
          429: GatewayErr,
          '5xx': GatewayErr,
        },
      },
      onRequest: authenticate(a.scope),
      preHandler: connection(c.id),
      onSend: audit(deps, `${c.id}.${name}`),
      handler: (req, reply) => run(deps, c, a, idempotent, req, reply),
      errorHandler: envelope,
    })
  }
}

/** The envelope for errors the handler didn't produce: validation, and anything unexpected (never its message). */
function envelope(err: { statusCode?: number; validation?: unknown; message: string }, req: FastifyRequest, reply: FastifyReply) {
  reply.removeHeader('content-length').type('application/json; charset=utf-8') // a proxied body may have set them
  if (err.validation) return reply.code(400).send({ error: 'invalid_request', message: err.message })
  if ((err.statusCode ?? 500) < 500) return reply.code(err.statusCode!).send({ error: 'bad_request', message: err.message })
  req.log.error({ err }, 'gateway: unexpected error')
  return reply.code(500).send({ error: 'internal', message: 'The request failed.' })
}

/** A needs_reconnect or disabled connection gets 409 without calling upstream. */
function unusable(conn: NonNullable<FastifyRequest['gatewayConnection']>): Reply | undefined {
  if (conn.status !== 'needs_reconnect' && conn.status !== 'disabled') return
  return fail(409, conn.status, conn.status === 'disabled' ? 'This connection is disabled.' : (conn.lastError ?? 'Connect the account again.'))
}

/** The connection's signed ctx, refreshing its token on the way, or the reply that stops the call. */
async function openCtx(deps: Deps, c: Connector, req: FastifyRequest): Promise<Ctx | Reply> {
  const conn = req.gatewayConnection!
  try {
    return await buildCtx(
      { db: deps.db, secrets: deps.secrets, browserWsUrl: deps.env.BROWSER_WS_URL },
      c,
      { id: conn.id, workspaceId: req.bearer!.workspaceId, baseUrl: (conn.settings as { baseUrl?: string }).baseUrl },
    )
  } catch (e) {
    if (e instanceof NeedsReconnect) return fail(409, 'needs_reconnect', e.message)
    req.log.error({ err: e }, 'gateway: building ctx failed')
    return fail(503, 'credential_unavailable', 'The connection’s credential could not be loaded. Try again.')
  }
}
const isReply = (x: Ctx | Reply): x is Reply => 'status' in x && 'body' in x

async function run(deps: Deps, c: Connector, a: Action, idempotent: boolean, req: FastifyRequest, reply: FastifyReply) {
  const t = req.bearer!
  const conn = req.gatewayConnection!
  const send = (r: Reply) => reply.code(r.status).headers(r.headers ?? {}).send(r.body)

  const ifMatch = req.headers['if-match']
  if (ifMatch !== undefined) {
    if (!a.revision) return send(fail(400, 'revision_not_supported', 'This action does not take If-Match.'))
    // One revision: printable ASCII with no spaces, since it may go upstream as a header (an MCP call injects it, so it
    // was never checked as one, and a header trims a space-only value to empty). No `*` or list: Google would read
    // them as "any version" or "any of these", an unconditional write.
    if (!/^[\x21-\x7e]{1,255}$/.test(ifMatch) || ifMatch === '*' || ifMatch.includes(',')) {
      return send(fail(400, 'invalid_request', 'If-Match must be one revision: 1-255 printable ASCII characters, no spaces, * or commas.'))
    }
  }
  if (a.confirm && req.headers.confirm !== 'true') return send(fail(400, 'confirmation_required', 'This action needs the header Confirm: true.'))
  const stop = unusable(conn)
  if (stop) return send(stop)

  let key: string | undefined
  let store: ((r: Reply) => Promise<unknown>) | undefined
  if (idempotent) {
    const sent = req.headers['idempotency-key']
    if (typeof sent !== 'string' || !sent || sent.length > 255) return send(fail(400, 'idempotency_key_required', 'Send an Idempotency-Key header (1-255 characters).'))
    key = `idempotency:${t.workspaceId}:${sha256(sent)}`
    // If-Match is part of the request: the same key with another revision is a different request (422), not a replay.
    const fingerprint = sha256(JSON.stringify([req.method, req.url, req.body ?? null, ...(ifMatch !== undefined ? [ifMatch] : [])]))
    const claimed = await deps.redis.set(key, JSON.stringify({ fingerprint }), 'EX', PENDING_S, 'NX')
    if (!claimed) {
      const raw = await deps.redis.get(key)
      // Gone between SET NX and GET: the claim just expired. Treat it as still running; a retry claims it.
      if (!raw) return send(fail(409, 'idempotency_in_progress', 'A request with this Idempotency-Key is still running.'))
      const stored = JSON.parse(raw) as { fingerprint?: string; reply?: Reply }
      if (stored.fingerprint !== fingerprint) return send(fail(422, 'idempotency_key_reused', 'This Idempotency-Key was used for a different request.'))
      if (!stored.reply) return send(fail(409, 'idempotency_in_progress', 'A request with this Idempotency-Key is still running.'))
      reply.header('idempotent-replayed', 'true')
      return send(stored.reply)
    }
    // Stored once the action ran, whatever its outcome (a 5xx write may have landed), except an upstream
    // 401 or 429, which refused it outright: those free the key, as anything that stops it earlier does.
    store = (r: Reply) => {
      const refused = r.status >= 400 && [401, 429].includes((r.body as { upstreamStatus?: number } | null)?.upstreamStatus ?? 0)
      return refused ? deps.redis.del(key!) : deps.redis.set(key!, JSON.stringify({ fingerprint, reply: r }), 'EX', DAY_S)
    }
  }

  const opened = await openCtx(deps, c, req)
  if (isReply(opened)) {
    if (key) await deps.redis.del(key)
    return send(opened)
  }
  const ctx: Ctx = ifMatch !== undefined ? { ...opened, ifMatch } : opened

  let result: Reply
  let retried = false
  for (;;) {
    try {
      const out = await a.run(ctx, (a.method === 'GET' ? req.query : req.body) ?? {})
      const parsed = a.output ? a.output.safeParse(out) : { success: true as const, data: out }
      result = parsed.success ? { status: 200, body: parsed.data ?? null } : fail(502, 'upstream_unexpected_response', 'The upstream answered in a shape this action does not know.', { retried })
      if (!parsed.success) req.log.warn({ issues: parsed.error.issues.slice(0, 5) }, 'gateway: output did not match the schema')
    } catch (e) {
      if (e instanceof RevisionMismatch) {
        result = fail(412, 'revision_mismatch', e.message, { revision: e.current })
        break
      }
      const transient = isTransient(e)
      // Reads are retried once on a transient failure; writes never are (the first may have landed).
      if (transient && a.method === 'GET' && !retried) {
        retried = true
        continue
      }
      result = upstreamFailure(e, retried)
      if (result.status === 500) req.log.error({ err: e }, 'gateway: action failed')
    }
    break
  }
  if (store) await store(result)
  return send(result)
}

const fail = (status: number, error: string, message?: string, extra?: { upstreamStatus?: number; retried?: boolean; revision?: string; retryAfter?: number }): Reply => ({
  status,
  body: { error, ...(message && { message }), ...extra },
})

const isTimeout = (e: unknown) => e instanceof Error && (e.name === 'TimeoutError' || (e.cause instanceof Error && e.cause.name === 'TimeoutError'))
const isNetwork = (e: unknown) => e instanceof TypeError && e.message === 'fetch failed'
/** A proxy failure worth an error log: not the upstream's own answer (an UpstreamError, e.g. a status outside
 * 200-599 behind a query-string key), a timeout, a network failure or a blocked address. */
export const unexpected = (e: unknown) => !(e instanceof UpstreamError) && !isTimeout(e) && !isNetwork(e) && !(e instanceof BlockedAddress)
const isTransient = (e: unknown) => (e instanceof UpstreamError && e.status >= 500) || isTimeout(e) || isNetwork(e)

/** Seconds a client waits when an upstream 429 didn't say. ponytail: a guess; Todoist's quotas reset per 15 minutes. */
const RETRY_AFTER_S = 60

/** An upstream failure keeps its status class: a 4xx stays that 4xx (a 401 becomes 403, so it
 * isn't read as a bad Mindspace token), any 5xx becomes 502, a timeout 504. A 429 becomes 503 with
 * Retry-After: the upstream is limiting the connection, not this client, and it is not retried here.
 * A 2xx whose body isn't JSON is 502 upstream_unexpected_response. */
function upstreamFailure(e: unknown, retried: boolean): Reply {
  if (e instanceof UpstreamError && e.status === 429) {
    const wait = Math.min(e.retryAfter ?? RETRY_AFTER_S, 3600) // an hour at most, whatever the upstream says
    return { ...fail(503, 'upstream_rate_limited', `The upstream is rate limiting this connection. Try again in ${wait} seconds.`, { upstreamStatus: 429, retried, retryAfter: wait }), headers: { 'retry-after': String(wait) } }
  }
  if (e instanceof UpstreamError && e.status < 400) return fail(502, 'upstream_unexpected_response', 'The upstream answered in a shape this action does not know.', { upstreamStatus: e.status, retried })
  if (e instanceof UpstreamError) {
    const status = e.status === 401 ? 403 : e.status >= 400 && e.status < 500 ? e.status : 502
    return fail(status, 'upstream_error', `The upstream answered ${e.status}.`, { upstreamStatus: e.status, retried })
  }
  if (isTimeout(e)) return fail(504, 'upstream_timeout', 'The upstream did not answer in time.', { retried })
  if (isNetwork(e) || e instanceof BlockedAddress) return fail(502, 'upstream_unreachable', 'The upstream could not be reached.', { retried })
  return fail(500, 'internal', 'The action failed.', { retried })
}

/** onSend: one audit row per call that reached its connection. Written before the response goes out. */
const audited = new WeakSet<FastifyRequest>()
const audit = ({ db }: Deps, action: string) => async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
  const t = req.bearer
  const conn = req.gatewayConnection
  // Once per call: a proxied body that fails mid-send makes Fastify send again through the error handler.
  if (!t || !conn || audited.has(req)) return payload
  audited.add(req)
  try {
    await withTenant(db, t.workspaceId, (tx) =>
      tx.insert(schema.auditLog).values({
        workspaceId: t.workspaceId,
        connectionId: conn.id,
        tokenId: t.id,
        action,
        status: reply.statusCode,
        latencyMs: Math.round(reply.elapsedTime),
      }),
    )
  } catch (e) {
    req.log.error({ err: e }, 'gateway: audit write failed') // the action already ran; don't turn its answer into an error
  }
  return payload
}

// ---- Raw proxy: /v1/{connectorId}/{connectionId}/proxy/* --------------------------------

/** Request headers a proxied call passes upstream. Everything else is dropped: Authorization, Cookie, Host, hop-by-hop. */
const PASS_UP = ['accept', 'accept-language', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'range']
/** Response headers passed back. Never Set-Cookie, hop-by-hop, Content-Encoding (fetch decodes) or caching headers (proxied data is private). */
const PASS_DOWN = ['content-type', 'content-length', 'content-disposition', 'content-language', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'retry-after']

/**
 * The upstream path and query after `prefix` (the route's literal /v1/{id}/{connectionId}/proxy), or undefined
 * for one that could reach something other than what the allowlist sees: the path must be exactly what
 * `new URL` will send (no `#`, dot segments or characters it rewrites), with no encoded slash, dot or backslash.
 */
export function proxiedPath(url: string, prefix: string) {
  if (!url.startsWith(`${prefix}/`)) return
  const q = url.indexOf('?')
  const path = q < 0 ? url.slice(prefix.length) : url.slice(prefix.length, q)
  if (/%(2e|2f|5c)/i.test(path) || path.includes('//') || new URL(`http://x${path}`).pathname !== path) return
  return { path, query: q < 0 ? '' : url.slice(q) }
}

/** One connector's raw proxy: GET only, to paths its proxy.allow lists, needing `<id>:proxy`. */
export function mountProxy(app: App, deps: Deps, c: Connector) {
  const { authenticate, connection } = bearer(deps)
  const prefixOf = (req: FastifyRequest) => `/v1/${c.id}/${(req.params as { connectionId: string }).connectionId}/proxy`
  const allow = (c.proxy?.allow ?? []).map((p) => new RegExp(`^${p.slice('GET '.length).replace(/[.~-]/g, '\\$&').replaceAll('*', '[^/]+')}$`))
  app.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], // so an unlisted method gets the 403, not a 404
    url: `/v1/${c.id}/:connectionId/proxy/*`,
    config: { bearerOnly: true },
    exposeHeadRoute: false,
    schema: { hide: true, params: z.object({ connectionId: z.uuid(), '*': z.string() }) },
    onRequest: [
      authenticate(`${c.id}:proxy`),
      async (req, reply) => {
        const p = proxiedPath(req.url, prefixOf(req))
        if (req.method !== 'GET' || !p || !allow.some((re) => re.test(p.path))) {
          return reply.code(403).send({ error: 'proxy_path_not_allowed', message: `This connector's proxy allows: ${c.proxy?.allow.join(', ')}.` })
        }
      },
    ],
    preHandler: connection(c.id),
    onSend: audit(deps, `${c.id}.proxy`),
    errorHandler: envelope,
    handler: async (req, reply) => {
      const send = (r: Reply) => reply.code(r.status).send(r.body)
      const stop = unusable(req.gatewayConnection!)
      if (stop) return send(stop)
      const ctx = await openCtx(deps, c, req)
      if (isReply(ctx)) return send(ctx)
      const { path, query } = proxiedPath(req.url, prefixOf(req))!
      // identity: bytes and Content-Length/Content-Range pass through as the upstream sent them, never decoded by fetch.
      const headers = new Headers({ 'accept-encoding': 'identity' })
      for (const h of PASS_UP) if (typeof req.headers[h] === 'string') headers.set(h, req.headers[h])
      let res: Response
      try {
        // ponytail: ctx.fetch's 30 s timeout covers the whole body, so a slower download is cut off. Pass a longer signal when one needs it.
        res = await ctx.fetch(path + query, { headers })
      } catch (e) {
        if (unexpected(e)) req.log.error({ err: e }, 'gateway: proxy failed')
        return send(upstreamFailure(e, false))
      }
      for (const h of PASS_DOWN) if (res.headers.has(h)) reply.header(h, res.headers.get(h))
      // An upstream that ignored identity: fetch decoded the body, so its length no longer applies.
      if (res.headers.has('content-encoding')) reply.removeHeader('content-length')
      // Upstream content is served from our origin: never sniffed, never run, never cached.
      reply.header('x-content-type-options', 'nosniff').header('content-security-policy', 'sandbox').header('cache-control', 'no-store')
      const body = res.body ? Readable.fromWeb(res.body as never) : null
      // An upstream reset mid-body while onSend (the audit row) runs would otherwise be an unhandled 'error'
      // and crash the process; Fastify still sees the destroyed stream and closes the response.
      body?.on('error', (err) => req.log.warn({ err }, 'gateway: proxied body failed'))
      // An upstream 401 is 403, as for actions, so it can't be read as a bad Mindspace token. Every other status passes through.
      return reply.code(res.status === 401 ? 403 : res.status).send(body)
    },
  })
}

// ---- MCP proxy: /mcp/{connectionId} --------------------------------------------------------

/** Request headers an MCP call passes upstream (streamable HTTP). Never Authorization, Cookie or Host. */
const MCP_UP = ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']
/** Response headers passed back. Never Set-Cookie or WWW-Authenticate: the client's token is a Mindspace one,
 * and an upstream's challenge would send its OAuth client to the upstream's authorization server. */
const MCP_DOWN = ['content-type', 'content-length', 'mcp-session-id', 'retry-after']
/** How long the upstream has to start answering. A stream (server-sent events) then lasts until either side closes. */
const MCP_ANSWER_MS = 30_000

/**
 * A streamable-HTTP passthrough to the connection's MCP server, needing `<connectorId>:mcp`. It forwards the
 * body and the session headers as they are, without parsing MCP, and swaps the client's Mindspace token for
 * the connection's credential (ctx.fetch: signed, refreshed, SSRF-guarded). Responses stream back, server-sent
 * events included, with the upstream's status (a 404 for an expired session tells the client to start again),
 * except a 401, which becomes 403 as everywhere in the gateway.
 */
export async function mcpProxy(app: App, deps: Deps) {
  const { authenticate, connection } = bearer(deps)
  // Bytes in, bytes out. This plugin's scope only: the action routes keep their JSON parser.
  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body))
  app.route({
    method: ['GET', 'POST', 'DELETE'], // POST messages, GET a server-sent event stream, DELETE ends the session
    url: '/mcp/:connectionId',
    config: { bearerOnly: true },
    exposeHeadRoute: false,
    schema: { hide: true, params: z.object({ connectionId: z.uuid() }) },
    onRequest: authenticate(),
    preHandler: [
      connection(),
      async (req, reply) => {
        // The scope depends on the connection's connector, so it is checked here, after the lookup. Neither refusal
        // reached the connection, so neither writes an audit row (as the scope check elsewhere in the gateway).
        const conn = req.gatewayConnection!
        const refuse = (status: number, error: string) => ((req.gatewayConnection = undefined), reply.code(status).send({ error }))
        if (!connectorById(conn.connectorId)?.mcp) return refuse(404, 'not_found') // not an MCP connection: no such route for it
        if (!req.bearer!.scopes.includes(`${conn.connectorId}:mcp`)) return refuse(403, 'insufficient_scope')
      },
    ],
    onSend: (req, reply, payload) => audit(deps, `${req.gatewayConnection?.connectorId}.mcp`)(req, reply, payload),
    errorHandler: envelope,
    handler: async (req, reply) => {
      const send = (r: Reply) => reply.code(r.status).send(r.body)
      const conn = req.gatewayConnection!
      const c = connectorById(conn.connectorId)!
      const stop = unusable(conn)
      if (stop) return send(stop)
      const ctx = await openCtx(deps, c, req)
      if (isReply(ctx)) return send(ctx)
      // identity: bytes and Content-Length pass through as the upstream sent them, never decoded by fetch.
      const headers = new Headers({ 'accept-encoding': 'identity' })
      for (const h of MCP_UP) if (typeof req.headers[h] === 'string') headers.set(h, req.headers[h])
      // The upstream call ends when the client goes away (or the response is done), so a stream doesn't outlive it.
      // ponytail: no cap on a stream's length beyond that; add one if idle streams pile up.
      const stopped = new AbortController()
      reply.raw.on('close', () => stopped.abort())
      const late = setTimeout(() => stopped.abort(new DOMException('The upstream did not answer in time.', 'TimeoutError')), MCP_ANSWER_MS)
      let res: Response
      try {
        // An instance connector's MCP endpoint is the connection's address (''); otherwise the connector's URL.
        res = await ctx.fetch(c.mcp!.url ?? '', { method: req.method, headers, body: req.method === 'POST' ? (req.body as Uint8Array<ArrayBuffer> | undefined) : undefined, signal: stopped.signal })
      } catch (e) {
        if (reply.raw.destroyed) {
          // The client left first. The call may have reached the upstream, so it is audited all the same (499, as nginx).
          await audit(deps, `${c.id}.mcp`)(req, reply.code(499), null)
          return reply
        }
        if (unexpected(e)) req.log.error({ err: e }, 'gateway: mcp proxy failed')
        return send(upstreamFailure(e, false))
      } finally {
        clearTimeout(late)
      }
      for (const h of MCP_DOWN) if (res.headers.has(h)) reply.header(h, res.headers.get(h))
      if (res.headers.has('content-encoding')) reply.removeHeader('content-length')
      reply.header('x-content-type-options', 'nosniff').header('content-security-policy', 'sandbox').header('cache-control', 'no-store')
      const body = res.body ? Readable.fromWeb(res.body as never) : null
      body?.on('error', (err) => stopped.signal.aborted || req.log.warn({ err }, 'gateway: mcp body failed')) // not when the client left
      return reply.code(res.status === 401 ? 403 : res.status).send(body)
    },
  })
}
