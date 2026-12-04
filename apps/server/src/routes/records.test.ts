// The read API over synced records against the real database, as the app role. Records are
// written by the worker's own savePage. Needs DATABASE_URL, MIGRATION_DATABASE_URL and REDIS_URL.
import { createDb, schema, type Tx, withTenant } from '@mindspace-hub/db'
import type { SyncRecord } from '@mindspace-hub/sdk'
import { inArray, sql } from 'drizzle-orm'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { buildApp, type App } from '../app.ts'
import { savePage } from '../jobs/sync.ts'
import { signedInAccount, testQueue } from '../testing.ts'

const url = process.env.DATABASE_URL
const ownerUrl = process.env.MIGRATION_DATABASE_URL
const redisUrl = process.env.REDIS_URL

describe.skipIf(!url || !ownerUrl || !redisUrl)('records API', { timeout: 60_000 }, () => {
  const db = createDb(url!)
  const owner = createDb(ownerUrl!) // bypasses RLS: fixtures only
  const redis = new Redis(redisUrl!)
  const syncQueue = testQueue(redis)
  const csrf = 'test-csrf'
  let app: App
  const ws: string[] = []

  /** A workspace with a Google and a Todoist connection, and a token minted on the web. */
  async function account(scopes: string[], only?: 'google') {
    const a = await signedInAccount(owner, 'records')
    ws.push(a.workspaceId)
    const [google, todoist] = await owner
      .insert(schema.connections)
      .values([
        { workspaceId: a.workspaceId, connectorId: 'google', externalAccountId: 'g', displayName: 'ada@example.com' },
        { workspaceId: a.workspaceId, connectorId: 'todoist', externalAccountId: 't', displayName: 'ada@todoist.example' },
      ])
      .returning()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/tokens',
      payload: { name: 'reader', scopes, ...(only && { connectionIds: [google!.id] }) },
      headers: { 'x-csrf-token': csrf },
      cookies: { msh_csrf: csrf, msh_session: a.session },
    })
    expect(res.statusCode).toBe(201)
    return { ...a, google: google!.id, todoist: todoist!.id, token: res.json().secret as string }
  }
  const save = (a: { workspaceId: string }, connectionId: string, stream: string, records: SyncRecord[]) =>
    withTenant(db, a.workspaceId, (tx) => savePage(tx, { connectionId, workspaceId: a.workspaceId, stream }, records, null))
  const get = (token: string, path: string) => app.inject({ url: path, headers: { authorization: `Bearer ${token}` } })
  const ids = (body: { records: { externalId: string; deletedAt: string | null }[] }) => body.records.map((r) => (r.deletedAt ? `-${r.externalId}` : r.externalId))

  beforeAll(async () => {
    app = await buildApp({}, { db, redis, syncQueue, secrets: undefined as never, env: { PUBLIC_URL: 'http://localhost:5173', MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: undefined, MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: undefined } })
  })
  afterAll(async () => {
    if (ws.length) await owner.delete(schema.workspaces).where(inArray(schema.workspaces.id, ws))
    await app.close()
    await syncQueue.drop()
    await db.$client.end()
    await owner.$client.end()
    redis.disconnect()
  })

  test('pages in the order records changed, tombstones included; the last cursor fetches only later changes', async () => {
    const a = await account(['gmail:read'])
    await save(a, a.google, 'gmail', ['m1', 'm2', 'm3'].map((id) => ({ externalId: id, data: { id } })))
    const path = `/v1/connections/${a.google}/records/gmail`

    const first = (await get(a.token, `${path}?limit=2`)).json()
    expect(ids(first)).toEqual(['m1', 'm2'])
    expect(first.hasMore).toBe(true)
    const second = (await get(a.token, `${path}?limit=2&cursor=${first.cursor}`)).json()
    expect(second).toMatchObject({ records: [{ externalId: 'm3', data: { id: 'm3' }, deletedAt: null }], hasMore: false })

    // The database's clock, between the two syncs, to the millisecond.
    const pause = () => new Promise((r) => setTimeout(r, 5))
    await pause()
    const [{ mid }] = (await owner.execute(sql`select to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as mid`)) as unknown as [{ mid: string }]
    await pause()
    await save(a, a.google, 'gmail', [{ externalId: 'm1', data: {}, deleted: true }, { externalId: 'm4', data: { id: 'm4' } }])
    const later = (await get(a.token, `${path}?cursor=${second.cursor}`)).json()
    expect(ids(later)).toEqual(['-m1', 'm4'])
    expect(later.records[0].data).toEqual({ id: 'm1' }) // a tombstone keeps the last data
    const idle = (await get(a.token, `${path}?cursor=${later.cursor}`)).json()
    expect(idle).toEqual({ records: [], cursor: later.cursor, hasMore: false })
    await save(a, a.google, 'gmail', [{ externalId: 'm1', data: {}, deleted: true }]) // the provider repeats a delete
    expect((await get(a.token, `${path}?cursor=${later.cursor}`)).json().records).toEqual([])

    expect(ids((await get(a.token, `${path}?updatedSince=${mid}`)).json())).toEqual(['-m1', 'm4'])
    const crafted = (c: unknown) => Buffer.from(JSON.stringify(c)).toString('base64url')
    for (const bad of ['nope', crafted(['99999999999999999999', 'x']), crafted(['1', 'a\u0000b']), crafted([1, 'x'])]) {
      expect((await get(a.token, `${path}?cursor=${bad}`)).json()).toEqual({ error: 'invalid_cursor' })
    }
    for (const early of ['0000-01-01T00:00:00Z', '1969-01-01T00:00:00Z']) expect((await get(a.token, `${path}?updatedSince=${early}`)).statusCode).toBe(400)
    const none = (await get(a.token, `${path}?updatedSince=2999-01-01T00:00:00Z`)).json()
    expect(none).toMatchObject({ records: [], hasMore: false })
    expect((await get(a.token, `${path}?cursor=${none.cursor}`)).json().records).toEqual([])
    expect((await get(a.token, `/v1/connections/${a.google}/records/constructor`)).statusCode).toBe(404)
  })

  test("the scope is the stream's area: gmail:read reads gmail, not drive or Todoist", async () => {
    const a = await account(['gmail:read'])
    expect((await get(a.token, `/v1/connections/${a.google}/records/gmail`)).statusCode).toBe(200)
    for (const path of [`/v1/connections/${a.google}/records/drive`, `/v1/connections/${a.todoist}/records/tasks`]) {
      const res = await get(a.token, path)
      expect(res.statusCode).toBe(403)
      expect(res.json()).toEqual({ error: 'insufficient_scope' })
    }
    expect((await get(a.token, `/v1/connections/${a.google}/records/tasks`)).statusCode).toBe(404) // not a Google stream
    expect((await get('msh_nope', `/v1/connections/${a.google}/records/gmail`)).statusCode).toBe(401)
  })

  test("another workspace's connection, or one outside the token's allowlist, is not found", async () => {
    const a = await account(['gmail:read', 'todoist:read'], 'google')
    const b = await account(['gmail:read'])
    await save(b, b.google, 'gmail', [{ externalId: 'secret', data: {} }])
    const res = await get(a.token, `/v1/connections/${b.google}/records/gmail`)
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toContain('secret')
    expect((await get(a.token, `/v1/connections/${a.todoist}/records/tasks`)).statusCode).toBe(404) // not in the allowlist
  })

  test('pagination is stable while syncs write: a page committing late is not skipped by a reader that moved on', async () => {
    const a = await account(['todoist:read'])
    await save(a, a.todoist, 'tasks', ['t1', 't2'].map((id) => ({ externalId: id, data: { v: 1 } })))
    const path = `/v1/connections/${a.todoist}/records/tasks`
    const page = (tx: Tx, ids: string[]) => savePage(tx, { connectionId: a.todoist, workspaceId: a.workspaceId, stream: 'tasks' }, ids.map((id) => ({ externalId: id, data: { v: 2 } })), null)

    const gate = () => {
      let open!: () => void
      return Object.assign(new Promise<void>((r) => (open = r)), { open: () => open() })
    }
    // Page B's transaction begins first (say, a stale run still going), then page A writes and holds.
    const bBegan = gate(), aWrote = gate(), commitA = gate(), bWrote = gate(), commitB = gate()
    const pageB = withTenant(db, a.workspaceId, async (tx) => {
      await tx.execute(sql`select 1`)
      bBegan.open()
      await aWrote
      await page(tx, ['b1']) // waits for A's cursor row
      bWrote.open()
      await commitB
    })
    await bBegan
    const pageA = withTenant(db, a.workspaceId, async (tx) => {
      await page(tx, ['a1', 't1'])
      aWrote.open()
      await commitA
    })
    await aWrote
    await new Promise((r) => setTimeout(r, 100)) // B is queued behind A
    commitA.open()
    await pageA
    await bWrote

    // A reader pages to the end between the two commits, keeping its cursor; then B commits.
    const before = (await get(a.token, path)).json()
    commitB.open()
    await pageB
    const after = (await get(a.token, `${path}?cursor=${before.cursor}`)).json()

    const seen = [...before.records, ...after.records].map((r: { externalId: string; data: { v: number } }) => `${r.externalId}:${r.data.v}`)
    // B stamped its rows once it held the cursor row, after A committed: so they sort after
    // everything the reader saw, though B's transaction began first.
    expect(seen).toEqual(['t2:1', 'a1:2', 't1:2', 'b1:2'])
  })
})
