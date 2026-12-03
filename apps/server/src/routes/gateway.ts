import { connectors } from '@mindspace-hub/connectors'
import { z } from 'zod'
import type { App, Deps } from '../app.ts'
import { Err } from './auth.ts'
import { bearer } from './tokens.ts'

/**
 * Mounts every connector action as a typed route:
 *   {method} /v1/{connectorId}/{connectionId}{action.path}
 * so each connector appears in the OpenAPI spec and the generated client.
 *
 * Built: bearer token, scope check, connection allowlist and the connection
 * lookup under RLS (tokens.ts). Not built yet: credential decrypt/refresh, the
 * signed ctx, idempotency and confirm headers, the raw proxy and the MCP proxy.
 * See docs/build-plan.md.
 */
export async function gatewayRoutes(app: App, deps: Deps) {
  const { authenticate, connection } = bearer(deps)
  for (const c of connectors) {
    for (const [name, a] of Object.entries(c.actions ?? {})) {
      app.route({
        method: a.method,
        url: `/v1/${c.id}/:connectionId${a.path}`,
        schema: {
          operationId: `${c.id}.${name}`,
          tags: [c.name],
          summary: a.summary,
          description: `Requires the \`${a.scope}\` scope.`,
          security: [{ token: [] }],
          params: z.object({ connectionId: z.uuid() }),
          ...(a.input ? (a.method === 'GET' ? { querystring: a.input } : { body: a.input }) : {}),
          response: { ...(a.output && { 200: a.output }), 401: Err, 403: Err, 404: Err, 429: Err },
        },
        onRequest: authenticate(a.scope),
        preHandler: connection(c.id),
        handler: (_req, reply) => reply.code(501).send({ error: 'not_implemented' }),
      })
    }
  }
}
