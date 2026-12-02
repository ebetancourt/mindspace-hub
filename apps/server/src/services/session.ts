// Browser sessions (ADR 0005). A session credential is a Playwright storageState: the cookies and
// localStorage a sign-in left behind. ctx.fetch replays its cookies over plain HTTP, and ctx.browser loads
// it into a fresh browser context. The state never leaves this closure: connector code gets responses
// without Set-Cookie and a BrowserPage with no cookie, storage or script access. Changes go back through
// `save`, which merges them into the stored state under the credential's row lock.
import type { BrowserPage, Ctx, SessionAuth } from '@mindspace-hub/sdk'
import { type BrowserContext, chromium, type Page, request } from 'playwright-core'

export type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>
/** What `credentials.ciphertext` decrypts to for session auth. */
export type SessionSecret = { state: StorageState }
/** Applies the change from `before` to `after` to the stored state and returns the stored state. */
export type SaveState = (before: StorageState, after: StorageState) => Promise<StorageState>

export type SessionOptions = {
  connectorId: string
  connectionId: string
  auth: SessionAuth
  state: StorageState
  save: SaveState
  /** Relative URLs against the connector's baseUrl. */
  resolve: (url: string) => URL
  browserWsUrl?: string
}

const TIMEOUT_MS = 30_000
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']

/** On one of `domains` (subdomains included), over https, or plain http to loopback for local fakes.
 * Registered connectors can't name a loopback domain: validateConnector wants a real hostname. */
export function onDomains(url: string | URL, domains: string[]): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  const transport = u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.includes(u.hostname))
  return transport && domains.some((d) => u.hostname === d || u.hostname.endsWith(`.${d}`))
}

/** Drops cookies and storage for anything off `domains`: a page's CDNs and trackers set them too. */
export function keepOnDomains(state: StorageState, domains: string[]): StorageState {
  const host = (d: string) => d.replace(/^\./, '')
  return {
    cookies: state.cookies.filter((c) => domains.some((d) => host(c.domain) === d || host(c.domain).endsWith(`.${d}`))),
    origins: state.origins.filter((o) => onDomains(o.origin, domains)),
  }
}

/** Three-way merge: what changed between `before` and `after` applied to `current`. null = nothing to write. */
export function mergeState(current: StorageState, before: StorageState, after: StorageState): StorageState | null {
  const merge = <T>(cur: T[], b: T[], a: T[], key: (x: T) => string) => {
    const was = new Map(b.map((x) => [key(x), JSON.stringify(x)]))
    const now = new Map(a.map((x) => [key(x), x]))
    const out = new Map(cur.map((x) => [key(x), x]))
    for (const [k, x] of now) if (was.get(k) !== JSON.stringify(x)) out.set(k, x)
    for (const k of was.keys()) if (!now.has(k)) out.delete(k)
    return [...out.values()]
  }
  const merged = {
    cookies: merge(current.cookies, before.cookies, after.cookies, (c) => `${c.name}\0${c.domain}\0${c.path}`),
    origins: merge(current.origins, before.origins, after.origins, (o) => o.origin),
  }
  return JSON.stringify(merged) === JSON.stringify(current) ? null : merged
}

// Browser work for one connection runs one job at a time (per process; the row lock keeps writes safe across processes).
const busy = new Map<string, Promise<unknown>>()
function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (busy.get(key) ?? Promise.resolve()).catch(() => {}).then(fn)
  busy.set(key, run)
  return run.finally(() => busy.get(key) === run && busy.delete(key))
}

