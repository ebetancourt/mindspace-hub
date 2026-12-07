// The MCP proxy and MCP authorization end to end, against the verify skill's fake MCP server with OAuth:
// connect (discovery, dynamic client registration, PKCE, resource), list tools through /mcp/{connectionId},
// the Mcp-Session-Id round trip, scopes, refresh, and the SSRF guard on what discovery hands us.
// Needs DATABASE_URL, MIGRATION_DATABASE_URL and REDIS_URL.
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createDb, schema } from '@mindspace-hub/db'
import { and, eq } from 'drizzle-orm'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { startFakeUpstream } from '../../../../.claude/skills/verify-mindspace-hub/fake-upstream.ts'
import type { App } from '../app.ts'
import type { OAuthSecret } from '../services/ctx.ts'
import { createSecrets } from '../services/secrets.ts'
import { signedInAccount, testQueue } from '../testing.ts'
import { newToken, sha256 } from './auth.ts'

const url = process.env.DATABASE_URL
const ownerUrl = process.env.MIGRATION_DATABASE_URL
const redisUrl = process.env.REDIS_URL
const PUBLIC_URL = 'http://localhost:5173'

describe.skipIf(!url || !ownerUrl || !redisUrl)('MCP proxy', { timeout: 30_000 }, () => {
  const db = createDb(url!)
  const owner = createDb(ownerUrl!)
  const redis = new Redis(redisUrl!)
  const secrets = createSecrets({ SECRETS_KEY: randomBytes(32).toString('base64'), SECRETS_KEY_VERSION: 1, SECRETS_KEYS_PREVIOUS: new Map() })
  const syncQueue = testQueue(redis)
  let fake: Awaited<ReturnType<typeof startFakeUpstream>>
  let app: App
  let me: Awaited<ReturnType<typeof signedInAccount>>
  let connectionId: string
  const tokens = { mcp: '', noScope: '', otherConnection: '' }

  // A hostile MCP server: its metadata is whatever the test sets.
  let hostile: { prm: object; as: object } = { prm: {}, as: {} }
  let hangEnded = false
  const hostileServer = createServer((req, res) => {
    if (req.url === '/hang') return void res.on('close', () => (hangEnded = true)) // an upstream that never answers
    const origin = `http://${req.headers.host}`
    const body = req.url === '/.well-known/oauth-protected-resource/mcp' ? { resource: `${origin}/mcp`, authorization_servers: [`${origin}/as`], ...hostile.prm } : req.url === '/.well-known/oauth-authorization-server/as' ? { issuer: `${origin}/as`, ...hostile.as } : undefined
    if (!body) return res.writeHead(401, { 'www-authenticate': 'Bearer' }).end()
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  const hostileUrl = () => `http://127.0.0.1:${(hostileServer.address() as AddressInfo).port}`

  const web = { 'x-csrf-token': 'c' }
  const cookies = () => ({ msh_csrf: 'c', msh_session: me.session })
  const start = (instance: string) => app.inject({ method: 'POST', url: '/v1/connections', payload: { connectorId: 'remote-mcp', instance }, headers: web, cookies: cookies() })
  const stats = async () => (await fetch(`${fake.url}/mcp-as/stats`)).json() as Promise<{ registrations: number; clients: number; sessions: number }>

  /** Consent at the fake authorization server; returns our callback's path and query. */
  async function consent(authorize: URL) {
    const res = await fetch(`${fake.url}/mcp-as/consent`, { method: 'POST', body: new URLSearchParams([...authorize.searchParams, ['account', 'ada@example.com'], ['decision', 'allow']]), redirect: 'manual' })
    const back = new URL(res.headers.get('location')!)
    return back.pathname + back.search
  }
  async function connect() {
    const started = await start(`${fake.url}/mcp`)
    expect(started.statusCode).toBe(200)
    const done = await app.inject({ url: await consent(new URL(started.json().authorizeUrl)), cookies: cookies() })
    expect(done.statusCode).toBe(302)
    return done.headers.location
  }

  const rpc = (method: string, params: object = {}, id: number | null = 1) => ({ jsonrpc: '2.0', ...(id !== null && { id }), method, params })
  const mcp = (opts: { method?: 'GET' | 'POST' | 'DELETE'; body?: object; session?: string; token?: string | null; id?: string }) =>
    app.inject({
      method: opts.method ?? 'POST',
      url: `/mcp/${opts.id ?? connectionId}`,
      headers: {
        ...(opts.token !== null && { authorization: `Bearer ${opts.token ?? tokens.mcp}` }),
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        ...(opts.body && { 'content-type': 'application/json' }),
        ...(opts.session && { 'mcp-session-id': opts.session }),
        cookie: 'msh_session=never-forwarded',
      },
      ...(opts.body && { payload: JSON.stringify(opts.body) }),
    })
  const initialize = () => mcp({ body: rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }) })

  async function mintToken(scopes: string[], connectionIds?: string[]) {
    const token = `msh_${me.workspaceId.replaceAll('-', '')}_${newToken()}`
    await owner.insert(schema.apiTokens).values({ workspaceId: me.workspaceId, name: 'mcp test', tokenHash: sha256(token), scopes, connectionIds })
    return token
  }

  beforeAll(async () => {
    fake = await startFakeUpstream()
    await new Promise<void>((ok) => hostileServer.listen(0, '127.0.0.1', ok))
    process.env.MINDSPACE_SSRF_ALLOW = '127.0.0.0/8,::1/128' // the fakes are on loopback
    const { buildApp } = await import('../app.ts')
    app = await buildApp({}, { db, redis, secrets, syncQueue, env: { PUBLIC_URL, MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: undefined, MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: undefined } })
    me = await signedInAccount(owner, 'mcp')
  })

  beforeEach(() => redis.del(`ratelimit:connect:user:${me.userId}`))

  afterAll(async () => {
    await owner.delete(schema.workspaces).where(eq(schema.workspaces.id, me.workspaceId))
    await app.close()
    await syncQueue.drop()
    await fake.close()
    hostileServer.close()
    await db.$client.end()
    await owner.$client.end()
    redis.disconnect()
  })

  test('connect discovers the authorization server, registers a client and runs PKCE with the resource', async () => {
    const started = await start(`${fake.url}/mcp`)
    expect(started.statusCode).toBe(200)
    const authorize = new URL(started.json().authorizeUrl)
    const q = authorize.searchParams
    expect(authorize.origin + authorize.pathname).toBe(`${fake.url}/mcp-as/authorize`)
    expect(q.get('client_id')).toMatch(/^dcr-/)
    expect(q.get('redirect_uri')).toBe(`${PUBLIC_URL}/v1/oauth/callback`)
    expect(q.get('resource')).toBe(`${fake.url}/mcp`)
    expect(q.get('scope')).toBe('tools') // from the 401's WWW-Authenticate
    expect(q.get('code_challenge_method')).toBe('S256')
    expect((await stats()).registrations).toBe(1)

    const done = await app.inject({ url: await consent(authorize), cookies: cookies() })
    expect(done.headers.location).toBe('/?connected=remote-mcp')
    const [row] = await owner.select().from(schema.connections).where(eq(schema.connections.workspaceId, me.workspaceId))
    expect(row).toMatchObject({ connectorId: 'remote-mcp', displayName: 'Fake MCP', settings: { baseUrl: `${fake.url}/mcp` }, grantedScopes: ['tools'] })
    connectionId = row!.id
    const [cred] = await owner.select().from(schema.credentials).where(eq(schema.credentials.connectionId, connectionId))
    expect(secrets.decrypt(cred!)).toMatchObject({ accessToken: expect.stringMatching(/^mat-/), refreshToken: 'mrt-ada@example.com', mcp: { tokenUrl: `${fake.url}/mcp-as/token`, clientId: q.get('client_id'), resource: `${fake.url}/mcp` } })
    const clients = await owner.select().from(schema.oauthClients).where(eq(schema.oauthClients.workspaceId, me.workspaceId))
    expect(clients).toMatchObject([{ issuer: `${fake.url}/mcp-as`, clientId: q.get('client_id'), ciphertext: null }])
    expect((await stats()).sessions).toBe(0) // identify() ended the session it opened

    tokens.mcp = await mintToken(['remote-mcp:mcp'])
    tokens.noScope = await mintToken(['karakeep:read'])
    tokens.otherConnection = await mintToken(['remote-mcp:mcp'], [randomBytes(16).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')])
  })

  test('connecting again reuses the registered client and updates the same connection', async () => {
    expect(await connect()).toBe('/?connected=remote-mcp')
    expect((await stats()).registrations).toBe(1)
    expect(await owner.select().from(schema.connections).where(eq(schema.connections.workspaceId, me.workspaceId))).toHaveLength(1)
  })

  test('lists tools through the proxy, with the session header round trip', async () => {
    const init = await initialize()
    expect(init.statusCode).toBe(200)
    expect(init.json().result.serverInfo.name).toBe('fake-mcp')
    const session = init.headers['mcp-session-id'] as string
    expect(session).toMatch(/^[0-9a-f]{16}$/)
    expect(init.headers['content-security-policy']).toBe('sandbox')
    expect(init.headers['x-content-type-options']).toBe('nosniff')
    expect(init.headers['cache-control']).toBe('no-store')

    expect((await mcp({ body: rpc('notifications/initialized', {}, null), session })).statusCode).toBe(202)
    const list = await mcp({ body: rpc('tools/list', {}, 2), session })
    expect(list.statusCode).toBe(200)
    expect(list.json().result.tools.map((t: { name: string }) => t.name)).toEqual(['whoami', 'echo', 'slow'])

    // A tool call answers as server-sent events, streamed through. The upstream saw the connection's account,
    // so it got the swapped credential, not the client's Mindspace token.
    const call = await mcp({ body: rpc('tools/call', { name: 'whoami', arguments: {} }, 3), session })
    expect(call.headers['content-type']).toBe('text/event-stream')
    expect(call.body).toContain('"text":"ada@example.com"')

    // The upstream's own answers pass through: no session is 400, and an ended session is 404.
    expect((await mcp({ body: rpc('tools/list', {}, 4) })).statusCode).toBe(400)
    expect((await mcp({ method: 'GET', session })).statusCode).toBe(405)
    expect((await mcp({ method: 'DELETE', session })).statusCode).toBe(200)
    expect((await mcp({ body: rpc('tools/list', {}, 5), session })).statusCode).toBe(404)

    const audit = await owner.select().from(schema.auditLog).where(eq(schema.auditLog.connectionId, connectionId))
    expect(audit.map((a) => a.action)).toContain('remote-mcp.mcp')
  })

  let listening: string | undefined
  const listen = async () => (listening ??= await app.listen({ port: 0, host: '127.0.0.1' }))

  test('server-sent events stream through as they come, not when the upstream finishes', async () => {
    const at = await listen()
    const session = (await initialize()).headers['mcp-session-id'] as string
    const started = Date.now()
    const res = await fetch(`${at}/mcp/${connectionId}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens.mcp}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': session },
      body: JSON.stringify(rpc('tools/call', { name: 'slow', arguments: {} }, 9)),
    })
    const reader = res.body!.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    expect(first).toContain('notifications/progress')
    expect(Date.now() - started).toBeLessThan(800) // the result comes a second after the progress event
    let rest = ''
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += new TextDecoder().decode(r.value)
    expect(rest).toContain('"id":9')
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000)
  })

  test('a token without the scope gets 403; no token 401; another connection or an unknown one 404; none is audited', async () => {
    const audited = () => owner.select().from(schema.auditLog).where(eq(schema.auditLog.connectionId, connectionId)).then((r) => r.length)
    const before = await audited()
    expect((await mcp({ body: rpc('tools/list'), token: tokens.noScope })).json()).toEqual({ error: 'insufficient_scope' })
    expect((await mcp({ body: rpc('tools/list'), token: tokens.noScope })).statusCode).toBe(403)
    expect((await mcp({ body: rpc('tools/list'), token: null })).statusCode).toBe(401)
    expect((await mcp({ body: rpc('tools/list'), token: tokens.otherConnection })).statusCode).toBe(404)
    expect((await mcp({ body: rpc('tools/list'), id: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404)
    expect((await mcp({ body: rpc('tools/list'), id: 'nope' })).statusCode).toBe(400)
    expect(await audited()).toBe(before)
  })

  test('an expired token is refreshed at the discovered token endpoint, keeping its client', async () => {
    const where = eq(schema.credentials.connectionId, connectionId)
    const before = secrets.decrypt((await owner.select().from(schema.credentials).where(where))[0]!) as OAuthSecret
    await owner.update(schema.credentials).set({ expiresAt: new Date(Date.now() - 1000) }).where(where)
    expect((await initialize()).statusCode).toBe(200)
    const [row] = await owner.select().from(schema.credentials).where(where)
    const after = secrets.decrypt(row!) as OAuthSecret
    expect(after.accessToken).not.toBe(before.accessToken)
    expect(after.mcp).toEqual(before.mcp)
    expect(row!.expiresAt!.getTime()).toBeGreaterThan(Date.now())
  })

  test('a client the server forgot (invalid_client) is registered again on the next connect', async () => {
    const started = await start(`${fake.url}/mcp`)
    const back = await consent(new URL(started.json().authorizeUrl))
    await fetch(`${fake.url}/mcp-as/forget`)
    expect((await app.inject({ url: back, cookies: cookies() })).headers.location).toBe('/?connect_error=exchange')
    expect(await owner.select().from(schema.oauthClients).where(eq(schema.oauthClients.workspaceId, me.workspaceId))).toEqual([])
    expect(await connect()).toBe('/?connected=remote-mcp')
    expect((await stats()).registrations).toBe(2)
  })

  test('a refresh the server refuses as invalid_client asks for a reconnect and forgets the client', async () => {
    await fetch(`${fake.url}/mcp-as/forget`)
    await owner.update(schema.credentials).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.credentials.connectionId, connectionId))
    const res = await initialize()
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('needs_reconnect')
    const [conn] = await owner.select().from(schema.connections).where(eq(schema.connections.id, connectionId))
    expect(conn).toMatchObject({ status: 'needs_reconnect', lastError: expect.stringMatching(/invalid_client/) })
    expect(await owner.select().from(schema.oauthClients).where(eq(schema.oauthClients.workspaceId, me.workspaceId))).toEqual([])
    expect(await connect()).toBe('/?connected=remote-mcp') // registers again, and the connection is active again
    expect((await initialize()).statusCode).toBe(200)
  })

  test('a call whose client hangs up before the upstream answers is still audited, and the upstream call ends', async () => {
    const where = eq(schema.connections.id, connectionId)
    const [{ settings }] = (await owner.select({ settings: schema.connections.settings }).from(schema.connections).where(where)) as [{ settings: object }]
    await owner.update(schema.connections).set({ settings: { ...settings, baseUrl: `${hostileUrl()}/hang` } }).where(where)
    const hungUp = () => owner.select().from(schema.auditLog).where(and(eq(schema.auditLog.connectionId, connectionId), eq(schema.auditLog.status, 499)))
    try {
      const gone = new AbortController()
      const call = fetch(`${await listen()}/mcp/${connectionId}`, { method: 'POST', headers: { authorization: `Bearer ${tokens.mcp}`, 'content-type': 'application/json' }, body: JSON.stringify(rpc('tools/list')), signal: gone.signal })
      setTimeout(() => gone.abort(), 300)
      await expect(call).rejects.toThrow()
      await expect.poll(hungUp, { timeout: 5000 }).toHaveLength(1)
      await expect.poll(() => hangEnded).toBe(true)
    } finally {
      await owner.update(schema.connections).set({ settings }).where(where)
    }
  })

  test('a private address, an address with a query, or a server that is not MCP with OAuth, is refused', async () => {
    const refused = await start('https://10.0.0.1/mcp')
    expect(refused.statusCode).toBe(400)
    expect(refused.json().fields.instance).toMatch(/can't reach that address/)
    // A query can narrow the server's access (a project, read-only): refused rather than silently dropped.
    const query = await start(`${fake.url}/mcp?read_only=true`)
    expect(query.statusCode).toBe(400)
    expect(query.json().fields.instance).toMatch(/\?… part/)
    const notMcp = await start(`${fake.url}/karakeep`)
    expect(notMcp.statusCode).toBe(400)
    expect(notMcp.json().fields.instance).toMatch(/couldn't sign in to an MCP server/)
  })

  test('discovery refuses metadata that points elsewhere: a script URL, a private address, another issuer, no PKCE', async () => {
    const good = { authorization_endpoint: 'https://as.example/authorize', token_endpoint: 'https://as.example/token', registration_endpoint: `${hostileUrl()}/register`, code_challenge_methods_supported: ['S256'] }
    const cases: (typeof hostile)[] = [
      { prm: {}, as: { ...good, authorization_endpoint: 'javascript:alert(1)' } }, // would run in our origin from location.assign
      { prm: {}, as: { ...good, registration_endpoint: 'http://169.254.169.254/register' } }, // cloud metadata
      { prm: { authorization_servers: ['http://10.0.0.1/as'] }, as: good },
      { prm: { resource: 'https://elsewhere.example/mcp' }, as: good },
      { prm: {}, as: { ...good, issuer: 'https://evil.example' } },
      { prm: {}, as: { ...good, code_challenge_methods_supported: ['plain'] } },
    ]
    for (const c of cases) {
      hostile = c
      const res = await start(`${hostileUrl()}/mcp`)
      expect(res.statusCode, JSON.stringify(c)).toBe(400)
      expect(res.json().fields.instance).toMatch(/couldn't sign in to an MCP server/)
    }
    expect(await owner.select().from(schema.oauthClients).where(eq(schema.oauthClients.issuer, `${hostileUrl()}/as`))).toEqual([])
  })
})
