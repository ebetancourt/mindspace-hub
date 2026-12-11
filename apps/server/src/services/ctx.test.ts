import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { inspect } from 'node:util'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { createDb, schema, withTenant } from '@mindspace-hub/db'
import { apiKey, type Connector, type Ctx, defineConnector, oauth2, z } from '@mindspace-hub/sdk'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, test } from 'vitest'
import { buildCtx, buildCtxFromToken, NeedsReconnect } from './ctx.ts'
import { createSecrets } from './secrets.ts'

// A fake upstream: /token is the OAuth token endpoint, /api/* echoes the headers it got.
let exchanges = 0
let tokenReply: { status: number; body: object } = { status: 200, body: {} }
let base = ''
let lastTokenRequest = new URLSearchParams()
let redirectFollowed = false
const upstream: Server = createServer((req, res) => {
  if (req.url === '/token') {
    exchanges++
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () =>
      // Slow enough that every concurrent caller is queued on the row lock before the first one finishes.
      setTimeout(() => {
        lastTokenRequest = new URLSearchParams(body)
        res.writeHead(tokenReply.status, { 'content-type': 'application/json' }).end(JSON.stringify(tokenReply.body))
      }, 200),
    )
    return
  }
  if (req.url === '/api/redirect') return void res.writeHead(302, { location: `${base}/api/elsewhere` }).end()
  if (req.url === '/api/elsewhere') redirectFollowed = true
  if (req.url?.startsWith('/api/fail')) return void res.writeHead(500).end()
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url: req.url, headers: req.headers }))
})

const oauthConnector = (): Connector =>
  defineConnector({
    id: 'fake-oauth',
    name: 'Fake OAuth',
    auth: oauth2({ authorizeUrl: `${base}/authorize`, tokenUrl: `${base}/token`, scopes: ['x'] }),
    baseUrl: `${base}/api/v1`,
    identify: async (ctx) => ({ externalId: (await ctx.json<{ url: string }>('/me')).url, name: 'me' }),
    scopes: { 'fake-oauth:read': 'Read' },
  })

const keyConnector = (): Connector =>
  defineConnector({
    id: 'fake-key',
    name: 'Fake key',
    auth: apiKey({ fields: z.object({ key: z.string() }), header: 'X-Api-Key', format: 'Token {key}' }),
    baseUrl: `${base}/api/`,
    identify: async () => ({ externalId: '1', name: 'one' }),
    scopes: { 'fake-key:read': 'Read' },
  })

beforeAll(async () => {
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  process.env.MINDSPACE_SSRF_ALLOW = '127.0.0.0/8' // the fake upstream is on loopback (ssrf.test.ts covers the guard)
  process.env.MINDSPACE_FAKE_OAUTH_CLIENT_ID = 'client-1'
  process.env.MINDSPACE_FAKE_OAUTH_CLIENT_SECRET = 'client-secret-1'
})
afterAll(() => new Promise<void>((r) => upstream.close(() => r())))

