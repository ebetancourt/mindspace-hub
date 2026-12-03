// Background sync: one BullMQ job scheduler per connection and stream, and the
// processor the worker runs for each job. The API only enqueues; the worker only
// reads and writes Postgres under RLS. They never call each other.
import { connectorById } from '@mindspace-hub/connectors'
import { type Db, schema, type Tx, withTenant } from '@mindspace-hub/db'
import { type Connector, everyMs, type SyncRecord } from '@mindspace-hub/sdk'
import { type Job, Queue } from 'bullmq'
import { and, eq, gt, lt, sql } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { buildCtx, type CtxDeps } from '../services/ctx.ts'

/** Every job names its workspace and connection; the worker sets the RLS tenant
 * from workspaceId before it reads anything. */
export type SyncJob = { workspaceId: string; connectionId: string; stream: string }

export const SYNC_QUEUE = 'sync'

/** One job scheduler per connection and stream (Queue.upsertJobScheduler). */
export const schedulerId = (j: Pick<SyncJob, 'connectionId' | 'stream'>) => `${j.connectionId}:${j.stream}`

/** Redis runs with noeviction, so finished jobs must go: sync_runs in Postgres is the history. */
const cleanup = { removeOnComplete: { count: 1000 }, removeOnFail: { age: 7 * 86_400 } }

/** On connect and reconnect: a scheduler per stream. The first job runs straight away. */
export async function scheduleSync(queue: Queue<SyncJob>, connector: Connector, workspaceId: string, connectionId: string) {
  for (const [stream, s] of Object.entries(connector.streams ?? {})) {
    await queue.upsertJobScheduler(schedulerId({ connectionId, stream }), { every: everyMs(s.every) }, { name: stream, data: { workspaceId, connectionId, stream }, opts: cleanup })
  }
}

/** On disconnect. */
export async function unscheduleSync(queue: Queue<SyncJob>, connector: Connector, connectionId: string) {
  for (const stream of Object.keys(connector.streams ?? {})) await queue.removeJobScheduler(schedulerId({ connectionId, stream }))
}

/** "Sync now": one job per stream. While one is still waiting or running, another click adds nothing. */
export async function syncNow(queue: Queue<SyncJob>, connector: Connector, workspaceId: string, connectionId: string) {
  const streams = Object.keys(connector.streams ?? {})
  for (const stream of streams) {
    await queue.add(stream, { workspaceId, connectionId, stream }, { ...cleanup, deduplication: { id: `now:${schedulerId({ connectionId, stream })}` } })
  }
  return streams
}

/** A run left `running` this long ago is a crashed worker's, and no longer blocks a new one. */
const STALE_MS = 60 * 60_000
/** A stream that never says done stops here rather than loop forever. */
const MAX_PAGES = 1000
/** sync_runs kept per connection. ponytail: pruned per run; a nightly job if this shows up in profiles. */
const KEEP_RUNS_DAYS = 30

export type SyncDeps = CtxDeps & { find?: (id: string) => Connector | undefined }

/**
 * Runs one job: checks that the job's workspace owns the connection (RLS hides it
 * otherwise), then calls stream.run page by page until done. Each page's records
 * and cursor commit together, so a crash resumes from the last saved page.
 * A ctx is built per page, so a token refreshed mid-run is picked up.
 */
