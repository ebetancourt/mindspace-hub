import { randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { buildApp, REQUESTS_PER_MINUTE, type App } from './app.ts'
import { loadEnv } from './env.ts'
import { ipKey } from './routes/auth.ts'

const redisUrl = process.env.REDIS_URL
const env = { PUBLIC_URL: 'http://localhost:5173', MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: undefined, MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: undefined }

describe('ipKey', () => {
  it('groups IPv6 clients by /64 and keeps IPv4 (and IPv4-mapped) addresses whole', () => {
    expect(ipKey('203.0.113.9')).toBe('203.0.113.9')
    expect(ipKey('::ffff:203.0.113.9')).toBe('203.0.113.9')
    expect(ipKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64')
    expect(ipKey('2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64')
    expect(ipKey('2001:db8::1')).toBe('2001:db8:0:0::/64')
    expect(ipKey('::1')).toBe('0:0:0:0::/64')
    expect(ipKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64')
    expect(ipKey('2001:db8:1:3::1')).not.toBe(ipKey('2001:db8:1:2::1'))
  })
})

describe('loadEnv', () => {
  const base = { DATABASE_URL: 'postgres://x@h/d', REDIS_URL: 'redis://h', PUBLIC_URL: 'https://hub.example.com', SECRETS_KEY: randomBytes(32).toString('base64'), SECRETS_KEY_VERSION: '1' }
  it('refuses the dev-only settings in production', () => {
    const devOnly: [string, string][] = [['MINDSPACE_SSRF_ALLOW', '127.0.0.0/8'], ['MINDSPACE_TEST_SITE', '1'], ['MINDSPACE_GOOGLE_TOKEN_URL', 'http://127.0.0.1:7160/google/token'], ['MINDSPACE_TODOIST_BASE_URL', 'http://x']]
    for (const [k, v] of devOnly) {
      expect(() => loadEnv({ ...base, NODE_ENV: 'production', [k]: v })).toThrow(k)
      expect(() => loadEnv({ ...base, [k]: v })).not.toThrow() // development
    }
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', MINDSPACE_SSRF_ALLOW: '', MINDSPACE_GOOGLE_CLIENT_ID: 'id' })).not.toThrow() // empty is unset
    // Anything but development or test counts as production.
    for (const NODE_ENV of ['Production', 'staging']) expect(() => loadEnv({ ...base, NODE_ENV, MINDSPACE_SSRF_ALLOW: '127.0.0.0/8' })).toThrow('MINDSPACE_SSRF_ALLOW')
  })
  it('reads TRUST_PROXY as off or a list of proxies', () => {
    expect(loadEnv(base).TRUST_PROXY).toBe(false)
    expect(loadEnv({ ...base, TRUST_PROXY: '' }).TRUST_PROXY).toBe(false)
    expect(loadEnv({ ...base, TRUST_PROXY: '10.0.0.0/8,127.0.0.1' }).TRUST_PROXY).toBe('10.0.0.0/8,127.0.0.1')
  })
})

describe.skipIf(!redisUrl)('the listener', () => {
  const redis = new Redis(redisUrl!)
  let app: App
  let proxied: App // behind a proxy on a private network, as in deploy/compose.yaml
  const used: string[] = []
  /** Spend a client's whole budget for this minute. */
  const exhaust = async (ip: string) => {
    used.push(`ratelimit:req:ip:${ipKey(ip)}`)
    await redis.set(`ratelimit:req:ip:${ipKey(ip)}`, REQUESTS_PER_MINUTE, 'PX', 60_000)
  }
  const fresh = () => `198.18.${randomBytes(1)[0]}.${randomBytes(1)[0]}`

  beforeAll(async () => {
    app = await buildApp({}, { db: undefined as never, redis, secrets: undefined as never, env })
    proxied = await buildApp({ trustProxy: 'uniquelocal' }, { db: undefined as never, redis, secrets: undefined as never, env })
  })
  afterAll(async () => {
    await Promise.all([app?.close(), proxied?.close(), used.length && redis.del(...used)])
    redis.disconnect()
  })

  it('sends the security headers on API responses, including 404s and /health', async () => {
    for (const url of ['/v1/connectors', '/v1/nope', '/health']) {
      const res = await app.inject({ url, remoteAddress: fresh() })
      expect(res.headers).toMatchObject({ 'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' })
    }
  })

  it('refuses a body over 1 MiB with 413', async () => {
    const csrf = 'c'.repeat(43)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/sign-in',
      remoteAddress: fresh(),
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      cookies: { msh_csrf: csrf },
      payload: JSON.stringify({ email: 'a@example.com', password: 'x'.repeat(1024 * 1024) }),
    })
    expect(res.statusCode).toBe(413)
  })

  it(`limits each client to ${REQUESTS_PER_MINUTE} requests a minute, never /health`, async () => {
    const ip = fresh()
    expect((await app.inject({ url: '/v1/connectors', remoteAddress: ip })).statusCode).toBe(200)
    await exhaust(ip)
    const res = await app.inject({ url: '/v1/connectors', remoteAddress: ip })
    expect(res.statusCode).toBe(429)
    expect(res.headers['retry-after']).toBe('60')
    expect(res.json()).toEqual({ error: 'rate_limited' })
    expect((await app.inject({ url: '/health', remoteAddress: ip })).statusCode).toBe(200)
    expect((await app.inject({ url: '/v1/connectors', remoteAddress: fresh() })).statusCode).toBe(200)
  })

  it('closes a refused WebSocket upgrade instead of leaving it half-open', async () => {
    const client = fresh()
    await exhaust(client)
    // A real socket on loopback, trusted as a proxy so the client address comes from X-Forwarded-For
    // (spending 127.0.0.1's own budget would starve the other suites).
    const server = await buildApp({ trustProxy: 'loopback' }, { db: undefined as never, redis, secrets: undefined as never, env })
    onTestFinished(() => server.close())
    await server.listen({ port: 0, host: '127.0.0.1' })
    const { port } = server.server.address() as { port: number }
    const socket = connect(port, '127.0.0.1')
    let got = ''
    socket.on('data', (d) => (got += d))
    socket.write(`GET /v1/connections/sign-in/x HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nX-Forwarded-For: ${client}\r\n\r\n`)
    await new Promise((closed, fail) => (socket.on('close', closed), setTimeout(() => fail(new Error(`still open; got ${JSON.stringify(got)}`)), 3000)))
    expect(got).toMatch(/^HTTP\/1\.1 429 /)
  })

  it('logs a request whose client left before the response, which otherwise looks hung', async () => {
    const lines: string[] = []
    const server = await buildApp(
      { trustProxy: 'loopback', logger: { stream: { write: (l: string) => void lines.push(l) } } },
      { db: undefined as never, redis, secrets: undefined as never, env },
    )
    onTestFinished(() => server.close())
    let finish!: () => void
    server.get('/v1/slow', () => new Promise((ok) => (finish = () => ok({ ok: true }))))
    await server.listen({ port: 0, host: '127.0.0.1' })
    const socket = connect((server.server.address() as { port: number }).port, '127.0.0.1')
    socket.write(`GET /v1/slow HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: ${fresh()}\r\n\r\n`)
    await expect.poll(() => finish).toBeTypeOf('function') // in the handler
    socket.destroy() // as Caddy does when the browser drops the request
    await expect.poll(() => lines.some((l) => l.includes('client closed the connection before the response'))).toBe(true)
    finish()
    await new Promise((r) => setTimeout(r, 50))
    expect(lines.filter((l) => l.includes('"msg":"request completed"'))).toEqual([]) // Fastify's own log says nothing
  })

  it('counts a whole IPv6 /64 as one client', async () => {
    await exhaust('2001:db8:aa:1::1')
    expect((await app.inject({ url: '/v1/connectors', remoteAddress: '2001:db8:aa:1:ffff::9' })).statusCode).toBe(429)
    expect((await app.inject({ url: '/v1/connectors', remoteAddress: '2001:db8:aa:2::1' })).statusCode).toBe(200)
  })

  it('takes the client address from the trusted proxy hop only', async () => {
    const client = fresh()
    await exhaust(client)
    // From the trusted proxy: the address it appended is the client's, whatever the client claimed before it.
    expect((await proxied.inject({ url: '/v1/connectors', remoteAddress: '172.18.0.2', headers: { 'x-forwarded-for': client } })).statusCode).toBe(429)
    expect((await proxied.inject({ url: '/v1/connectors', remoteAddress: '172.18.0.2', headers: { 'x-forwarded-for': `${client}, ${fresh()}` } })).statusCode).toBe(200)
    // Straight from a client (not a trusted proxy): its X-Forwarded-For is ignored.
    expect((await proxied.inject({ url: '/v1/connectors', remoteAddress: fresh(), headers: { 'x-forwarded-for': client } })).statusCode).toBe(200)
    // With no proxy trusted, a forged X-Forwarded-For changes nothing.
    expect((await app.inject({ url: '/v1/connectors', remoteAddress: fresh(), headers: { 'x-forwarded-for': client } })).statusCode).toBe(200)
  })
})
