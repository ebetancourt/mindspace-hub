// SSRF guard for every signed (OAuth and API-key) upstream request (ctx.fetch) and for an instance
// URL a person types in. A host must resolve only to public addresses: private,
// loopback, link-local (cloud metadata), CGNAT, multicast and reserved ranges are
// refused, for IPv4, IPv6 and IPv4-mapped IPv6. The connection uses the address
// that was checked (the check is the socket's own DNS lookup), so a second
// resolution can't swap in a private one. ctx.fetch never follows redirects.
//
// MINDSPACE_SSRF_ALLOW (comma-separated CIDRs, e.g. 127.0.0.0/8) lets a dev or
// verify instance reach its fake upstream on loopback. Production leaves it unset.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { Agent } from 'undici'

const blocked = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata (169.254.169.254)
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const)
  blocked.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [
  ['::', 96], // unspecified, and IPv4-compatible (::10.0.0.1)
  ['::1', 128],
  ['::ffff:0:0:0', 96], // IPv4-translated (SIIT)
  ['64:ff9b::', 96], // NAT64 can reach private IPv4
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4 can embed private IPv4
  ['3fff::', 20], // documentation
  ['5f00::', 16], // segment routing
  ['fc00::', 7], // unique local, incl. AWS's fd00:ec2::254
  ['fe80::', 10],
  ['fec0::', 10], // deprecated site-local
  ['ff00::', 8],
] as const)
  blocked.addSubnet(net, bits, 'ipv6')
// BlockList also matches IPv4-mapped IPv6 (::ffff:10.0.0.1) against the IPv4 rules.

function allowlist() {
  const allow = new BlockList()
  for (const cidr of (process.env.MINDSPACE_SSRF_ALLOW ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [net = '', bits, extra] = cidr.split('/')
    const type = isIP(net) === 6 ? 'ipv6' : 'ipv4'
    const prefix = bits === undefined ? (type === 'ipv6' ? 128 : 32) : /^\d+$/.test(bits) ? Number(bits) : NaN
    // A typo must not open a range ('127.0.0.1/' would be /0): a bad entry throws, so a private address stays refused.
    if (!isIP(net) || extra !== undefined || !(prefix >= 0 && prefix <= (type === 'ipv6' ? 128 : 32))) throw new Error(`MINDSPACE_SSRF_ALLOW: bad entry "${cidr}"`)
    allow.addSubnet(net, prefix, type)
  }
  return allow
}

export class BlockedAddress extends Error {}

/** Throws unless `address` is public (or on the dev allowlist). */
export function checkAddress(address: string) {
  if (!isIP(address)) throw new BlockedAddress(`not an IP address (${address})`)
  const type = isIP(address) === 6 ? 'ipv6' : 'ipv4'
  if (blocked.check(address, type) && !allowlist().check(address, type)) throw new BlockedAddress(`refusing a private or reserved address (${address})`)
}

/** URL.hostname keeps IPv6 brackets. */
const bare = (hostname: string) => hostname.replace(/^\[(.*)\]$/, '$1')

const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses: LookupAddress[]) => {
    if (err) return callback(err, '', 4)
    try {
      for (const a of addresses) checkAddress(a.address) // every answer, so none is a way round
    } catch (e) {
      return callback(e as Error, '', 4)
    }
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses)
    callback(null, addresses[0]!.address, addresses[0]!.family)
  })
}

/** For fetch's `dispatcher`: every hostname it resolves goes through the check. An IP
 * literal never reaches DNS, so callers must run checkUrl() first, as ctx.fetch does. */
export const guardedDispatcher = new Agent({ connect: { lookup: guardedLookup } })

/** Before a request: an IP literal never reaches the DNS lookup, so check it here. */
export function checkUrl(url: URL) {
  const host = bare(url.hostname)
  if (isIP(host)) checkAddress(host)
}

/** For an address a person typed in: resolve it now and refuse it if any answer is private. */
export async function checkHost(hostname: string) {
  const host = bare(hostname)
  if (isIP(host)) return checkAddress(host)
  await new Promise<void>((ok, fail) => guardedLookup(host, { all: true }, (err) => (err ? fail(err) : ok())))
}

/** fetch for a URL an upstream handed us (MCP discovery, registration and token endpoints): https (or http to
 * loopback, which only the dev allowlist lets through), the guard, no redirects, 10 seconds. */
export async function guardedFetch(url: URL, init?: RequestInit) {
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new BlockedAddress(`refusing ${url.protocol}//${url.host}`)
  checkUrl(url)
  return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000), dispatcher: guardedDispatcher } as RequestInit)
}
