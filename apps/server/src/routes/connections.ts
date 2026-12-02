// The workspace's connections: list, label, disconnect. Every query runs under
// withTenant with the session's workspace, so another workspace's row is a 404.
import { schema, withTenant } from '@mindspace-hub/db'
import { asc, eq } from 'drizzle-orm'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { App, Deps } from '../app.ts'
import { sessionOf } from './auth.ts'

const { connections } = schema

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

  /** The session's workspace, or a 401. Web session only, like token management (#9): a bearer token gets 401 here. */
  async function workspaceOf(req: FastifyRequest, reply: FastifyReply) {
    const me = await sessionOf(deps, req)
    if (!me) void reply.code(401).send({ error: 'unauthenticated' })
    return me?.workspace.id
  }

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
      // credentials, sync_state, sync_runs and records go with it (ON DELETE CASCADE).
      const [row] = await withTenant(db, ws, (tx) => tx.delete(connections).where(eq(connections.id, req.params.id)).returning({ id: connections.id }))
      return row ? reply.code(204).send(null) : reply.code(404).send({ error: 'not_found' })
    },
  )
}
