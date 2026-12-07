import cookie from '@fastify/cookie'
import swagger from '@fastify/swagger'
import websocket from '@fastify/websocket'
import type { Db } from '@mindspace-hub/db'
import Fastify, { type FastifyServerOptions } from 'fastify'
import { jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod'
import { connectors } from '@mindspace-hub/connectors'
import { validateConnector } from '@mindspace-hub/sdk'
import type { Queue } from 'bullmq'
import type { Redis } from 'ioredis'
import type { Env } from './env.ts'
import type { SyncJob } from './jobs/sync.ts'
import type { Secrets } from './services/secrets.ts'
import { authRoutes, csrfProtection, ipKey, limiter } from './routes/auth.ts'
import { connectionRoutes } from './routes/connections.ts'
import { connectorRoutes } from './routes/connectors.ts'
import { gatewayRoutes } from './routes/gateway.ts'
import { healthRoutes } from './routes/health.ts'
import { mcpRoutes } from './routes/mcp.ts'
import { recordRoutes } from './routes/records.ts'
import { syncRoutes } from './routes/sync.ts'
import { tokenRoutes } from './routes/tokens.ts'

export type Deps = {
  db: Db
  /** Rate-limit counts, OAuth connect state and stored idempotent responses, shared by every API instance. */
  redis: Redis
  secrets: Secrets
  /** Where connect, disconnect and Sync now put sync jobs. Default: the `sync` queue on `redis`.
   * Tests pass their own, so a running worker never picks up their jobs. */
  syncQueue?: Queue<SyncJob>
  env: Pick<Env, 'PUBLIC_URL' | 'MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID' | 'MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET' | 'BROWSER_WS_URL'>
}

/** Per client address (an IPv6 /64), a minute. ponytail: one budget for people and agents alike; per-token budgets when an agent needs more. */
export const REQUESTS_PER_MINUTE = 600

/** The whole HTTP surface. Used by server.ts and by openapi.ts (spec generation). */
export async function buildApp(opts: FastifyServerOptions, deps: Deps) {
  const problems = connectors.flatMap(validateConnector)
  if (problems.length) throw new Error(`Invalid connectors:\n${problems.join('\n')}`)

  const app = Fastify(opts).withTypeProvider<ZodTypeProvider>()
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)

  await app.register(swagger, {
    openapi: {
      info: { title: 'Mindspace Hub API', version: '0.0.0' },
      components: { securitySchemes: { token: { type: 'http', scheme: 'bearer' } } },
    },
    transform: jsonSchemaTransform,
  })

  // The API serves JSON and redirects, never a page: nothing it returns may run, embed or be sniffed as one.
  // A route that sets its own CSP keeps it (the raw proxy's `sandbox`). The web app's headers come from the TLS proxy.
  app.addHook('onSend', async (_req, reply) => {
    if (!reply.hasHeader('content-security-policy')) reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'")
    reply.header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer')
  })

  await app.register(cookie)
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } }) // the live sign-in view (routes/connections.ts)
  // A client that leaves mid-request never gets its response written, and Fastify logs nothing then: say so, or the
  // request looks hung forever (#61). First, so a request stuck in a later hook counts. Not a WebSocket: its session ends that way.
  app.addHook('onRequest', async (req, reply) => {
    if (!req.headers.upgrade) reply.raw.once('close', () => reply.raw.writableFinished || req.log.info('client closed the connection before the response'))
  })
  // Every request but /health (container healthchecks) counts against its client's budget, in Redis so API
  // instances share it. Tighter limits sit on sign-in, sign-up and failed bearer lookups. After the websocket
  // plugin's own onRequest, so a refused upgrade's socket is closed (its onResponse), not left half-open.
  const allow = limiter(deps.redis)
  app.addHook('onRequest', async (req, reply) => {
    if (req.routeOptions.url === '/health') return
    if (!(await allow(`req:ip:${ipKey(req.ip)}`, REQUESTS_PER_MINUTE))) return reply.code(429).header('retry-after', 60).send({ error: 'rate_limited' })
  })
  csrfProtection(app, deps.env)

  await app.register(healthRoutes)
  await app.register(authRoutes, deps)
  await app.register(connectorRoutes)
  await app.register(tokenRoutes, deps)
  await app.register(connectionRoutes, deps)
  await app.register(gatewayRoutes, deps)
  await app.register(mcpRoutes, deps)
  await app.register(syncRoutes, deps)
  await app.register(recordRoutes, deps)
  return app
}

export type App = Awaited<ReturnType<typeof buildApp>>
