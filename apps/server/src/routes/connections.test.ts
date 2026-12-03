// The Connections API against the real database, as the app role. Fixtures go in
// as the owner role. Needs DATABASE_URL, MIGRATION_DATABASE_URL and REDIS_URL.
import { createHash, randomBytes } from 'node:crypto'
import { createDb, schema } from '@mindspace-hub/db'
import { eq, inArray } from 'drizzle-orm'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { buildApp, type App } from '../app.ts'

const url = process.env.DATABASE_URL
const ownerUrl = process.env.MIGRATION_DATABASE_URL
const redisUrl = process.env.REDIS_URL

describe.skipIf(!url || !ownerUrl || !redisUrl)('connections API', () => {
  const db = createDb(url!)
  const owner = createDb(ownerUrl!) // bypasses RLS: fixtures only
  const redis = new Redis(redisUrl!)
  let app: App
  const csrf = 'csrf-token'
  const ws: Record<'a' | 'b', { id: string; session: string; conn: string }> = {} as never

  /** A signed-in user with their own workspace and one Google connection. */
  async function account(name: string) {
    const [user] = await owner.insert(schema.users).values({ email: `${name}-${randomBytes(6).toString('hex')}@example.com` }).returning()
    const [w] = await owner.insert(schema.workspaces).values({ name }).returning()
    await owner.insert(schema.memberships).values({ workspaceId: w!.id, userId: user!.id })
    const session = randomBytes(32).toString('base64url')
    const idHash = createHash('sha256').update(session).digest('base64url')
    await owner.insert(schema.sessions).values({ idHash, userId: user!.id, activeWorkspaceId: w!.id, expiresAt: new Date(Date.now() + 3600_000) })
    const [c] = await owner
      .insert(schema.connections)
      .values({ workspaceId: w!.id, connectorId: 'google', externalAccountId: `${name}-1`, displayName: `${name}@example.com` })
      .returning()
    return { id: w!.id, session, conn: c!.id }
  }

  const call = (method: 'GET' | 'PATCH' | 'DELETE', path: string, session?: string, payload?: object, headers: Record<string, string> = {}) =>
    app.inject({
      method,
      url: path,
      headers: { 'x-csrf-token': csrf, ...headers },
      cookies: { msh_csrf: csrf, ...(session && { msh_session: session }) },
      ...(payload && { payload }),
    })

  beforeAll(async () => {
    app = await buildApp({}, { db, redis, env: { PUBLIC_URL: 'http://localhost:5173', MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: undefined, MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: undefined } })
    ws.a = await account('a')
    ws.b = await account('b')
  })

  afterAll(async () => {
    await owner.delete(schema.workspaces).where(inArray(schema.workspaces.id, [ws.a.id, ws.b.id]))
    await app.close()
    await db.$client.end()
    await owner.$client.end()
    redis.disconnect()
  })

  test('signed out gets 401', async () => {
    expect((await call('GET', '/v1/connections')).statusCode).toBe(401)
    expect((await call('PATCH', `/v1/connections/${ws.a.conn}`, undefined, { label: 'x' })).statusCode).toBe(401)
    expect((await call('DELETE', `/v1/connections/${ws.a.conn}`, undefined, undefined, { confirm: 'true' })).statusCode).toBe(401)
  })

  test('a valid API token is refused: these routes take the web session only, like token management', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/tokens',
      headers: { 'x-csrf-token': csrf },
      cookies: { msh_csrf: csrf, msh_session: ws.a.session },
      payload: { name: 'agent', scopes: ['gmail:read'] },
    })
    expect(created.statusCode).toBe(201)
    const bearer = { authorization: `Bearer ${created.json().secret}` }
    expect((await call('GET', '/v1/connections', ws.a.session, undefined, bearer)).statusCode).toBe(401)
    expect((await call('PATCH', `/v1/connections/${ws.a.conn}`, ws.a.session, { label: 'x' }, bearer)).statusCode).toBe(401)
    expect((await call('DELETE', `/v1/connections/${ws.a.conn}`, ws.a.session, undefined, { ...bearer, confirm: 'true' })).statusCode).toBe(401)
  })

  test('a workspace lists only its own connections, with no secrets', async () => {
    const res = await call('GET', '/v1/connections', ws.a.session)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      connections: [
        {
          id: ws.a.conn,
          connectorId: 'google',
          displayName: 'a@example.com',
          label: null,
          status: 'active',
          lastSyncAt: null,
          lastError: null,
          createdAt: expect.any(String),
        },
      ],
    })
  })

  test("workspace B cannot patch or delete A's connection: 404, and the row is untouched", async () => {
    const patch = await call('PATCH', `/v1/connections/${ws.a.conn}`, ws.b.session, { label: 'stolen' })
    expect(patch.statusCode).toBe(404)
    expect(patch.json()).toEqual({ error: 'not_found' })
    const del = await call('DELETE', `/v1/connections/${ws.a.conn}`, ws.b.session, undefined, { confirm: 'true' })
    expect(del.statusCode).toBe(404)
    const [row] = await owner.select().from(schema.connections).where(eq(schema.connections.id, ws.a.conn))
    expect(row).toMatchObject({ label: null })
  })

  test('rename sets, trims and clears the label', async () => {
    const set = await call('PATCH', `/v1/connections/${ws.a.conn}`, ws.a.session, { label: '  Work ' })
    expect(set.statusCode).toBe(200)
    expect(set.json()).toMatchObject({ id: ws.a.conn, label: 'Work' })
    expect((await call('PATCH', `/v1/connections/${ws.a.conn}`, ws.a.session, { label: '' })).json().label).toBeNull()
    expect((await call('PATCH', `/v1/connections/${ws.a.conn}`, ws.a.session, { label: null })).json().label).toBeNull()
    expect((await call('PATCH', `/v1/connections/${ws.a.conn}`, ws.a.session, { label: 'x'.repeat(101) })).statusCode).toBe(400)
    expect((await call('PATCH', `/v1/connections/not-a-uuid`, ws.a.session, { label: 'x' })).statusCode).toBe(400)
  })

  test('a write without the CSRF token is refused', async () => {
    const res = await call('PATCH', `/v1/connections/${ws.a.conn}`, ws.a.session, { label: 'x' }, { 'x-csrf-token': 'wrong' })
    expect(res.statusCode).toBe(403)
  })

  test('delete needs Confirm: true, then cascades the credential and sync rows', async () => {
    const id = ws.b.conn
    const workspaceId = ws.b.id
    await owner.insert(schema.credentials).values({ connectionId: id, workspaceId, ciphertext: 'x', keyVersion: 1 })
    await owner.insert(schema.syncState).values({ connectionId: id, workspaceId, stream: 'messages' })
    await owner.insert(schema.syncRuns).values({ connectionId: id, workspaceId, stream: 'messages', status: 'ok' })
    await owner.insert(schema.records).values({ connectionId: id, workspaceId, stream: 'messages', externalId: 'm1', data: {} })

    const unconfirmed = await call('DELETE', `/v1/connections/${id}`, ws.b.session)
    expect(unconfirmed.statusCode).toBe(400)
    expect(unconfirmed.json()).toEqual({ error: 'confirmation_required' })

    const res = await call('DELETE', `/v1/connections/${id}`, ws.b.session, undefined, { confirm: 'true' })
    expect(res.statusCode).toBe(204)
    for (const t of [schema.credentials, schema.syncState, schema.syncRuns, schema.records]) {
      expect(await owner.select().from(t).where(eq(t.connectionId, id))).toEqual([])
    }
    expect(await owner.select().from(schema.connections).where(eq(schema.connections.id, id))).toEqual([])
    expect((await call('DELETE', `/v1/connections/${id}`, ws.b.session, undefined, { confirm: 'true' })).statusCode).toBe(404)
    expect((await call('GET', '/v1/connections', ws.b.session)).json()).toEqual({ connections: [] })
  })
})