export async function runSync(deps: SyncDeps, job: Pick<Job<SyncJob>, 'data'>): Promise<{ status: 'ok' | 'skipped'; records: number }> {
  const { workspaceId, connectionId, stream: streamName } = job.data
  const { db } = deps
  const tenant = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(db, workspaceId, fn)
  const [conn] = await tenant((tx) => tx.select().from(schema.connections).where(eq(schema.connections.id, connectionId)))
  if (!conn) throw new RefusedJob(`connection ${connectionId} is not in workspace ${workspaceId}`)
  const connector = (deps.find ?? connectorById)(conn.connectorId)
  const stream = connector?.streams?.[streamName]
  // Not RefusedJob: a worker older than the API may not know a new stream yet, and its scheduler must survive.
  if (!connector || !stream) throw new Error(`${conn.connectorId} has no stream ${streamName}`)
  // A connection waiting for its owner to reconnect, or paused, isn't called upstream.
  if (conn.status === 'needs_reconnect' || conn.status === 'disabled') return { status: 'skipped', records: 0 }

  const run = await startRun(db, job.data)
  if (!run) return { status: 'skipped', records: 0 } // another run of this stream is in progress

  let records = 0
  try {
    const [state] = await tenant((tx) =>
      tx.select({ cursor: schema.syncState.cursor }).from(schema.syncState).where(and(eq(schema.syncState.connectionId, connectionId), eq(schema.syncState.stream, streamName))),
    )
    let cursor = state?.cursor ?? null
    for (let page = 0; ; page++) {
      if (page === MAX_PAGES) throw new Error(`stopped after ${MAX_PAGES} pages without finishing`)
      const ctx = await buildCtx(deps, connector, { id: conn.id, workspaceId, baseUrl: (conn.settings as { baseUrl?: string }).baseUrl })
      const result = await stream.run(ctx, cursor)
      cursor = result.cursor ?? null
      await tenant(async (tx) => {
        await savePage(tx, { connectionId, workspaceId, stream: streamName }, result.records, cursor)
        await tx.update(schema.syncRuns).set({ recordCount: sql`${schema.syncRuns.recordCount} + ${result.records.length}` }).where(eq(schema.syncRuns.id, run.id))
      })
      records += result.records.length
      if (result.done) break
    }
  } catch (e) {
    // ponytail: a page that can never commit (say, jsonb refusing a \u0000) fails every run at the
    // same cursor, with the driver's message as last_error. Skip or quarantine records if that shows up.
    const error = String((e as Error)?.message ?? e).slice(0, 500)
    await tenant(async (tx) => {
      await tx.update(schema.syncRuns).set({ status: 'failed', error, finishedAt: new Date() }).where(eq(schema.syncRuns.id, run.id))
      // needs_reconnect (set by buildCtx) and disabled outrank a sync error.
      await tx
        .update(schema.connections)
        .set({ lastError: error, status: sql`case when ${schema.connections.status} = 'active' then 'error' else ${schema.connections.status} end` })
        .where(eq(schema.connections.id, connectionId))
    })
    throw e
  }
  await tenant(async (tx) => {
    const now = new Date()
    await tx.update(schema.syncRuns).set({ status: 'ok', finishedAt: now }).where(eq(schema.syncRuns.id, run.id))
    // Health is per connection, runs are per stream: stay failing while another stream's latest run failed.
    // The row lock orders this against a sibling stream's failure committing at the same moment.
    await tx.select({ id: schema.connections.id }).from(schema.connections).where(eq(schema.connections.id, connectionId)).for('update')
    const failing = await tx.execute(sql`
      select 1 from (
        select distinct on (stream) status from sync_runs
        where connection_id = ${connectionId} and status <> 'running'
        order by stream, started_at desc
      ) latest where status = 'failed' limit 1`)
    // Only a sync error is cleared: needs_reconnect's reason (set by a refresh) stays.
    const isError = sql`${schema.connections.status} = 'error'`
    const healthy = failing.length === 0 && {
      lastError: sql`case when ${isError} then null else ${schema.connections.lastError} end`,
      status: sql`case when ${isError} then 'active' else ${schema.connections.status} end`,
    }
    await tx
      .update(schema.connections)
      .set({ lastSyncAt: now, ...healthy })
      .where(eq(schema.connections.id, connectionId))
    await tx.delete(schema.syncRuns).where(and(eq(schema.syncRuns.connectionId, connectionId), lt(schema.syncRuns.startedAt, new Date(now.getTime() - KEEP_RUNS_DAYS * 86_400_000))))
  })
  return { status: 'ok', records }
}

