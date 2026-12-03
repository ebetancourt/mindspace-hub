// The read API over synced records against the real database, as the app role. Records are
// written by the worker's own savePage. Needs DATABASE_URL, MIGRATION_DATABASE_URL and REDIS_URL.
import { createDb, schema, withTenant } from '@mindspace-hub/db'
import type { SyncRecord } from '@mindspace-hub/sdk'
import { inArray } from 'drizzle-orm'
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

    await save(a, a.google, 'gmail', [{ externalId: 'm1', data: {}, deleted: true }, { externalId: 'm4', data: { id: 'm4' } }])
    const later = (await get(a.token, `${path}?cursor=${second.cursor}`)).json()
    expect(ids(later)).toEqual(['-m1', 'm4'])
    expect(later.records[0].data).toEqual({ id: 'm1' }) // a tombstone keeps the last data
    const idle = (await get(a.token, `${path}?cursor=${later.cursor}`)).json()
    expect(idle).toEqual({ records: [], cursor: later.cursor, hasMore: false })

    const since = (await get(a.token, `${path}?updatedSince=${later.records[0].updatedAt}`)).json()
    expect(ids(since)).toContain('m4')
    expect(ids(since)).not.toContain('m2')
    expect((await get(a.token, `${path}?cursor=nope`)).statusCode).toBe(400)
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

  test('pagination is stable while a sync writes: a read waits for an open page, and nothing is skipped', async () => {
    const a = await account(['todoist:read'])
    await save(a, a.todoist, 'tasks', ['t1', 't2', 't3', 't4'].map((id) => ({ externalId: id, data: { v: 1 } })))
    const path = `/v1/connections/${a.todoist}/records/tasks?limit=2`
    const first = (await get(a.token, path)).json()
    expect(ids(first)).toEqual(['t1', 't2'])

    // A sync page opens its transaction and stays open while the next page is read.
    let commit!: () => void
    const open = new Promise<void>((r) => (commit = r))
    const writing = withTenant(db, a.workspaceId, async (tx) => {
      await savePage(tx, { connectionId: a.todoist, workspaceId: a.workspaceId, stream: 'tasks' }, [{ externalId: 't1', data: { v: 2 } }, { externalId: 't5', data: { v: 1 } }], null)
      await open
    })
    await new Promise((r) => setTimeout(r, 100)) // the page holds its lock
    const reading = get(a.token, `${path}&cursor=${first.cursor}`)
    expect(await Promise.race([reading.then(() => 'read'), new Promise((r) => setTimeout(() => r('waiting'), 300))])).toBe('waiting')
    commit()
    await writing

    const seen = [...first.records]
    let page = (await reading).json()
    for (;;) {
      seen.push(...page.records)
      if (!page.hasMore) break
      page = (await get(a.token, `${path}&cursor=${page.cursor}`)).json()
    }
    expect(seen.map((r: { externalId: string; data: { v: number } }) => `${r.externalId}:${r.data.v}`)).toEqual(['t1:1', 't2:1', 't3:1', 't4:1', 't1:2', 't5:1'])
  })
})
