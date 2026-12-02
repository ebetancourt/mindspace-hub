import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { createDb, schema } from '@mindspace-hub/db'
import { type BrowserPage, type Connector, defineConnector, session } from '@mindspace-hub/sdk'
import { eq } from 'drizzle-orm'
import { type BrowserServer, chromium } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { type FakeCookieSite, startFakeCookieSite } from '../../../../.claude/skills/verify-mindspace-hub/fake-cookie-site.ts'
import { buildCtx, NeedsReconnect } from './ctx.ts'
import { createSecrets } from './secrets.ts'
import { mergeState, type StorageState } from './session.ts'

const ownerUrl = process.env.MIGRATION_DATABASE_URL
const appUrl = process.env.DATABASE_URL

const cookie = (name: string, value: string) => ({
  name,
  value,
  domain: '127.0.0.1',
  path: '/',
  expires: -1,
  httpOnly: true,
  secure: false,
  sameSite: 'Lax' as const,
})
const stateOf = (...cookies: ReturnType<typeof cookie>[]): StorageState => ({ cookies, origins: [] })

test('mergeState applies only what changed, and reports no change as null', () => {
  const base = stateOf(cookie('sid', 'a'), cookie('theme', 'light'))
  // Another caller already added `lang`; this caller changed `theme` and dropped `sid`.
  const current = stateOf(cookie('sid', 'a'), cookie('theme', 'light'), cookie('lang', 'fr'))
  const merged = mergeState(current, base, stateOf(cookie('theme', 'dark')))
  expect(merged!.cookies.map((c) => `${c.name}=${c.value}`)).toEqual(['theme=dark', 'lang=fr'])
  expect(mergeState(merged!, base, stateOf(cookie('theme', 'dark')))).toBeNull()
})