describe('signed ctx (no database)', () => {
  test('connector code gets no secret fields', async () => {
    expectTypeOf<keyof Ctx>().toEqualTypeOf<'connectionId' | 'workspaceId' | 'fetch' | 'json' | 'browser' | 'ifMatch'>() // ifMatch: the caller's If-Match, not a secret
    const ctx = buildCtxFromToken(oauthConnector(), { accessToken: 'at-secret', refreshToken: 'rt-secret' })
    expect(Object.keys(ctx).sort()).toEqual(['browser', 'connectionId', 'fetch', 'json', 'workspaceId'])
    const visible = JSON.stringify(ctx) + Object.values(ctx).map(String).join()
    expect(visible).not.toMatch(/at-secret|rt-secret/)
  })

  test('OAuth signs with a bearer token; relative URLs keep the baseUrl path', async () => {
    const ctx = buildCtxFromToken(oauthConnector(), { accessToken: 'at-1' })
    const got = await ctx.json<{ url: string; headers: Record<string, string> }>('/me', { headers: { authorization: 'spoofed' } })
    expect(got.url).toBe('/api/v1/me')
    expect(got.headers.authorization).toBe('Bearer at-1')
  })

  test('API keys fill the declared header template', async () => {
    const ctx = buildCtxFromToken(keyConnector(), { key: 'k-1' })
    const got = await ctx.json<{ url: string; headers: Record<string, string> }>('things')
    expect(got.url).toBe('/api/things')
    expect(got.headers['x-api-key']).toBe('Token k-1')
  })

  test('credentials never go to plain http off loopback; browser needs a session', async () => {
    const ctx = buildCtxFromToken(oauthConnector(), { accessToken: 'at-1' })
    await expect(ctx.fetch('http://example.com/x')).rejects.toThrow('refusing to send credentials')
    await expect(ctx.browser(async () => 1)).rejects.toThrow('needs session auth')
  })

  test('signed requests never follow a redirect', async () => {
    const ctx = buildCtxFromToken(keyConnector(), { key: 'k-1' })
    await expect(ctx.fetch('/redirect')).rejects.toThrow()
    expect(redirectFollowed).toBe(false)
  })

  test('an invalid key is not echoed in the error', async () => {
    const ctx = buildCtxFromToken(keyConnector(), { key: 'abc\ndef-secret' })
    await expect(ctx.fetch('/x')).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining('def-secret') }))
    await expect(ctx.fetch('/x')).rejects.toThrow('not a valid header value')
  })
})

describe('API key shapes (no database)', () => {
  const shaped = (auth: Partial<Parameters<typeof apiKey>[0]>): Connector => ({
    ...keyConnector(),
    auth: apiKey({ fields: z.object({ email: z.string(), token: z.string() }), ...auth }),
  })
  const secret = { email: 'ada@example.com', token: 'tok+en/secret' }
  type Echo = { url: string; headers: Record<string, string> }

  test('a header map sets each header', async () => {
    const ctx = buildCtxFromToken(shaped({ headers: { 'X-Api-Key': '{token}', 'X-Api-User': '{email}' } }), secret)
    const got = await ctx.json<Echo>('/x', { headers: { 'x-api-key': 'spoofed' } })
    expect([got.headers['x-api-key'], got.headers['x-api-user']]).toEqual(['tok+en/secret', 'ada@example.com'])
  })

  test('HTTP Basic sends base64(user:pass), and refuses a user name with a colon', async () => {
    const ctx = buildCtxFromToken(shaped({ basic: { user: '{email}/token', pass: '{token}' } }), secret)
    const got = await ctx.json<Echo>('/x')
    expect(got.headers.authorization).toBe(`Basic ${Buffer.from('ada@example.com/token:tok+en/secret').toString('base64')}`)
    const colon = buildCtxFromToken(shaped({ basic: { user: '{email}', pass: '{token}' } }), { ...secret, email: 'a:b-secret' })
    await expect(colon.fetch('/x')).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining('b-secret') }))
  })

  test('query parameters are added, replace a same-named one, and leave the rest byte for byte', async () => {
    const ctx = buildCtxFromToken(shaped({ query: { key: '{email}', token: '{token}' } }), secret)
    const got = await ctx.json<Echo>('/x?a=1%20b&key=spoofed&c=~(x)&Token=kept')
    expect(got.url).toBe('/api/x?a=1%20b&c=~(x)&Token=kept&key=ada%40example.com&token=tok%2Ben%2Fsecret')
    expect((await ctx.json<Echo>('/x')).url).toBe('/api/x?key=ada%40example.com&token=tok%2Ben%2Fsecret')
  })

  test("a query key's Response copy keeps its body across a garbage collection", async () => {
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc') as () => void
    const ctx = buildCtxFromToken(shaped({ query: { token: '{token}' } }), secret)
    const res = await ctx.fetch('/x')
    for (let i = 0; i < 3; i++) {
      gc()
      await new Promise((r) => setTimeout(r, 10))
    }
    expect((await res.json()) as Echo).toHaveProperty('url')
  })

  test('the hub never hands a query-string key to connector code, errors or logs', async () => {
    const ctx = buildCtxFromToken(shaped({ query: { token: '{token}' } }), secret)
    const res = await ctx.fetch('/x?page=2')
    expect(res.status).toBe(200)
    expect(res.url).not.toContain('secret')
    expect(JSON.stringify(await res.json())).toContain('tok%2Ben%2Fsecret') // the upstream got it
    const closed = createServer()
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r))
    const port = (closed.address() as AddressInfo).port
    await new Promise((r) => closed.close(r))
    for (const failure of [() => ctx.json('/fail'), () => ctx.fetch(`${base}/api/x`.replace('//', '//u:p@')), () => ctx.fetch(`http://127.0.0.1:${port}/closed`), () => ctx.fetch('/redirect')]) {
      const seen = inspect(await failure().then(() => 'resolved', (e: unknown) => e), { depth: 10 }) // what a logger would print, cause and all
      expect(seen).not.toBe('resolved')
      expect(seen).not.toMatch(/secret|tok%2Ben/)
    }
  })
})

