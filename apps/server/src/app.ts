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
import { authRoutes, csrfProtection } from './routes/auth.ts'
import { connectionRoutes } from './routes/connections.ts'
import { connectorRoutes } from './routes/connectors.ts'
import { gatewayRoutes } from './routes/gateway.ts'
import { healthRoutes } from './routes/health.ts'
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

  await app.register(cookie)
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } }) // the live sign-in view (routes/connections.ts)
  csrfProtection(app, deps.env)

  await app.register(healthRoutes)
  await app.register(authRoutes, deps)
  await app.register(connectorRoutes)
  await app.register(tokenRoutes, deps)
  await app.register(connectionRoutes, deps)
  await app.register(gatewayRoutes, deps)
  await app.register(syncRoutes, deps)
  await app.register(recordRoutes, deps)
  return app
}

export type App = Awaited<ReturnType<typeof buildApp>>