// Generous timeout: a CI runner shares two cores with the story tests' Chromium.
describe.skipIf(!ownerUrl || !appUrl)('session ctx against a fake cookie site (database, Chromium)', { timeout: 30_000 }, () => {
  const owner = createDb(ownerUrl!) // fixtures only
  const db = createDb(appUrl!) // the app role, under RLS
  const base = createSecrets({ SECRETS_KEY: randomBytes(32).toString('base64'), SECRETS_KEY_VERSION: 1, SECRETS_KEYS_PREVIOUS: new Map() })
  let writes = 0 // every credential write encrypts once
  const secrets = { ...base, encrypt: (v: unknown) => (writes++, base.encrypt(v)) }
  let site: FakeCookieSite
  let browserServer: BrowserServer
  let workspaceId = ''
  let alice = ''
  let bob = ''

  const fake = (signedIn: { cookie: string } | { url: string } = { cookie: 'sid' }, loginPath = '/login'): Connector =>
    defineConnector({
      id: 'fake-cookies',
      name: 'Fake cookies',
      // Built in the test, so it skips validateConnector's https rule: loopback http stands in for the site.
      auth: session({ loginUrl: `${site.origin}${loginPath}`, domains: ['127.0.0.1'], signedIn }),
      baseUrl: site.origin,
      identify: async () => ({ externalId: 'x', name: 'x' }),
      scopes: { 'fake-cookies:read': 'Read' },
    })
  const deps = () => ({ db, secrets, browserWsUrl: browserServer.wsEndpoint() })
  const ctxFor = (id: string, c = fake()) => buildCtx(deps(), c, { id, workspaceId })
  const stored = async (id: string) => {
    const [row] = await owner.select().from(schema.credentials).where(eq(schema.credentials.connectionId, id))
    return (base.decrypt(row!) as { state: StorageState }).state
  }
  const setState = async (id: string, state: StorageState) => {
    await owner.delete(schema.credentials).where(eq(schema.credentials.connectionId, id))
    await owner.insert(schema.credentials).values({ connectionId: id, workspaceId, ...base.encrypt({ state }) })
    await owner.update(schema.connections).set({ status: 'active', lastError: null }).where(eq(schema.connections.id, id))
  }

  beforeAll(async () => {
    site = await startFakeCookieSite()
    browserServer = await chromium.launchServer() // what `playwright run-server` is in production
    const [w] = await owner.insert(schema.workspaces).values({ name: 'session' }).returning()
    workspaceId = w!.id
    const conns = await owner
      .insert(schema.connections)
      .values(['alice', 'bob'].map((a) => ({ workspaceId, connectorId: 'fake-cookies', externalAccountId: a, displayName: a })))
      .returning()
    ;[alice, bob] = conns.map((c) => c.id) as [string, string]
  }, 60_000)
  beforeEach(async () => {
    await setState(alice, stateOf(cookie('sid', 'sid-alice')))
    await setState(bob, stateOf(cookie('sid', 'sid-bob')))
    site.offDomainHits.length = 0
    writes = 0
  })
  afterAll(async () => {
    await owner.delete(schema.workspaces).where(eq(schema.workspaces.id, workspaceId))
    await Promise.all([owner.$client.end(), db.$client.end(), browserServer?.kill(), site?.close()]) // close() idles for 10s
  })

  test('ctx.fetch sends the cookies, hides Set-Cookie and keeps what the site sets', async () => {
    const ctx = await ctxFor(alice)
    const res = await ctx.fetch('/set?name=theme&value=dark')
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(await ctx.json('/api/me')).toEqual({ user: 'alice', cookie: 'sid=sid-alice; theme=dark' })
    expect((await stored(alice)).cookies.map((c) => `${c.name}=${c.value}`)).toEqual(['sid=sid-alice', 'theme=dark'])
    // A fresh ctx reads the saved state.
    expect(await (await ctxFor(alice)).json('/api/me')).toMatchObject({ cookie: 'sid=sid-alice; theme=dark' })
  })

  test('URLs off the domains are refused, by fetch and by the browser', async () => {
    const ctx = await ctxFor(alice)
    await expect(ctx.fetch(`${site.offOrigin}/landing`)).rejects.toThrow("not on the session's domains")
    // Redirects are not followed: an on-domain 302 to another host comes back as the 302.
    const res = await ctx.fetch('/redirect-off')
    expect([res.status, res.headers.get('location')]).toEqual([302, `${site.offOrigin}/landing`])

    await expect(ctx.browser((page) => page.goto(`${site.offOrigin}/landing`))).rejects.toThrow("not on the session's domains")
    // A click's navigation finishes after click() returns, and BrowserPage has no waitForNavigation.
    const clickAndSettle = async (page: BrowserPage, link: string) => {
      await page.goto('/links')
      await page.click(link).catch(() => {}) // throws if the page already left
      for (let i = 0; i < 100 && page.url().endsWith('/links'); i++) await sleep(50)
    }
    // Aborted before the request leaves: Chromium shows its error page, and reading it is refused.
    const clicked = await ctx.browser(async (page) => {
      await clickAndSettle(page, '#off')
      return [page.url(), await page.text('body').catch((e: Error) => e.message)]
    })
    expect(clicked).toEqual(['chrome-error://chromewebdata/', expect.stringContaining("left the session's domains")])
    // A popup's first navigation has no frame yet; routing it once crashed the process.
    await ctx.browser(async (page) => {
      await page.goto('/links')
      await page.click('#popup')
      await sleep(1000)
    })
    expect(site.offDomainHits).toEqual([])

    // A server redirect off the domains can't be stopped mid-flight (Playwright doesn't route redirect hops),
    // so it is refused on arrival: connector code never reads the page, and the state isn't saved.
    await expect(ctx.browser((page) => page.goto('/redirect-off'))).rejects.toThrow("left the session's domains")
    await expect(
      ctx.browser(async (page) => {
        await clickAndSettle(page, '#off-redirect')
        return page.text('#who')
      }),
    ).rejects.toThrow("left the session's domains")
    expect(site.offDomainHits).toEqual(['/landing', '/landing'])
  })

  test('two connections never share cookies', async () => {
    const [a, b] = await Promise.all([ctxFor(alice), ctxFor(bob)])
    const [fa, fb] = await Promise.all([a.json('/api/me'), b.json('/api/me')])
    expect([fa, fb]).toEqual([
      { user: 'alice', cookie: 'sid=sid-alice' },
      { user: 'bob', cookie: 'sid=sid-bob' },
    ])
    const who = (page: Parameters<Parameters<typeof a.browser>[0]>[0]) => page.goto('/account').then(() => page.text('#who'))
    expect(await Promise.all([a.browser(who), b.browser(who)])).toEqual(['alice', 'bob'])
    await a.browser((page) => page.goto('/set?name=only&value=alice'))
    expect((await stored(alice)).cookies.map((c) => c.name)).toContain('only')
    expect((await stored(bob)).cookies.map((c) => c.name)).not.toContain('only')
  })

  test('concurrent calls write the state once, and never lose each other’s cookies', async () => {
    const ctxs = await Promise.all(Array.from({ length: 6 }, () => ctxFor(alice)))
    await Promise.all(ctxs.map((ctx) => ctx.fetch('/set?name=theme&value=dark')))
    expect(writes).toBe(1)
    await Promise.all(ctxs.map((ctx) => ctx.browser((page) => page.goto('/set?name=theme&value=dark'))))
    expect(writes).toBe(1) // already stored: nothing to write

    writes = 0
    await Promise.all(ctxs.map((ctx, i) => ctx.fetch(`/set?name=c${i}&value=${i}`)))
    expect(writes).toBe(6)
    expect((await stored(alice)).cookies.map((c) => c.name).sort()).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'sid', 'theme'])
  })

  test('BrowserPage has no cookie, storage or evaluate access', async () => {
    const ctx = await ctxFor(alice)
    const seen = await ctx.browser(async (page) => {
      await page.goto('/spa')
      const data = await page.json<{ user: string }>(`${site.origin}/api/me`, () => page.click('#load'))
      return { keys: Object.keys(page).sort(), proto: Object.getPrototypeOf(page) === Object.prototype, data, out: await page.text('#out') }
    })
    expect(seen).toEqual({ keys: ['click', 'fill', 'goto', 'json', 'text', 'url'], proto: true, data: { user: 'alice', cookie: 'sid=sid-alice' }, out: 'alice' })
    // A connector bug (trigger throws synchronously) fails the call, not the process.
    const boom = (() => {
      throw new Error('boom')
    }) as () => Promise<void>
    await expect(ctx.browser((page) => page.json(site.origin, boom))).rejects.toThrow('fake-cookies: boom')
  })

  test('a transport error never carries the cookie to connector code', async () => {
    const ctx = await ctxFor(alice)
    const err = await ctx.fetch('/reset').catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toMatch(/^fake-cookies: /)
    expect((err as Error).message).not.toContain('sid-alice')
  })

  test('a site that is down fails the call, and leaves the connection active', async () => {
    await expect(ctxFor(alice, fake({ url: `${site.origin}/account` }, '/down'))).rejects.toThrow('sign-in check got 503')
    const [conn] = await owner.select().from(schema.connections).where(eq(schema.connections.id, alice))
    expect(conn!.status).toBe('active')
  })

  test('a dead session moves the connection to needs_reconnect', async () => {
    await setState(alice, stateOf(cookie('other', '1')))
    await expect(ctxFor(alice)).rejects.toBeInstanceOf(NeedsReconnect)
    const [conn] = await owner.select().from(schema.connections).where(eq(schema.connections.id, alice))
    expect([conn!.status, conn!.lastError]).toEqual(['needs_reconnect', 'signed out: sign in again'])
  })

  test('signedIn.url: alive when loginUrl redirects there, dead when it shows the login page', async () => {
    const byUrl = fake({ url: `${site.origin}/account` })
    await expect(ctxFor(alice, byUrl)).resolves.toBeDefined()
    await setState(alice, stateOf(cookie('sid', 'expired')))
    await expect(ctxFor(alice, byUrl)).rejects.toBeInstanceOf(NeedsReconnect)
  })
})
