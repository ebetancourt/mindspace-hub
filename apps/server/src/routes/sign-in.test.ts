// The live sign-in (#17) end to end: POST /v1/connections, the WebSocket, a Chromium launched here (production's
// browser service refuses loopback by design) and the verify skill's fake cookie site, as the "Test site"
// connector's instance. Needs DATABASE_URL, MIGRATION_DATABASE_URL and REDIS_URL.
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { createDb, schema } from '@mindspace-hub/db'
import type { Connector } from '@mindspace-hub/sdk'
import { eq } from 'drizzle-orm'
import { Redis } from 'ioredis'
import { type BrowserServer, chromium } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { type FakeCookieSite, MFA_CODE, PASSWORD, startFakeCookieSite } from '../../../../.claude/skills/verify-mindspace-hub/fake-cookie-site.ts'
import type { App } from '../app.ts'
import { buildCtx } from '../services/ctx.ts'
import { createSecrets } from '../services/secrets.ts'
import type { SessionSecret } from '../services/session.ts'
import { signedInAccount, testQueue } from '../testing.ts'

const url = process.env.DATABASE_URL
const ownerUrl = process.env.MIGRATION_DATABASE_URL
const redisUrl = process.env.REDIS_URL
const PUBLIC_URL = 'http://localhost:5173'

type Msg = { type: string; status?: string; error?: string; connection?: { id: string; displayName: string; connectorId: string } }

const freePort = () =>
  new Promise<number>((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number }
      s.close(() => ok(port))
    })
  })

