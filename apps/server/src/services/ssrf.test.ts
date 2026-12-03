// The SSRF guard, with no allowlist unless a test sets one: what production does.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { apiKey, defineConnector, z } from '@mindspace-hub/sdk'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'
import { buildCtxFromToken } from './ctx.ts'
import { BlockedAddress, checkAddress, checkHost } from './ssrf.ts'

const connector = defineConnector({
  id: 'probe',
  name: 'Probe',
  auth: apiKey({ fields: z.object({ key: z.string() }), header: 'X-Key', format: '{key}' }),
  identify: async () => ({ externalId: '1', name: 'one' }),
  scopes: {},
})
const ctx = (baseUrl: string) => buildCtxFromToken(connector, { key: 'k' }, baseUrl)

let hits = 0
let base = ''
const upstream: Server = createServer((req, res) => {
  hits++
  if (req.url === '/redirect') return void res.writeHead(302, { location: 'http://10.0.0.1/internal' }).end()
  res.writeHead(200).end('ok')
})
beforeAll(async () => {
  delete process.env.MINDSPACE_SSRF_ALLOW // verify.sh cli exports the verify instance's; test production's default
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => upstream.close(() => r())))
afterEach(() => {
  delete process.env.MINDSPACE_SSRF_ALLOW
})

describe('SSRF guard', () => {
  test.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', '::a00:1', '::ffff:0:7f00:1', '5f00::1', '3fff::1', 'fe80::1', 'fec0::1', 'fd00:ec2::254', 'fc00::1', 'not-an-ip'])(
    'refuses %s',
    (ip) => expect(() => checkAddress(ip)).toThrow(BlockedAddress),
  )

  test('a public address passes', () => {
    for (const ip of ['93.184.215.14', '8.8.8.8', '2606:4700:4700::1111']) expect(() => checkAddress(ip)).not.toThrow()
  })

  test('a DNS name that resolves to a private address is refused', async () => {
    await expect(checkHost('localhost')).rejects.toThrow(BlockedAddress)
    await expect(checkHost('[::1]')).rejects.toThrow(BlockedAddress)
  })

  test('ctx.fetch refuses private targets before sending anything: literals, names and IPv6 loopback', async () => {
    for (const url of ['http://127.0.0.1:9/x', 'https://169.254.169.254/latest/meta-data/', 'https://10.0.0.1/x', 'http://localhost:9/x', 'http://[::1]:9/x']) {
      await expect(ctx('https://example.invalid').fetch(url)).rejects.toThrow()
    }
    await expect(ctx(base).fetch('/x')).rejects.toThrow() // the loopback upstream itself, unlisted
    expect(hits).toBe(0)
  })

  test('ctx.fetch resolves names through the guard: a name for the live loopback upstream is refused', async () => {
    const port = new URL(base).port
    const err = await ctx(`http://localhost:${port}`).fetch('/x').catch((e: Error) => e)
    expect((err as Error & { cause?: unknown }).cause).toBeInstanceOf(BlockedAddress) // refused, not just unreachable
    expect(hits).toBe(0)
  })

  test('a malformed allowlist entry fails closed instead of opening a range', () => {
    for (const bad of ['127.0.0.1/', '10.0.0.0/x', 'nonsense', '127.0.0.1/33', '0.0.0.0/']) {
      process.env.MINDSPACE_SSRF_ALLOW = bad
      expect(() => checkAddress('10.0.0.1')).toThrow() // '127.0.0.1/' used to parse as /0: all of IPv4
    }
  })

  test('the dev allowlist lets its range through, and nothing else', async () => {
    process.env.MINDSPACE_SSRF_ALLOW = '127.0.0.0/8'
    expect(await (await ctx(base).fetch('/x')).text()).toBe('ok')
    expect(() => checkAddress('10.0.0.1')).toThrow(BlockedAddress)
    expect(() => checkAddress('::1')).toThrow(BlockedAddress)
  })

  test('a redirect to a private address is refused (signed requests follow no redirect)', async () => {
    process.env.MINDSPACE_SSRF_ALLOW = '127.0.0.0/8'
    const before = hits
    await expect(ctx(base).fetch('/redirect')).rejects.toThrow()
    expect(hits).toBe(before + 1) // only the first hop
  })
})