export function sessionCtx(o: SessionOptions): Pick<Ctx, 'fetch' | 'browser'> & { alive(): Promise<boolean> } {
  const { auth } = o
  let state = keepOnDomains(o.state, auth.domains)
  const target = (url: string) => {
    const u = o.resolve(url)
    if (!onDomains(u, auth.domains)) throw new Error(`${o.connectorId}: ${u.origin} is not on the session's domains`)
    return u
  }
  const persist = async (before: StorageState, after: StorageState) => {
    const [b, a] = [keepOnDomains(before, auth.domains), keepOnDomains(after, auth.domains)]
    if (JSON.stringify(b) !== JSON.stringify(a)) state = keepOnDomains(await o.save(b, a), auth.domains)
  }

  // Redirects come back to the caller as 3xx: following one is a new ctx.fetch, which checks the domain again.
  const fetchWithCookies = async (url: string, init?: RequestInit): Promise<Response> => {
    const req = new Request(target(url), init)
    const body = req.body ? Buffer.from(await req.arrayBuffer()) : undefined
    const api = await request.newContext({ storageState: state })
    try {
      const before = await api.storageState()
      const res = await api.fetch(req.url, {
        method: req.method,
        headers: Object.fromEntries(req.headers),
        data: body,
        maxRedirects: 0,
        timeout: TIMEOUT_MS,
      })
      const status = res.status()
      const payload = [101, 204, 205, 304].includes(status) ? null : new Uint8Array(await res.body())
      await persist(before, await api.storageState())
      const headers = new Headers()
      // Set-Cookie is the credential. The body is already decoded, so its encoding and length no longer apply.
      for (const h of res.headersArray()) if (!['set-cookie', 'content-encoding', 'content-length'].includes(h.name.toLowerCase())) headers.append(h.name, h.value)
      return new Response(payload, { status, statusText: res.statusText(), headers })
    } finally {
      await api.dispose()
    }
  }

  return {
    fetch: fetchWithCookies,

    browser: <T>(fn: (page: BrowserPage) => Promise<T>) =>
      oneAtATime(o.connectionId, async () => {
        if (!o.browserWsUrl) throw new Error(`${o.connectorId}: BROWSER_WS_URL is not set`)
        const browser = await chromium.connect(o.browserWsUrl, { timeout: TIMEOUT_MS })
        try {
          const context = await browser.newContext({ storageState: state })
          context.setDefaultTimeout(TIMEOUT_MS)
          // Top-level navigations stay on the domains. Subresources (CDNs, fonts) may load from anywhere public.
          await context.route('**/*', (route) => {
            const r = route.request()
            const topLevel = r.isNavigationRequest() && r.frame().parentFrame() === null
            return topLevel && !onDomains(r.url(), auth.domains) ? route.abort('blockedbyclient') : route.fallback()
          })
          const before = await context.storageState()
          const result = await fn(narrow(await context.newPage(), target, auth.domains, o.connectorId))
          await persist(before, await context.storageState())
          return result
        } finally {
          await browser.close()
        }
      }),

    /** Is the session still signed in? Checked before each use (ADR 0005). */
    async alive() {
      const signedIn = auth.signedIn
      if ('cookie' in signedIn) {
        const now = Date.now() / 1000
        return state.cookies.some((c) => c.name === signedIn.cookie && (c.expires === -1 || c.expires > now))
      }
      // Open loginUrl: a live session is redirected to signedIn.url instead of being shown the login page.
      let url = auth.loginUrl
      for (let hop = 0; hop < 10; hop++) {
        const res = await fetchWithCookies(url)
        const location = res.status >= 300 && res.status < 400 && res.headers.get('location')
        if (!location) return false
        url = new URL(location, url).href
        if (url.startsWith(signedIn.url)) return true
        if (!onDomains(url, auth.domains)) return false
      }
      return false
    },
  }
}

/** The only handle connector code gets on the page. A plain object of closures: nothing reaches `page`. */
function narrow(page: Page, target: (url: string) => URL, domains: string[], connectorId: string): BrowserPage {
  // ponytail: Playwright doesn't route redirect hops, so an on-domain 302 to another host is caught here, after
  // that request went out (without the session's cookies, which are scoped to the domains). Nothing from that
  // page reaches connector code, and the browser's network isolation is the SSRF guard (ADR 0005).
  const stayOnDomains = () => {
    if (page.url() !== 'about:blank' && !onDomains(page.url(), domains)) {
      throw new Error(`${connectorId}: the page left the session's domains`)
    }
  }
  return {
    async goto(url) {
      await page.goto(target(url).href)
      stayOnDomains()
    },
    url: () => page.url(),
    async click(selector) {
      await page.click(selector)
      stayOnDomains()
    },
    async fill(selector, value) {
      await page.fill(selector, value)
    },
    async text(selector) {
      stayOnDomains()
      return (await page.locator(selector).first().textContent()) ?? ''
    },
    async json<T>(urlPrefix: string, trigger: () => Promise<void>) {
      const [res] = await Promise.all([page.waitForResponse((r) => r.url().startsWith(urlPrefix)), trigger()])
      stayOnDomains()
      return (await res.json()) as T
    },
  }
}