/** One page in one transaction: its records (deletes as tombstones) and the cursor that follows them. */
export async function savePage(tx: Tx, { connectionId, workspaceId, stream }: { connectionId: string; workspaceId: string; stream: string }, records: SyncRecord[], cursor: unknown) {
  // The cursor first: its row lock serialises the pages that write one stream (a stale run still going
  // while the next starts), and every updated_at below is stamped while holding it, with clock_timestamp()
  // rather than the transaction's start. So stamps follow commit order (a commit is visible before its
  // locks go), and a reader of the records API resuming from the last (updated_at, external_id) it saw
  // never misses a page that committed late.
  await tx
    .insert(schema.syncState)
    .values({ connectionId, workspaceId, stream, cursor })
    .onConflictDoUpdate({ target: [schema.syncState.connectionId, schema.syncState.stream], set: { cursor, updatedAt: new Date() } })
  // ponytail: wall-clock stamps; a backwards NTP step between two pages could sort a page behind a
  // cursor already returned. A per-stream sequence if that ever matters.
  const updatedAt = sql`clock_timestamp()`
  for (const r of records) {
    const deletedAt = r.deleted ? updatedAt : null
    await tx
      .insert(schema.records)
      .values({ connectionId, workspaceId, stream, externalId: r.externalId, data: r.data ?? {}, deletedAt, updatedAt })
      // A tombstone keeps the record's last data, and moves it up the read API's order like any change;
      // a delete the provider sends again changes nothing.
      .onConflictDoUpdate({
        target: [schema.records.connectionId, schema.records.stream, schema.records.externalId],
        set: r.deleted
          ? {
              deletedAt: sql`coalesce(${schema.records.deletedAt}, clock_timestamp())`,
              updatedAt: sql`case when ${schema.records.deletedAt} is null then clock_timestamp() else ${schema.records.updatedAt} end`,
            }
          : { data: r.data ?? {}, deletedAt: null, updatedAt },
      })
  }
}

/** A job the worker will never run: its workspace doesn't own the connection. The worker drops its scheduler. */
export class RefusedJob extends Error {}

/** Writes a `running` row unless one for this stream started within STALE_MS; an older
 * one is a crashed worker's, and is closed as failed. The transaction-scoped advisory
 * lock makes check-and-insert atomic across workers. */
async function startRun(db: Db, { workspaceId, connectionId, stream }: SyncJob) {
  return withTenant(db, workspaceId, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${schedulerId({ connectionId, stream })}))`)
    const busy = await tx
      .select({ id: schema.syncRuns.id })
      .from(schema.syncRuns)
      .where(and(eq(schema.syncRuns.connectionId, connectionId), eq(schema.syncRuns.stream, stream), eq(schema.syncRuns.status, 'running'), gt(schema.syncRuns.startedAt, new Date(Date.now() - STALE_MS))))
    if (busy.length) return undefined
    await tx
      .update(schema.syncRuns)
      .set({ status: 'failed', error: 'interrupted: the worker stopped during this sync', finishedAt: new Date() })
      .where(and(eq(schema.syncRuns.connectionId, connectionId), eq(schema.syncRuns.stream, stream), eq(schema.syncRuns.status, 'running')))
    const [run] = await tx.insert(schema.syncRuns).values({ workspaceId, connectionId, stream, status: 'running' }).returning({ id: schema.syncRuns.id })
    return run!
  })
}

let shared: Queue<SyncJob> | undefined
/** The API's handle on the sync queue: deps.syncQueue, or one made on first use (spec generation has no Redis). */
export const syncQueue = ({ redis, syncQueue }: { redis: Redis; syncQueue?: Queue<SyncJob> }): Queue<SyncJob> =>
  syncQueue ?? (shared ??= new Queue<SyncJob>(SYNC_QUEUE, { connection: redis }))
