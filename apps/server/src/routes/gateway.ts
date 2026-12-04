import { connectors } from '@mindspace-hub/connectors'
import { schema, withTenant } from '@mindspace-hub/db'
import { type Action, type Connector, UpstreamError } from '@mindspace-hub/sdk'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { App, Deps } from '../app.ts'
import { buildCtx, NeedsReconnect } from '../services/ctx.ts'
import { BlockedAddress } from '../services/ssrf.ts'
import { sha256 } from './auth.ts'
import { bearer } from './tokens.ts'

/** Every gateway error. `upstreamStatus` and `retried` are set when the upstream failed. */
export const GatewayErr = z.object({
  error: z.string(),
  message: z.string().optional(),
  upstreamStatus: z.number().int().optional(),
  retried: z.boolean().optional(),
})
type Reply = { status: number; body: unknown }

const DAY_S = 24 * 3600
/** A claimed key whose call never finished (a crash) frees itself after this. */
const PENDING_S = 300

/**
 * Mounts every connector action as a typed route:
 *   {method} /v1/{connectorId}/{connectionId}{action.path}
 * so each connector appears in the OpenAPI spec and the generated client. Each call
 * runs the steps in docs/architecture.md (The gateway): bearer token and scope,
 * connection under RLS, input validation, confirmation and idempotency, the signed
 * ctx, action.run, then the audit row. Not built yet: the raw and MCP proxies.
 */
export async function gatewayRoutes(app: App, deps: Deps) {
  for (const c of connectors) mountConnector(app, deps, c)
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
          ...(idempotent && { 422: GatewayErr }),
          429: GatewayErr,
          '5xx': GatewayErr,
        },
      },
      onRequest: authenticate(a.scope),
      preHandler: connection(c.id),
      onSend: audit(deps, `${c.id}.${name}`),
      handler: (req, reply) => run(deps, c, a, idempotent, req, reply),
      // The envelope for errors the handler didn't produce: validation, and anything unexpected (never its message).
      errorHandler: (err: { statusCode?: number; validation?: unknown; message: string }, req, reply) => {
        if (err.validation) return reply.code(400).send({ error: 'invalid_request', message: err.message })
        if ((err.statusCode ?? 500) < 500) return reply.code(err.statusCode!).send({ error: 'bad_request', message: err.message })
        req.log.error({ err }, 'gateway: unexpected error')
        return reply.code(500).send({ error: 'internal', message: 'The request failed.' })
      },
    })
  }
}

async function run(deps: Deps, c: Connector, a: Action, idempotent: boolean, req: FastifyRequest, reply: FastifyReply) {
  const t = req.bearer!
  const conn = req.gatewayConnection!
  const send = (r: Reply) => reply.code(r.status).send(r.body)

  if (a.confirm && req.headers.confirm !== 'true') return send(fail(400, 'confirmation_required', 'This action needs the header Confirm: true.'))
  if (conn.status === 'needs_reconnect' || conn.status === 'disabled') {
    return send(fail(409, conn.status, conn.status === 'disabled' ? 'This connection is disabled.' : (conn.lastError ?? 'Connect the account again.')))
  }

  let key: string | undefined
  let store: ((r: Reply) => Promise<unknown>) | undefined
  if (idempotent) {
    const sent = req.headers['idempotency-key']
    if (typeof sent !== 'string' || !sent || sent.length > 255) return send(fail(400, 'idempotency_key_required', 'Send an Idempotency-Key header (1-255 characters).'))
    key = `idempotency:${t.workspaceId}:${sha256(sent)}`
    const fingerprint = sha256(JSON.stringify([req.method, req.url, req.body ?? null]))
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

  let ctx
  try {
    ctx = await buildCtx(
      { db: deps.db, secrets: deps.secrets, browserWsUrl: deps.env.BROWSER_WS_URL },
      c,
      { id: conn.id, workspaceId: t.workspaceId, baseUrl: (conn.settings as { baseUrl?: string }).baseUrl },
    )
  } catch (e) {
    if (key) await deps.redis.del(key)
    if (e instanceof NeedsReconnect) return send(fail(409, 'needs_reconnect', e.message))
    req.log.error({ err: e }, 'gateway: building ctx failed')
    return send(fail(503, 'credential_unavailable', 'The connection’s credential could not be loaded. Try again.'))
  }

  let result: Reply
  let retried = false
  for (;;) {
    try {
      const out = await a.run(ctx, (a.method === 'GET' ? req.query : req.body) ?? {})
      const parsed = a.output ? a.output.safeParse(out) : { success: true as const, data: out }
      result = parsed.success ? { status: 200, body: parsed.data ?? null } : fail(502, 'upstream_unexpected_response', 'The upstream answered in a shape this action does not know.', { retried })
      if (!parsed.success) req.log.warn({ issues: parsed.error.issues.slice(0, 5) }, 'gateway: output did not match the schema')
    } catch (e) {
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

const fail = (status: number, error: string, message?: string, extra?: { upstreamStatus?: number; retried?: boolean }): Reply => ({
  status,
  body: { error, ...(message && { message }), ...extra },
})

const isTimeout = (e: unknown) => e instanceof Error && (e.name === 'TimeoutError' || (e.cause instanceof Error && e.cause.name === 'TimeoutError'))
const isNetwork = (e: unknown) => e instanceof TypeError && e.message === 'fetch failed'
const isTransient = (e: unknown) => (e instanceof UpstreamError && e.status >= 500) || isTimeout(e) || isNetwork(e)

/** An upstream failure keeps its status class: a 4xx stays that 4xx (a 401 becomes 403, so it
 * isn't read as a bad Mindspace token), any 5xx becomes 502, a timeout 504. A 2xx whose body
 * isn't JSON is 502 upstream_unexpected_response. */
function upstreamFailure(e: unknown, retried: boolean): Reply {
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
const audit = ({ db }: Deps, action: string) => async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
  const t = req.bearer
  const conn = req.gatewayConnection
  if (!t || !conn) return payload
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
