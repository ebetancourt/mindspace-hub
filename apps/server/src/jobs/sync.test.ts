// Sync against the real database as the app role, with a test connector whose stream
// is scripted per test. Fixtures go in as the owner role. Needs DATABASE_URL,
// MIGRATION_DATABASE_URL and REDIS_URL.
import { randomBytes } from 'node:crypto'
import { createDb, schema } from '@mindspace-hub/db'
import { apiKey, type Connector, defineConnector, type Stream, stream, z } from '@mindspace-hub/sdk'
import { eq, inArray } from 'drizzle-orm'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { buildApp, type App } from '../app.ts'
import { createSecrets } from '../services/secrets.ts'
import { signedInAccount, testQueue } from '../testing.ts'
import { RefusedJob, runSync, scheduleSync, schedulerId, unscheduleSync } from './sync.ts'

const url = process.env.DATABASE_URL
const ownerUrl = process.env.MIGRATION_DATABASE_URL
const redisUrl = process.env.REDIS_URL

describe.skipIf(!url || !ownerUrl || !redisUrl)('sync', () => {
  const db = createDb(url!)
  const owner = createDb(ownerUrl!) // bypasses RLS: fixtures only
  const redis = new Redis(redisUrl!)
  const secrets = createSecrets({ SECRETS_KEY: randomBytes(32).toString('base64'), SECRETS_KEY_VERSION: 1, SECRETS_KEYS_PREVIOUS: new Map() })
  const workspaces: string[] = []

  /** The stream under test; each test swaps in its own run(). */
  let run: Stream['run'] = async () => ({ records: [], cursor: null, done: true })
  let more: Stream['run'] = async () => ({ records: [], cursor: null, done: true })
  const calls: unknown[] = []
  const testConnector = defineConnector({
    id: 'synctest',
    name: 'Sync test',
    auth: apiKey({ fields: z.object({ key: z.string() }), header: 'Authorization', format: 'Bearer {key}' }),
    baseUrl: 'https://synctest.invalid',
    identify: async () => ({ externalId: 'x', name: 'x' }),
    scopes: { 'synctest:read': 'Read' },
    streams: {
      items: stream({
        scope: 'synctest:read',
        every: '15m',
        run: (ctx, cursor) => {
          calls.push(cursor)
          return run(ctx, cursor)
        },
      }),
      more: stream({ scope: 'synctest:read', every: '15m', run: (ctx, cursor) => more(ctx, cursor) }),
    },
  })
  const deps = { db, secrets, find: (id: string): Connector | undefined => (id === 'synctest' ? testConnector : undefined) }

  /** A workspace with one synctest connection and its credential. */
  async function connection(status: 'active' | 'needs_reconnect' = 'active') {
    const { workspaceId, session } = await signedInAccount(owner, 'sync')
    workspaces.push(workspaceId)
    const [c] = await owner.insert(schema.connections).values({ workspaceId, connectorId: 'synctest', externalAccountId: 'acct', displayName: 'acct', status }).returning()
    await owner.insert(schema.credentials).values({ connectionId: c!.id, workspaceId, ...secrets.encrypt({ key: 'k' }) })
    return { workspaceId, session, job: { data: { workspaceId, connectionId: c!.id, stream: 'items' } } }
  }
  const runs = (connectionId: string) => owner.select().from(schema.syncRuns).where(eq(schema.syncRuns.connectionId, connectionId))
  const conn = async (id: string) => (await owner.select().from(schema.connections).where(eq(schema.connections.id, id)))[0]!

  beforeAll(() => {
    calls.length = 0
  })

  afterAll(async () => {
    if (workspaces.length) await owner.delete(schema.workspaces).where(inArray(schema.workspaces.id, workspaces))
    await db.$client.end()
    await owner.$client.end()
    redis.disconnect()
  })

  test('the cursor persists across runs, pages commit with their records, and deletes become tombstones', async () => {
    const { job } = await connection()
    calls.length = 0
    run = async (_ctx, cursor) => {
      const n = (cursor as { n: number } | null)?.n ?? 0
      // First run: two pages. Second run: one page that deletes a record.
      if (n === 0) return { records: [{ externalId: 'a', data: { v: 1 } }], cursor: { n: 1 }, done: false }
      if (n === 1) return { records: [{ externalId: 'b', data: { v: 1 } }], cursor: { n: 2 }, done: true }
      return { records: [{ externalId: 'a', data: {}, deleted: true }, { externalId: 'c', data: { v: 2 } }], cursor: { n: 3 }, done: true }
    }
    expect(await runSync(deps, job)).toEqual({ status: 'ok', records: 2 })
    expect(await runSync(deps, job)).toEqual({ status: 'ok', records: 2 })
    expect(calls).toEqual([null, { n: 1 }, { n: 2 }])

    const [state] = await owner.select().from(schema.syncState).where(eq(schema.syncState.connectionId, job.data.connectionId))
    expect(state!.cursor).toEqual({ n: 3 })
    const recs = await owner.select().from(schema.records).where(eq(schema.records.connectionId, job.data.connectionId)).orderBy(schema.records.externalId)
    expect(recs.map((r) => [r.externalId, r.data, !!r.deletedAt])).toEqual([
      ['a', { v: 1 }, true], // the tombstone keeps the last data
      ['b', { v: 1 }, false],
      ['c', { v: 2 }, false],
    ])
    const r = await runs(job.data.connectionId)
    expect(r.map((x) => [x.status, x.recordCount])).toEqual([['ok', 2], ['ok', 2]])
    expect(r.every((x) => x.finishedAt)).toBe(true)
    expect((await conn(job.data.connectionId)).lastSyncAt).not.toBeNull()
  })

  test('a failure writes a failed run and last_error, keeps the last good cursor, and the next good run clears it', async () => {
    const { job } = await connection()
    run = async (_ctx, cursor) => (cursor ? Promise.reject(new Error('synctest: GET /items returned 503')) : { records: [{ externalId: 'a', data: {} }], cursor: { n: 1 }, done: false })
    await expect(runSync(deps, job)).rejects.toThrow('returned 503')

    const [failed] = await runs(job.data.connectionId)
    expect(failed).toMatchObject({ status: 'failed', recordCount: 1, error: 'synctest: GET /items returned 503' })
    expect(failed!.finishedAt).not.toBeNull()
    expect(await conn(job.data.connectionId)).toMatchObject({ status: 'error', lastError: 'synctest: GET /items returned 503' })
    const [state] = await owner.select().from(schema.syncState).where(eq(schema.syncState.connectionId, job.data.connectionId))
    expect(state!.cursor).toEqual({ n: 1 }) // the page before the failure was kept

    run = async () => ({ records: [], cursor: { n: 2 }, done: true })
    await runSync(deps, job)
    expect(await conn(job.data.connectionId)).toMatchObject({ status: 'active', lastError: null })
  })

  test('a failing stream keeps the connection failing while its sibling streams succeed', async () => {
    const { job } = await connection()
    const other = { data: { ...job.data, stream: 'more' } }
    run = async () => ({ records: [], cursor: null, done: true })
    more = async () => Promise.reject(new Error('synctest: GET /more returned 403'))
    await expect(runSync(deps, other)).rejects.toThrow('403')
    await runSync(deps, job) // ok, after the failure
    expect(await conn(job.data.connectionId)).toMatchObject({ status: 'error', lastError: 'synctest: GET /more returned 403' })
    expect((await conn(job.data.connectionId)).lastSyncAt).not.toBeNull()
    more = async () => ({ records: [], cursor: null, done: true })
    await runSync(deps, other) // the failing stream recovers
    expect(await conn(job.data.connectionId)).toMatchObject({ status: 'active', lastError: null })
  })

  test('a run left running by a crashed worker is closed as failed once stale, and the stream runs again', async () => {
    const { job } = await connection()
    await owner.insert(schema.syncRuns).values({ ...job.data, status: 'running', startedAt: new Date(Date.now() - 2 * 3600_000) })
    run = async () => ({ records: [], cursor: null, done: true })
    expect(await runSync(deps, job)).toEqual({ status: 'ok', records: 0 })
    const r = await runs(job.data.connectionId)
    expect(r.map((x) => x.status).sort()).toEqual(['failed', 'ok'])
    expect(r.find((x) => x.status === 'failed')!.error).toMatch(/^interrupted/)
  })

  test('the worker refuses a job whose workspace does not own the connection', async () => {
    const victim = await connection()
    const attacker = await connection()
    calls.length = 0
    const forged = { data: { ...victim.job.data, workspaceId: attacker.workspaceId } }
    await expect(runSync(deps, forged)).rejects.toThrow(RefusedJob)
    expect(calls).toEqual([]) // never called upstream
    expect(await runs(victim.job.data.connectionId)).toEqual([])
    expect(await owner.select().from(schema.syncRuns).where(eq(schema.syncRuns.workspaceId, attacker.workspaceId))).toEqual([])
  })

  test('an unknown stream fails the job without refusing it, so its scheduler survives an older worker', async () => {
    const { job } = await connection()
    const err = await runSync(deps, { data: { ...job.data, stream: 'newer' } }).catch((e) => e)
    expect(err.message).toBe('synctest has no stream newer')
    expect(err).not.toBeInstanceOf(RefusedJob)
  })

  test("an ok run keeps a reconnect reason set while it ran", async () => {
    const { job } = await connection()
    run = async () => {
      await owner.update(schema.connections).set({ status: 'needs_reconnect', lastError: 'Google refused the refresh token.' }).where(eq(schema.connections.id, job.data.connectionId))
      return { records: [], cursor: null, done: true }
    }
    await runSync(deps, job)
    expect(await conn(job.data.connectionId)).toMatchObject({ status: 'needs_reconnect', lastError: 'Google refused the refresh token.' })
  })

  test('a connection that needs reconnecting is skipped, and a stream already running is not run twice', async () => {
    const paused = await connection('needs_reconnect')
    calls.length = 0
    expect(await runSync(deps, paused.job)).toEqual({ status: 'skipped', records: 0 })

    const { job } = await connection()
    await owner.insert(schema.syncRuns).values({ ...job.data, status: 'running' })
    expect(await runSync(deps, job)).toEqual({ status: 'skipped', records: 0 })
    expect(calls).toEqual([])
  })

  test('connect schedules one job scheduler per stream, and disconnect removes them', async () => {
    const queue = testQueue(redis)
    try {
      await scheduleSync(queue, testConnector, 'ws', 'conn')
      await scheduleSync(queue, testConnector, 'ws', 'conn') // reconnect: same scheduler
      const s = (await queue.getJobSchedulers()).find((x) => x.key === schedulerId({ connectionId: 'conn', stream: 'items' }))
      expect(await queue.getJobSchedulersCount()).toBe(2)
      expect(s).toMatchObject({ every: 15 * 60_000, template: { data: { workspaceId: 'ws', connectionId: 'conn', stream: 'items' } } })
      await unscheduleSync(queue, testConnector, 'conn')
      expect(await queue.getJobSchedulersCount()).toBe(0)
    } finally {
      await queue.drop()
    }
  })

  describe('routes', () => {
    let app: App
    const syncQueue = testQueue(redis)
    const csrf = 'csrf-token'
    const call = (method: 'GET' | 'POST', path: string, session?: string) =>
      app.inject({ method, url: path, headers: { 'x-csrf-token': csrf }, cookies: { msh_csrf: csrf, ...(session && { msh_session: session }) } })

    beforeAll(async () => {
      app = await buildApp({}, { db, redis, secrets, syncQueue, env: { PUBLIC_URL: 'http://localhost:5173', MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: undefined, MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: undefined } })
    })
    afterAll(async () => {
      await app.close()
      await syncQueue.drop()
    })

    /** A workspace with one connection of a registry connector. */
    async function seeded(connectorId: string, status: 'active' | 'needs_reconnect' = 'active') {
      const { workspaceId, session } = await signedInAccount(owner, 'sync-routes')
      workspaces.push(workspaceId)
      const [c] = await owner.insert(schema.connections).values({ workspaceId, connectorId, externalAccountId: 'acct', displayName: 'acct', status }).returning()
      return { workspaceId, session, id: c!.id }
    }

    test('sync-runs lists the newest runs first, only for the workspace that owns the connection', async () => {
      const a = await seeded('todoist')
      const b = await seeded('todoist')
      await owner.insert(schema.syncRuns).values([
        { workspaceId: a.workspaceId, connectionId: a.id, stream: 'tasks', status: 'ok', recordCount: 3, startedAt: new Date(Date.now() - 60_000), finishedAt: new Date() },
        { workspaceId: a.workspaceId, connectionId: a.id, stream: 'tasks', status: 'failed', error: 'todoist: POST /sync returned 500', startedAt: new Date(), finishedAt: new Date() },
      ])
      const res = await call('GET', `/v1/connections/${a.id}/sync-runs`, a.session)
      expect(res.statusCode).toBe(200)
      expect(res.json().runs.map((r: { status: string; recordCount: number; error: string | null }) => [r.status, r.recordCount, r.error])).toEqual([
        ['failed', 0, 'todoist: POST /sync returned 500'],
        ['ok', 3, null],
      ])
      expect((await call('GET', `/v1/connections/${a.id}/sync-runs`, b.session)).statusCode).toBe(404)
      expect((await call('GET', `/v1/connections/${a.id}/sync-runs`)).statusCode).toBe(401)
    })

    test('sync now queues each stream once, and refuses what it cannot sync', async () => {
      const a = await seeded('todoist')
      const other = await seeded('todoist')
      const res = await call('POST', `/v1/connections/${a.id}/sync`, a.session)
      expect(res.statusCode).toBe(202)
      expect(res.json()).toEqual({ streams: ['tasks', 'projects'] })
      expect((await call('POST', `/v1/connections/${a.id}/sync`, other.session)).statusCode).toBe(404)
      expect((await call('POST', `/v1/connections/${a.id}/sync`)).statusCode).toBe(401)
      const broken = await seeded('todoist', 'needs_reconnect')
      expect((await call('POST', `/v1/connections/${broken.id}/sync`, broken.session)).json()).toEqual({ error: 'needs_reconnect' })
      const karakeep = await seeded('karakeep')
      expect((await call('POST', `/v1/connections/${karakeep.id}/sync`, karakeep.session)).json()).toEqual({ error: 'no_streams' })
      expect((await syncQueue.getJobs(['waiting'])).map((j) => j.data).sort((x, y) => x.stream.localeCompare(y.stream))).toEqual([
        { workspaceId: a.workspaceId, connectionId: a.id, stream: 'projects' },
        { workspaceId: a.workspaceId, connectionId: a.id, stream: 'tasks' },
      ])
      // A second click while those still wait adds nothing.
      expect((await call('POST', `/v1/connections/${a.id}/sync`, a.session)).statusCode).toBe(202)
      expect(await syncQueue.getJobCountByTypes('waiting')).toBe(2)
    })
  })
})