const ownerUrl = process.env.MIGRATION_DATABASE_URL
const appUrl = process.env.DATABASE_URL

describe.skipIf(!ownerUrl || !appUrl)('buildCtx and refresh (database)', () => {
  const owner = createDb(ownerUrl!) // fixtures only
  const db = createDb(appUrl!) // the app role, under RLS
  const secrets = createSecrets({ SECRETS_KEY: randomBytes(32).toString('base64'), SECRETS_KEY_VERSION: 1, SECRETS_KEYS_PREVIOUS: new Map() })
  let workspaceId = ''
  let otherWorkspaceId = ''
  let connectionId = ''

  const setCredential = async (secret: object, expiresAt: Date | null) => {
    await owner.delete(schema.credentials).where(eq(schema.credentials.connectionId, connectionId))
    await owner.insert(schema.credentials).values({ connectionId, workspaceId, ...secrets.encrypt(secret), expiresAt })
    await owner.update(schema.connections).set({ status: 'active', lastError: null }).where(eq(schema.connections.id, connectionId))
  }
  const connection = () => ({ id: connectionId, workspaceId })
  const expired = () => new Date(Date.now() - 1000)

  beforeAll(async () => {
    const [w, other] = await owner.insert(schema.workspaces).values([{ name: 'ctx' }, { name: 'ctx-other' }]).returning()
    workspaceId = w!.id
    otherWorkspaceId = other!.id
    const [c] = await owner
      .insert(schema.connections)
      .values({ workspaceId, connectorId: 'fake-oauth', externalAccountId: 'acct', displayName: 'acct' })
      .returning()
    connectionId = c!.id
  })
  beforeEach(() => {
    exchanges = 0
  })
  afterAll(async () => {
    await owner.delete(schema.workspaces).where(eq(schema.workspaces.id, workspaceId))
    await owner.delete(schema.workspaces).where(eq(schema.workspaces.id, otherWorkspaceId))
    await owner.$client.end()
    await db.$client.end()
  })

  test('a fresh credential is used without an exchange', async () => {
    await setCredential({ accessToken: 'at-fresh', refreshToken: 'rt' }, new Date(Date.now() + 3600_000))
    const ctx = await buildCtx({ db, secrets }, oauthConnector(), connection())
    expect((await ctx.json<{ headers: Record<string, string> }>('/me')).headers.authorization).toBe('Bearer at-fresh')
    expect(exchanges).toBe(0)
  })

  test('N concurrent refreshes make exactly one token exchange', async () => {
    await setCredential({ accessToken: 'at-old', refreshToken: 'rt-old' }, expired())
    tokenReply = { status: 200, body: { access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600, token_type: 'Bearer' } }

    const ctxs = await Promise.all(Array.from({ length: 8 }, () => buildCtx({ db, secrets }, oauthConnector(), connection())))

    expect(exchanges).toBe(1)
    expect(Object.fromEntries(lastTokenRequest)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'rt-old',
      client_id: 'client-1',
      client_secret: 'client-secret-1',
    })
    for (const ctx of ctxs) expect((await ctx.json<{ headers: Record<string, string> }>('/me')).headers.authorization).toBe('Bearer at-new')
    const row = await withTenant(db, workspaceId, (tx) => tx.select().from(schema.credentials).where(eq(schema.credentials.connectionId, connectionId)))
    expect(secrets.decrypt(row[0]!)).toEqual({ accessToken: 'at-new', refreshToken: 'rt-new' })
    expect(row[0]!.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 3000_000)
  })

  test('invalid_grant moves the connection to needs_reconnect, and queued callers do not retry it', async () => {
    await setCredential({ accessToken: 'at-old', refreshToken: 'rt-revoked' }, expired())
    tokenReply = { status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }

    const results = await Promise.allSettled(Array.from({ length: 4 }, () => buildCtx({ db, secrets }, oauthConnector(), connection())))
    expect(results.map((r) => r.status === 'rejected' && r.reason instanceof NeedsReconnect)).toEqual([true, true, true, true])
    expect(exchanges).toBe(1)

    const [conn] = await owner.select().from(schema.connections).where(eq(schema.connections.id, connectionId))
    expect(conn!.status).toBe('needs_reconnect')
    expect(conn!.lastError).toMatch(/invalid_grant/)
    const [cred] = await owner.select().from(schema.credentials).where(eq(schema.credentials.connectionId, connectionId))
    expect(secrets.decrypt(cred!)).toEqual({ accessToken: 'at-old', refreshToken: 'rt-revoked' }) // untouched
  })

  test('a server error leaves the connection and credential as they were', async () => {
    await setCredential({ accessToken: 'at-old', refreshToken: 'rt-old' }, expired())
    tokenReply = { status: 503, body: { error: 'temporarily_unavailable' } }
    await expect(buildCtx({ db, secrets }, oauthConnector(), connection())).rejects.toThrow('503')
    const [conn] = await owner.select().from(schema.connections).where(eq(schema.connections.id, connectionId))
    expect(conn!.status).toBe('active')
    const [cred] = await owner.select().from(schema.credentials).where(eq(schema.credentials.connectionId, connectionId))
    expect(secrets.decrypt(cred!)).toEqual({ accessToken: 'at-old', refreshToken: 'rt-old' })
    expect(cred!.expiresAt!.getTime()).toBeLessThan(Date.now())
  })

  test('an expired token with no refresh token needs a reconnect, without an exchange', async () => {
    await setCredential({ accessToken: 'at-old' }, expired())
    await expect(buildCtx({ db, secrets }, oauthConnector(), connection())).rejects.toBeInstanceOf(NeedsReconnect)
    expect(exchanges).toBe(0)
    const [conn] = await owner.select().from(schema.connections).where(eq(schema.connections.id, connectionId))
    expect(conn!.status).toBe('needs_reconnect')
  })

  test('a provider that does not rotate keeps the old refresh token', async () => {
    await setCredential({ accessToken: 'at-old', refreshToken: 'rt-keep' }, expired())
    tokenReply = { status: 200, body: { access_token: 'at-2', expires_in: 3600 } }
    await buildCtx({ db, secrets }, oauthConnector(), connection())
    const [cred] = await owner.select().from(schema.credentials).where(eq(schema.credentials.connectionId, connectionId))
    expect(secrets.decrypt(cred!)).toEqual({ accessToken: 'at-2', refreshToken: 'rt-keep' })
  })

  test("another workspace can't load the credential", async () => {
    await setCredential({ accessToken: 'at-fresh' }, null)
    await expect(buildCtx({ db, secrets }, oauthConnector(), { id: connectionId, workspaceId: otherWorkspaceId })).rejects.toThrow('no credential')
  })
})
