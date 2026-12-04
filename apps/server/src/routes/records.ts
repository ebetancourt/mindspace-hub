// The read API over synced records: apps and agents query what the worker stored, with a
// bearer token holding the stream's scope, instead of calling the provider live.
import { connectorById } from '@mindspace-hub/connectors'
import { schema, withTenant } from '@mindspace-hub/db'
import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { App, Deps } from '../app.ts'
import { Err } from './auth.ts'
import { bearer } from './tokens.ts'

const { connections, records } = schema

const Record = z.object({
  externalId: z.string(),
  data: z.unknown(),
  /** Set when the record was deleted upstream; `data` is its last version. */
  deletedAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime(),
})

/** Where a page ended: updated_at in microseconds since the epoch, and the external id. */
const encode = (micros: string, externalId: string) => Buffer.from(JSON.stringify([micros, externalId])).toString('base64url')
function decode(cursor: string): [string, string] | undefined {
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString())
    // 18 digits stays inside bigint; Postgres text can't hold a NUL. Anything else is a 400, not a 500.
    if (Array.isArray(c) && c.length === 2 && typeof c[0] === 'string' && /^\d{1,18}$/.test(c[0]) && typeof c[1] === 'string' && !c[1].includes('\0')) {
      return c as [string, string]
    }
  } catch {}
  return undefined
}

export async function recordRoutes(app: App, deps: Deps) {
  const { authenticate } = bearer(deps)

  app.get(
    '/v1/connections/:id/records/:stream',
    {
      schema: {
        operationId: 'listRecords',
        tags: ['Records'],
        summary: "A connection's synced records of one stream, oldest change first",
        description:
          "Requires the stream's read scope (e.g. `gmail:read`). Records come in the order they last changed, deletions (tombstones) included. " +
          'Pass `cursor` from the previous page to continue. It is returned on the last page too, so keep it to fetch only what changes later. ' +
          '`updatedSince` starts from a time instead; it may repeat a record whose `updatedAt` you pass back (times are returned to the millisecond), while `cursor` resumes exactly.',
        security: [{ token: [] }],
        params: z.object({ id: z.uuid(), stream: z.string() }),
        querystring: z.object({
          cursor: z.string().max(512).optional(),
          // From 1970 on: Postgres refuses year 0, and a cursor can't hold a negative time.
          updatedSince: z.iso.datetime().refine((s) => Date.parse(s) >= 0, 'from 1970-01-01 on').optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
        response: {
          200: z.object({ records: z.array(Record), cursor: z.string().nullable(), hasMore: z.boolean() }),
          400: Err,
          401: Err,
          403: Err,
          404: Err,
          429: Err,
        },
      },
      // The scope depends on the stream, known only once the connection is found.
      onRequest: authenticate(),
    },
    async (req, reply) => {
      const t = req.bearer!
      const { id, stream: streamName } = req.params
      const { cursor, updatedSince, limit } = req.query
      const after = cursor === undefined ? undefined : decode(cursor)
      if (cursor !== undefined && !after) return reply.code(400).send({ error: 'invalid_cursor' })

      const result = await withTenant(deps.db, t.workspaceId, async (tx) => {
        if (t.connectionIds && !t.connectionIds.includes(id)) return 'not_found' as const
        const [conn] = await tx.select({ connectorId: connections.connectorId }).from(connections).where(eq(connections.id, id))
        const streams = conn && connectorById(conn.connectorId)?.streams
        const stream = streams && Object.hasOwn(streams, streamName) ? streams[streamName] : undefined
        if (!stream) return 'not_found' as const
        if (!t.scopes.includes(stream.scope)) return 'insufficient_scope' as const

        // Sync pages stamp updated_at in commit order (savePage in jobs/sync.ts), so a plain snapshot
        // sees a prefix of them and a cursor never passes a change still to commit.
        const micros = sql<string>`(extract(epoch from ${records.updatedAt}) * 1000000)::bigint::text`
        const position = after && sql`(${records.updatedAt}, ${records.externalId}) > (timestamptz 'epoch' + ${after[0]}::bigint * interval '1 microsecond', ${after[1]})`
        // ponytail: sorts the stream's rows per page (the PK only narrows to the stream). Add an index on
        // (connection_id, stream, updated_at, external_id) when a stream gets large.
        return tx
          .select({ externalId: records.externalId, data: records.data, deletedAt: records.deletedAt, updatedAt: records.updatedAt, micros })
          .from(records)
          .where(and(eq(records.connectionId, id), eq(records.stream, streamName), updatedSince ? gt(records.updatedAt, new Date(updatedSince)) : undefined, position))
          .orderBy(asc(records.updatedAt), asc(records.externalId))
          .limit(limit + 1)
      })
      if (result === 'not_found') return reply.code(404).send({ error: 'not_found' })
      if (result === 'insufficient_scope') return reply.code(403).send({ error: 'insufficient_scope' })

      const page = result.slice(0, limit)
      const last = page.at(-1)
      return {
        records: page.map((r) => ({ externalId: r.externalId, data: r.data, deletedAt: r.deletedAt?.toISOString() ?? null, updatedAt: r.updatedAt.toISOString() })),
        // Always a cursor to poll from, even when nothing matched yet.
        cursor: last ? encode(last.micros, last.externalId) : (cursor ?? (updatedSince ? encode(String(Date.parse(updatedSince) * 1000), '') : null)),
        hasMore: result.length > limit,
      }
    },
  )
}
