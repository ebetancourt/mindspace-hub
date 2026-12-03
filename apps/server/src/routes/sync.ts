// Sync activity for the web app: a connection's recent runs, and "Sync now".
// Web session only, like the rest of /v1/connections; the worker does the syncing.
import { connectorById } from '@mindspace-hub/connectors'
import { schema, withTenant } from '@mindspace-hub/db'
import { desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { App, Deps } from '../app.ts'
import { syncNow, syncQueue } from '../jobs/sync.ts'
import { Err, sessionOf } from './auth.ts'

const { connections, syncRuns } = schema

const SyncRun = z.object({
  id: z.uuid(),
  stream: z.string(),
  status: z.enum(['running', 'ok', 'failed']),
  recordCount: z.number().int(),
  error: z.string().nullable(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
})
const Params = z.object({ id: z.uuid() })
/** Runs listed per connection, newest first. */
const RUNS = 20

export async function syncRoutes(app: App, deps: Deps) {
  const tags = ['Sync']

  app.get(
    '/v1/connections/:id/sync-runs',
    {
      schema: {
        operationId: 'listSyncRuns',
        tags,
        summary: "A connection's recent sync runs, newest first",
        params: Params,
        response: { 200: z.object({ runs: z.array(SyncRun) }), 401: Err, 404: Err },
      },
    },
    async (req, reply) => {
      const me = await sessionOf(deps, req)
      if (!me) return reply.code(401).send({ error: 'unauthenticated' })
      const found = await withTenant(deps.db, me.workspace.id, async (tx) => {
        const [conn] = await tx.select({ id: connections.id }).from(connections).where(eq(connections.id, req.params.id))
        if (!conn) return undefined
        return tx.select().from(syncRuns).where(eq(syncRuns.connectionId, conn.id)).orderBy(desc(syncRuns.startedAt), desc(syncRuns.id)).limit(RUNS)
      })
      if (!found) return reply.code(404).send({ error: 'not_found' })
      return {
        runs: found.map((r) => ({
          id: r.id,
          stream: r.stream,
          status: r.status,
          recordCount: r.recordCount,
          error: r.error,
          startedAt: r.startedAt.toISOString(),
          finishedAt: r.finishedAt?.toISOString() ?? null,
        })),
      }
    },
  )

  app.post(
    '/v1/connections/:id/sync',
    {
      schema: {
        operationId: 'syncNow',
        tags,
        summary: "Sync now: queue a run of each of the connection's streams",
        description: 'Returns 202 with the streams queued. A stream already waiting to run is not queued twice. 409 when the connection needs reconnecting or is paused.',
        params: Params,
        response: { 202: z.object({ streams: z.array(z.string()) }), 400: Err, 401: Err, 403: Err, 404: Err, 409: Err },
      },
    },
    async (req, reply) => {
      const me = await sessionOf(deps, req)
      if (!me) return reply.code(401).send({ error: 'unauthenticated' })
      const [conn] = await withTenant(deps.db, me.workspace.id, (tx) =>
        tx.select({ id: connections.id, connectorId: connections.connectorId, status: connections.status }).from(connections).where(eq(connections.id, req.params.id)),
      )
      if (!conn) return reply.code(404).send({ error: 'not_found' })
      const connector = connectorById(conn.connectorId)
      if (!connector?.streams) return reply.code(400).send({ error: 'no_streams' })
      if (conn.status === 'needs_reconnect' || conn.status === 'disabled') return reply.code(409).send({ error: conn.status })
      return reply.code(202).send({ streams: await syncNow(syncQueue(deps.redis), connector, me.workspace.id, conn.id) })
    },
  )
}
