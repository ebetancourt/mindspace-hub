// API tokens and the bearer middleware against the real database, as the app
// role, with Redis for the failed-lookup limit. Connections are seeded as the
// owner, without credentials. Needs DATABASE_URL, MIGRATION_DATABASE_URL
// and REDIS_URL (docker compose up -d && pnpm db:migrate).
import { connectors } from '@mindspace-hub/connectors'
import { createDb, schema } from '@mindspace-hub/db'
import { eq, inArray } from 'drizzle-orm'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { buildApp, type App } from '../app.ts'
import { sha256 } from './auth.ts'

const url = process.env.DATABASE_URL
const ownerUrl = process.env.MIGRATION_DATABASE_URL
const redisUrl = process.env.REDIS_URL
const run = `${Date.now()}`
// Rate-limit windows outlive a run, so each run uses its own IPs.
const ip = (n: number) => `10.${(Date.now() / 1000) & 255}.${n}.${Math.floor(Math.random() * 250)}`

/** Past auth and the connection lookup: these seeded connections have no credential, so the gateway answers 503 credential_unavailable. */
const PAST_AUTH = 503

const catalogueScopes = connectors.flatMap((c) => Object.keys(c.scopes)).length

describe.skipIf(!url || !ownerUrl || !redisUrl)('API tokens', { timeout: 60_000 }, () => {
  const db = createDb(url!)
  const owner = createDb(ownerUrl!) // bypasses RLS: fixtures only
  const redis = new Redis(redisUrl!)
  const csrf = 'test-csrf'
  const defaultIp = ip(0)
  let app: App
  const emails = ['a', 'b'].map((w) => `tokens-${w}-${run}@example.com`)
  const acct: Record<'a' | 'b', { session: string; workspace: string; gmail: string; gmail2: string }> = {} as never

  /** The web app: session cookie plus the CSRF header. */
  const web = (session: string, method: 'GET' | 'POST' | 'DELETE', path: string, body?: object) =>
    app.inject({ method, url: path, remoteAddress: defaultIp, ...(body && { payload: body }), headers: { 'x-csrf-token': csrf }, cookies: { msh_csrf: csrf, msh_session: session } })
  const create = (who: 'a' | 'b', body: object) => web(acct[who].session, 'POST', '/v1/tokens', body)
  const secretOf = async (who: 'a' | 'b', body: object) => {
    const res = await create(who, { name: 'test', ...body })
    expect(res.statusCode).toBe(201)
    return res.json().secret as string
  }
  /** An app or agent calling a gateway route. */
  const call = (token: string | undefined, path: string, remoteAddress = defaultIp) =>
    app.inject({ url: path, remoteAddress, headers: token === undefined ? {} : { authorization: `Bearer ${token}` } })
  const gmail = (connection: string) => `/v1/google/${connection}/gmail/messages`

  beforeAll(async () => {
    app = await buildApp({}, { db, redis, secrets: undefined as never, env: { PUBLIC_URL: 'http://localhost:5173', MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: undefined, MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: undefined } })
    for (const [i, who] of (['a', 'b'] as const).entries()) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/auth/sign-up',
        remoteAddress: defaultIp,
        payload: { email: emails[i], password: 'correct horse battery' },
        headers: { 'x-csrf-token': csrf },
        cookies: { msh_csrf: csrf },
      })
      expect(res.statusCode).toBe(201)
      const workspace = res.json().workspace.id as string
      const [c1, c2] = await owner
        .insert(schema.connections)
        .values([1, 2].map((n) => ({ workspaceId: workspace, connectorId: 'google', externalAccountId: `${who}-${n}`, displayName: `${who}${n}@example.com` })))
        .returning()
      acct[who] = { session: res.cookies.find((c) => c.name === 'msh_session')!.value, workspace, gmail: c1!.id, gmail2: c2!.id }
    }
  })

  afterAll(async () => {
    const mine = await owner.select().from(schema.users).where(inArray(schema.users.email, emails))
    const ws = await owner.select().from(schema.memberships).where(inArray(schema.memberships.userId, mine.map((u) => u.id)))
    if (ws.length) await owner.delete(schema.workspaces).where(inArray(schema.workspaces.id, ws.map((m) => m.workspaceId)))
    if (mine.length) await owner.delete(schema.users).where(inArray(schema.users.id, mine.map((u) => u.id)))
    await app.close()
    await db.$client.end()
    await owner.$client.end()
    redis.disconnect()
  })

  test('create shows the secret once and stores only its SHA-256; list shows the token', async () => {
    const res = await create('a', { name: 'CI bot', scopes: ['gmail:read', 'todoist:read'] })
    expect(res.statusCode).toBe(201)
    const { token, secret } = res.json()
    expect(secret).toMatch(new RegExp(`^msh_${acct.a.workspace.replaceAll('-', '')}_[\\w-]{43}$`))
    expect(token).toMatchObject({ name: 'CI bot', scopes: ['gmail:read', 'todoist:read'], connectionIds: null, lastUsedAt: null, expiresAt: null, revokedAt: null })
    const [row] = await owner.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, token.id))
    expect(row!.tokenHash).toBe(sha256(secret))
    expect(JSON.stringify(row)).not.toContain(secret.slice(-43))
    const list = await web(acct.a.session, 'GET', '/v1/tokens')
    expect(list.json().tokens).toEqual([token])
    expect(JSON.stringify(list.json())).not.toContain(secret)
  })

  test('a valid token reaches the action and records last_used_at', async () => {
    const secret = await secretOf('a', { scopes: ['gmail:read'] })
    const res = await call(secret, gmail(acct.a.gmail))
    expect(res.statusCode).toBe(PAST_AUTH)
    const [row] = await owner.select().from(schema.apiTokens).where(eq(schema.apiTokens.tokenHash, sha256(secret)))
    expect(row!.lastUsedAt).toBeInstanceOf(Date)
  })

  test('a missing, malformed or unknown token gets 401', async () => {
    const forged = `msh_${acct.a.workspace.replaceAll('-', '')}_${'x'.repeat(43)}`
    for (const token of [undefined, '', 'nope', forged]) {
      const res = await call(token, gmail(acct.a.gmail), ip(9))
      expect(res.statusCode).toBe(401)
      expect(res.json()).toEqual({ error: 'unauthenticated' })
      expect(res.headers['www-authenticate']).toBe('Bearer')
    }
    // Auth runs before validation: a bad connection id without a token is 401, not 400.
    expect((await call(undefined, '/v1/google/not-a-uuid/gmail/messages')).statusCode).toBe(401)
  })

  test('a revoked token gets 401', async () => {
    const res = await create('a', { name: 'revoke me', scopes: ['gmail:read'] })
    const { token, secret } = res.json()
    expect((await call(secret, gmail(acct.a.gmail))).statusCode).toBe(PAST_AUTH)
    expect((await web(acct.a.session, 'DELETE', `/v1/tokens/${token.id}`)).statusCode).toBe(204)
    expect((await call(secret, gmail(acct.a.gmail))).statusCode).toBe(401)
    const [row] = await owner.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, token.id))
    expect((await web(acct.a.session, 'DELETE', `/v1/tokens/${token.id}`)).statusCode).toBe(204) // again: a no-op
    const [again] = await owner.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, token.id))
    expect(again!.revokedAt).toEqual(row!.revokedAt)
  })

  test('an expired token gets 401', async () => {
    const res = await create('a', { name: 'short', scopes: ['gmail:read'], expiresAt: new Date(Date.now() + 60_000).toISOString() })
    const { token, secret } = res.json()
    expect((await call(secret, gmail(acct.a.gmail))).statusCode).toBe(PAST_AUTH)
    await owner.update(schema.apiTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.apiTokens.id, token.id))
    expect((await call(secret, gmail(acct.a.gmail))).statusCode).toBe(401)
    // An expiry in the past is refused at creation.
    expect((await create('a', { name: 'past', scopes: ['gmail:read'], expiresAt: '2020-01-01T00:00:00Z' })).statusCode).toBe(400)
  })

  test('a token without the action\'s scope gets 403', async () => {
    const secret = await secretOf('a', { scopes: ['calendar:read'] })
    const res = await call(secret, gmail(acct.a.gmail))
    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual({ error: 'insufficient_scope' })
    expect((await call(secret, `/v1/google/${acct.a.gmail}/calendar/events`)).statusCode).toBe(PAST_AUTH)
  })

  test('a connection outside the allowlist gets 404', async () => {
    const secret = await secretOf('a', { scopes: ['gmail:read'], connectionIds: [acct.a.gmail] })
    expect((await call(secret, gmail(acct.a.gmail))).statusCode).toBe(PAST_AUTH)
    const res = await call(secret, gmail(acct.a.gmail2))
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: 'not_found' })
  })

  test('a connection of another connector, or none at all, gets 404', async () => {
    const secret = await secretOf('a', { scopes: ['gmail:read', 'todoist:read'] })
    expect((await call(secret, `/v1/todoist/${acct.a.gmail}/tasks`)).statusCode).toBe(404)
    expect((await call(secret, gmail('00000000-0000-4000-8000-000000000001'))).statusCode).toBe(404)
  })

  describe('workspace isolation', () => {
    test("a token cannot reach another workspace's connection", async () => {
      const secret = await secretOf('a', { scopes: ['gmail:read'] })
      const res = await call(secret, gmail(acct.b.gmail))
      expect(res.statusCode).toBe(404)
    })

    test("rewriting the token's prefix to another workspace finds nothing", async () => {
      const secret = await secretOf('a', { scopes: ['gmail:read'] })
      const swapped = secret.replace(acct.a.workspace.replaceAll('-', ''), acct.b.workspace.replaceAll('-', ''))
      expect((await call(swapped, gmail(acct.b.gmail), ip(8))).statusCode).toBe(401)
    })

    test("a session cannot list, revoke or allowlist another workspace's tokens and connections", async () => {
      const b = await create('b', { name: 'b only', scopes: ['gmail:read'] })
      const bToken = b.json().token
      const listA = (await web(acct.a.session, 'GET', '/v1/tokens')).json().tokens as { id: string }[]
      expect(listA.map((t) => t.id)).not.toContain(bToken.id)
      expect((await web(acct.a.session, 'DELETE', `/v1/tokens/${bToken.id}`)).statusCode).toBe(404)
      expect((await call(b.json().secret, gmail(acct.b.gmail))).statusCode).toBe(PAST_AUTH) // still live
      const res = await create('a', { name: 'x', scopes: ['gmail:read'], connectionIds: [acct.b.gmail] })
      expect(res.statusCode).toBe(400)
      expect(res.json()).toEqual({ error: 'unknown_connection' })
    })
  })

  test('only a web session manages tokens, and only with catalogue scopes', async () => {
    const secret = await secretOf('a', { scopes: ['gmail:read'] })
    const bearerList = await app.inject({ url: '/v1/tokens', headers: { authorization: `Bearer ${secret}` }, cookies: { msh_session: acct.a.session } })
    expect(bearerList.statusCode).toBe(401)
    expect((await app.inject({ url: '/v1/tokens' })).statusCode).toBe(401)
    expect((await create('a', { name: 'x', scopes: ['admin:everything'] })).statusCode).toBe(400)
    expect((await create('a', { name: 'x', scopes: [] })).statusCode).toBe(400)
    expect((await create('a', { name: ' ', scopes: ['gmail:read'] })).statusCode).toBe(400)
    expect((await create('a', { name: 'x', scopes: Array(catalogueScopes + 1).fill('gmail:read') })).statusCode).toBe(400) // more than the catalogue has
  })

  test('failed lookups are rate-limited per IP: 10 a minute', async () => {
    const from = ip(7)
    const forged = `msh_${acct.a.workspace.replaceAll('-', '')}_${'y'.repeat(43)}`
    const codes: number[] = []
    for (let i = 0; i < 11; i++) codes.push((await call(forged, gmail(acct.a.gmail), from)).statusCode)
    expect(codes).toEqual([...Array(10).fill(401), 429])
    // Even a good token is refused from that IP until the window ends; other IPs are unaffected.
    const secret = await secretOf('a', { scopes: ['gmail:read'] })
    expect((await call(secret, gmail(acct.a.gmail), from)).statusCode).toBe(429)
    expect((await call(secret, gmail(acct.a.gmail), ip(6))).statusCode).toBe(PAST_AUTH)
  })
})
