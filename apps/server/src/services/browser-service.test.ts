// The `browser` service in docker-compose.yml, as the API and worker reach it: Playwright `connect` over
// BROWSER_WS_URL. Runs against a verify instance (`verify.sh cli`) and in CI's verify job; skipped without one.
// session.test.ts drives a locally launched Chromium instead, because this one can't reach a loopback fake site.
import { session } from '@mindspace-hub/sdk'
import { chromium } from 'playwright-core'
import { expect, test } from 'vitest'
import { sessionCtx, type StorageState } from './session.ts'

const wsUrl = process.env.BROWSER_WS_URL
const pgPort = process.env.MSV_PG_PORT ?? '5460'

test.skipIf(!wsUrl)('the browser service reaches the internet, and nothing private', { timeout: 120_000 }, async () => {
  const browser = await chromium.connect(wsUrl!)
  try {
    const page = await (await browser.newContext()).newPage()
    // Not example.com: some ISPs block Cloudflare's addresses. GitHub is up wherever CI is.
    const res = await page.goto('https://github.com/', { waitUntil: 'commit' })
    expect(res?.status()).toBe(200)

    const refused = /ERR_(CONNECTION_REFUSED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|CONNECTION_TIMED_OUT|TIMED_OUT)/
    for (const url of [
      'http://127.0.0.1:3000/', // the container's own loopback: run-server itself
      `http://postgres:5432/`, // another compose network: not even resolvable
      `http://redis:6379/`,
      `http://host.docker.internal:${pgPort}/`, // the Docker host (Docker Desktop names it)
      'http://169.254.169.254/latest/meta-data/', // cloud metadata (reachable on CI runners without the egress rules)
      'http://10.0.0.1/',
      'http://192.168.65.254/', // Docker Desktop's host gateway
    ]) {
      await expect(page.goto(url, { timeout: 10_000 }), url).rejects.toThrow(refused)
    }
  } finally {
    await browser.close()
  }
})

test.skipIf(!wsUrl)('ctx.browser runs a session on the browser service', { timeout: 120_000 }, async () => {
  const cookie = { name: 'probe', value: '1', domain: 'github.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const }
  let saved: StorageState | undefined
  const s = sessionCtx({
    connectorId: 'probe',
    connectionId: 'probe',
    auth: session({ loginUrl: 'https://github.com/login', domains: ['github.com'], signedIn: { cookie: 'probe' } }),
    state: { cookies: [cookie], origins: [] },
    save: async (_before, after) => (saved = after),
    resolve: (url) => new URL(url, 'https://github.com'),
    browserWsUrl: wsUrl,
  })
  expect(await s.alive()).toBe(true)
  expect(await s.browser(async (page) => (await page.goto('/'), page.text('title')))).toMatch(/GitHub/)
  expect(saved?.cookies.map((c) => c.name)).toContain('probe') // the stored cookie came back with what GitHub set
  expect(saved?.cookies.every((c) => c.domain.replace(/^\./, '').endsWith('github.com'))).toBe(true)
  await expect(s.browser((page) => page.goto('https://example.org/'))).rejects.toThrow("not on the session's domains")
})