describe.skipIf(!url || !ownerUrl || !redisUrl)('live sign-in', { timeout: 60_000 }, () => {
  const db = createDb(url!)
  const owner = createDb(ownerUrl!)
  const redis = new Redis(redisUrl!)
  const syncQueue = testQueue(redis) // a sign-in schedules its streams, so keep them off the real queue
  const secrets = createSecrets({ SECRETS_KEY: randomBytes(32).toString('base64'), SECRETS_KEY_VERSION: 1, SECRETS_KEYS_PREVIOUS: new Map() })
  const csrf = 'csrf-token'
  let site: FakeCookieSite
  let browser: BrowserServer
  let cdpPort = 0
  let app: App
  let me: Awaited<ReturnType<typeof signedInAccount>>
  let testSite: Connector

  const start = async (session = me.session, instance = site.origin) => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/connections',
      headers: { 'x-csrf-token': csrf },
      cookies: { msh_csrf: csrf, msh_session: session },
      payload: { connectorId: 'test-site', instance },
    })
    expect(res.statusCode).toBe(202)
    return res.json().signIn.state as string
  }

  /** Opens the WebSocket as the web app does and records what comes back. */
  async function open(state: string, headers: Record<string, string> = {}) {
    const msgs: Msg[] = []
    let frames = 0
    let closed = false
    const ws = await app.injectWS(
      `/v1/connections/sign-in/${state}`,
      { headers: { cookie: `msh_session=${me.session}`, origin: PUBLIC_URL, ...headers } },
      {
        onInit: (ws) => {
          ws.on('message', (data: Buffer, binary: boolean) => (binary ? frames++ : msgs.push(JSON.parse(String(data)))))
          ws.on('close', () => (closed = true))
        },
      },
    )
    const until = async (want: (m: Msg) => boolean, ms = 30_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
        const m = msgs.find(want)
        if (m) return m
      }
      throw new Error(`no such message; got ${JSON.stringify(msgs)}`)
    }
    const send = (m: object) => ws.send(JSON.stringify(m))
    const click = async (x: number, y: number) => {
      send({ type: 'pointer', action: 'move', x, y })
      send({ type: 'pointer', action: 'down', x, y })
      send({ type: 'pointer', action: 'up', x, y })
    }
    return { ws, msgs, until, send, click, frames: () => frames, closed: () => closed }
  }

  /** Pages open in the test's Chromium, from its DevTools endpoint: the sign-in's context is gone when none is left. */
  const pages = async () => ((await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as { type: string; url: string }[]).filter((t) => t.type === 'page')

  /** Evaluates in the streamed page over its own DevTools socket, beside the sign-in's connection. */
  const inPage = async (expression: string) => {
    const [page] = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as { webSocketDebuggerUrl: string }[]
    const ws = new WebSocket(page!.webSocketDebuggerUrl)
    await new Promise((ok) => (ws.onopen = ok))
    const reply = new Promise<{ result: { result: { value: unknown } } }>((ok) => (ws.onmessage = (e) => ok(JSON.parse(String(e.data)))))
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }))
    const value = (await reply).result.result.value
    ws.close()
    return value
  }

  const credentialOf = async (connectionId: string) => {
    const [row] = await owner.select().from(schema.credentials).where(eq(schema.credentials.connectionId, connectionId))
    return secrets.decrypt(row!) as SessionSecret
  }

  beforeAll(async () => {
    process.env.MINDSPACE_TEST_SITE = '1'
    process.env.MINDSPACE_SSRF_ALLOW = '127.0.0.0/8,::1/128' // the fake site is on loopback
    site = await startFakeCookieSite()
    cdpPort = await freePort()
    browser = await chromium.launchServer({ args: [`--remote-debugging-port=${cdpPort}`] })
    // The registry reads MINDSPACE_TEST_SITE at import, so import after setting it.
    const { buildApp } = await import('../app.ts')
    testSite = (await import('@mindspace-hub/connectors')).connectorById('test-site')!
    const env = { PUBLIC_URL, MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: undefined, MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: undefined, BROWSER_WS_URL: browser.wsEndpoint() }
    app = await buildApp({}, { db, redis, secrets, syncQueue, env })
    await app.ready()
    me = await signedInAccount(owner, 'sign-in')
  }, 30_000)

  beforeEach(() => redis.del(`ratelimit:connect:user:${me.userId}`))

  afterAll(async () => {
    await owner.delete(schema.workspaces).where(eq(schema.workspaces.id, me.workspaceId))
    for (const c of app.websocketServer.clients) c.terminate() // injected sockets never finish a close handshake
    await app.close()
    await syncQueue.drop()
    await browser.close()
    await site.close()
    await db.$client.end()
    await owner.$client.end()
    redis.disconnect()
  }, 30_000) // closing Chromium is slow while the story tests' Chromium runs beside it

  test('a sign-in through the live view: clicks, keys and paste land in the streamed page; the session becomes the connection', async () => {
    const state = await start()
    const v = await open(state)
    await v.until((m) => m.status === 'waiting')
    await v.click(250, 120) // #email
    // A key outside Playwright's US layout still types.
    v.send({ type: 'key', action: 'down', key: 'é' })
    v.send({ type: 'key', action: 'up', key: 'é' })
    await expect.poll(() => inPage(`document.querySelector('#email').value`)).toBe('é')
    v.send({ type: 'key', action: 'down', key: 'Backspace' })
    v.send({ type: 'key', action: 'up', key: 'Backspace' })
    v.send({ type: 'text', text: 'alice@example.com' }) // a paste
    await v.click(250, 180) // #password
    for (const key of PASSWORD) {
      v.send({ type: 'key', action: 'down', key })
      v.send({ type: 'key', action: 'up', key })
    }
    v.send({ type: 'key', action: 'down', key: 'Enter' })
    const done = await v.until((m) => m.type === 'connected')
    expect(v.frames()).toBeGreaterThan(0)
    expect(done.connection).toMatchObject({ connectorId: 'test-site', displayName: 'alice@example.com' })

    const [row] = await owner.select().from(schema.connections).where(eq(schema.connections.id, done.connection!.id))
    expect(row).toMatchObject({ workspaceId: me.workspaceId, externalAccountId: `${site.origin} alice`, status: 'active', settings: { baseUrl: site.origin } })
    const secret = await credentialOf(row!.id)
    expect(secret.state.cookies.map((c) => `${c.name}=${c.value}@${c.domain}`)).toEqual(['sid=sid-alice@127.0.0.1'])
    expect(secret.form).toBeUndefined() // only "Sign in for me" can keep fields
    await expect.poll(() => v.closed()).toBe(true)
    await expect.poll(pages).toEqual([])

    // The session works for the connection: ctx.fetch replays it.
    const ctx = await buildCtx({ db, secrets }, testSite, { id: row!.id, workspaceId: me.workspaceId, baseUrl: site.origin })
    expect(await ctx.json('/api/me')).toMatchObject({ user: 'alice' })
    // The site's address came from the person, so ctx.fetch goes through the SSRF guard: production's refuses loopback.
    delete process.env.MINDSPACE_SSRF_ALLOW
    try {
      await expect(ctx.json('/api/me')).rejects.toThrow(/refusing a private or reserved address/)
    } finally {
      process.env.MINDSPACE_SSRF_ALLOW = '127.0.0.0/8,::1/128'
    }
  })

  test('cancel tears down the context and stores nothing', async () => {
    const before = await owner.select().from(schema.connections).where(eq(schema.connections.workspaceId, me.workspaceId))
    const v = await open(await start())
    await v.until((m) => m.status === 'waiting')
    expect((await pages()).map((p) => p.url)).toEqual([`${site.origin}/login`])
    v.send({ type: 'cancel' })
    expect(await v.until((m) => m.type === 'error')).toMatchObject({ error: 'cancelled' })
    await expect.poll(pages).toEqual([])
    await expect.poll(() => v.closed()).toBe(true)
    expect(await owner.select().from(schema.connections).where(eq(schema.connections.workspaceId, me.workspaceId))).toHaveLength(before.length)

    // Closing the tab does the same: a real socket this time, since an injected one never finishes closing.
    const base = await app.listen({ port: 0, host: '127.0.0.1' })
    const tab = new WebSocket(`${base.replace('http', 'ws')}/v1/connections/sign-in/${await start()}`, {
      headers: { cookie: `msh_session=${me.session}`, origin: PUBLIC_URL },
    } as never)
    await expect.poll(async () => (await pages()).length).toBe(1)
    tab.close()
    await expect.poll(pages).toEqual([])
  })

  test('the state lives 10 minutes, is used once, and only by the session and origin that started it', async () => {
    const state = await start()
    expect(await redis.ttl(`signin:${state}`)).toBeGreaterThan(590)
    const other = await signedInAccount(owner, 'sign-in-other')
    try {
      await expect(open(state, { cookie: `msh_session=${other.session}` })).rejects.toThrow(/404/)
    } finally {
      await owner.delete(schema.workspaces).where(eq(schema.workspaces.id, other.workspaceId))
    }
    await expect(open(state, { origin: 'https://evil.example' })).rejects.toThrow(/403/)
    // A plain GET only looks: the state is still there for the WebSocket.
    const look = await app.inject({ url: `/v1/connections/sign-in/${state}`, cookies: { msh_session: me.session } })
    expect(look.statusCode).toBe(426)

    await redis.pexpire(`signin:${state}`, 1) // ten minutes later
    await new Promise((r) => setTimeout(r, 20))
    await expect(open(state)).rejects.toThrow(/404/)

    const used = await start()
    const v = await open(used)
    await v.until((m) => m.status === 'waiting')
    await expect(open(used)).rejects.toThrow(/404/)
    v.send({ type: 'cancel' })
    await expect.poll(pages).toEqual([])
  })

  test('"Sign in for me" fills the form; kept fields sign in again on their own when the session dies', async () => {
    const v = await open(await start())
    await v.until((m) => m.status === 'waiting')
    v.send({ type: 'form', fields: { email: 'bob@example.com', password: PASSWORD }, remember: true })
    const done = await v.until((m) => m.type === 'connected')
    expect(v.msgs.map((m) => m.status).filter(Boolean)).toEqual(['loading', 'waiting', 'filling', 'saving'])
    expect(done.connection!.displayName).toBe('bob@example.com')
    const id = done.connection!.id
    expect((await credentialOf(id)).form).toEqual({ email: 'bob@example.com', password: PASSWORD })

    // The site signs bob out: the next use signs in with the kept fields instead of asking the person.
    const dead = { state: { cookies: [], origins: [] }, form: { email: 'bob@example.com', password: PASSWORD } }
    await owner.update(schema.credentials).set(secrets.encrypt(dead)).where(eq(schema.credentials.connectionId, id))
    const ctx = await buildCtx({ db, secrets, browserWsUrl: browser.wsEndpoint() }, testSite, { id, workspaceId: me.workspaceId, baseUrl: site.origin })
    expect(await ctx.json('/api/me')).toMatchObject({ user: 'bob' })
    expect((await credentialOf(id)).state.cookies.map((c) => c.value)).toEqual(['sid-bob'])
    const [row] = await owner.select().from(schema.connections).where(eq(schema.connections.id, id))
    expect(row!.status).toBe('active')
  })

  test('MFA during "Sign in for me" falls back to the live view, where the person finishes', async () => {
    const v = await open(await start())
    await v.until((m) => m.status === 'waiting')
    v.send({ type: 'form', fields: { email: 'carol@example.com', password: PASSWORD }, remember: true })
    await v.until((m) => m.status === 'fallback')
    await v.click(250, 120) // #code
    v.send({ type: 'text', text: MFA_CODE })
    v.send({ type: 'key', action: 'down', key: 'Enter' })
    const done = await v.until((m) => m.type === 'connected')
    expect(done.connection!.displayName).toBe('carol@example.com')
    // Fields that needed MFA can't sign in unattended, so they aren't kept.
    expect((await credentialOf(done.connection!.id)).form).toBeUndefined()
  })

  test('a person has at most two sign-ins open at once', async () => {
    const [a, b] = [await open(await start()), await open(await start())]
    await a.until((m) => m.status === 'waiting')
    await b.until((m) => m.status === 'waiting')
    const c = await open(await start())
    expect(await c.until((m) => m.type === 'error')).toMatchObject({ error: 'too_many' })
    expect(await pages()).toHaveLength(2)
    a.send({ type: 'cancel' })
    b.send({ type: 'cancel' })
    await expect.poll(pages).toEqual([])
    // Finished ones free their place.
    const d = await open(await start())
    await d.until((m) => m.status === 'waiting')
    d.send({ type: 'cancel' })
    await expect.poll(pages).toEqual([])
  })

  test('without a browser service, connecting a session connector answers not_configured', async () => {
    const { buildApp } = await import('../app.ts')
    const bare = await buildApp({}, { db, redis, secrets, env: { PUBLIC_URL, MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: undefined, MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: undefined } })
    const res = await bare.inject({
      method: 'POST',
      url: '/v1/connections',
      headers: { 'x-csrf-token': csrf },
      cookies: { msh_csrf: csrf, msh_session: me.session },
      payload: { connectorId: 'test-site', instance: site.origin },
    })
    expect(res.json()).toEqual({ error: 'not_configured' })
    await bare.close()
  })
})
