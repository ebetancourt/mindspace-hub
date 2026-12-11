// The gateway running actions end to end: bearer token → connection under RLS →
// signed ctx → action.run, with idempotency, confirmation, upstream errors and the
// audit log. Reads go to the verify skill's fake upstream through the real connectors;
// writes go to a test-only connector and a local upstream that counts its calls.
// Needs DATABASE_URL, MIGRATION_DATABASE_URL and REDIS_URL.
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createDb, schema } from '@mindspace-hub/db'
import { action, apiKey, defineConnector, UpstreamError, z } from '@mindspace-hub/sdk'
import { and, eq } from 'drizzle-orm'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { FAKE_ETAG, FAKE_UPDATED_AT, startFakeUpstream } from '../../../../.claude/skills/verify-mindspace-hub/fake-upstream.ts'
import type { App, Deps } from '../app.ts'
import { createSecrets } from '../services/secrets.ts'
import { signedInAccount } from '../testing.ts'
import { newToken, sha256 } from './auth.ts'

const url = process.env.DATABASE_URL
const ownerUrl = process.env.MIGRATION_DATABASE_URL
const redisUrl = process.env.REDIS_URL
const PUBLIC_URL = 'http://localhost:5173'

describe.skipIf(!url || !ownerUrl || !redisUrl)('gateway', { timeout: 30_000 }, () => {
  const db = createDb(url!)
  const owner = createDb(ownerUrl!)
  const redis = new Redis(redisUrl!)
  const secrets = createSecrets({ SECRETS_KEY: randomBytes(32).toString('base64'), SECRETS_KEY_VERSION: 1, SECRETS_KEYS_PREVIOUS: new Map() })
  let fake: Awaited<ReturnType<typeof startFakeUpstream>>
  let app: App
  let me: Awaited<ReturnType<typeof signedInAccount>>
  let token: string
  let tokenId: string
  let proxiedPath: typeof import('./gateway.ts').proxiedPath
  const conn = { google: '', todoist: '', karakeep: '', acme: '' }

  // A write upstream that counts calls: POST /things echoes, DELETE /things answers 204, ?fail=<n> answers n
  // (a 429 with Retry-After: 7, 99999 for the thing named "huge", or for the one named "body" Todoist's error_extra.retry_after: 12), ?mode=empty answers 204, ?mode=html an HTML 200, ?mode=slow echoes after 300 ms.
  // For the raw proxy: GET /files/bin answers every byte value, GET /files/echo the headers it got.
  const hits: string[] = []
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
  const acmeUpstream = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`)
    if (req.url === '/files/reset') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': 1000 }).write(bytes)
      return setTimeout(() => req.socket.destroy(), 50) // dies mid-body
    }
    if (req.url === '/files/bin') return res.writeHead(200, { 'content-type': 'application/octet-stream', 'set-cookie': 'up=1', 'x-internal': 'y' }).end(bytes)
    if (req.url?.startsWith('/files/echo')) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url: req.url, headers: req.headers }))
    let body = ''
    req.on('data', (c) => (body += c)).on('end', async () => {
      const q = new URL(req.url!, 'http://x').searchParams
      const fail = Number(q.get('fail') ?? 0)
      const said = JSON.parse(body || '{}').name === 'body'
      if (fail === 429) return res.writeHead(429, { 'content-type': 'application/json', ...(!said && { 'retry-after': JSON.parse(body || '{}').name === 'huge' ? '99999' : '7' }) }).end(JSON.stringify({ error: 'boom', ...(said && { error_extra: { retry_after: 12 } }) }))
      if (fail) return res.writeHead(fail, { 'content-type': 'application/json' }).end('{"error":"boom"}')
      if (req.method === 'DELETE' || q.get('mode') === 'empty') return res.writeHead(204).end()
      if (q.get('mode') === 'html') return res.writeHead(200, { 'content-type': 'text/html' }).end('<html>ok</html>')
      if (q.get('mode') === 'slow') await new Promise((ok) => setTimeout(ok, 300))
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: `thing-${hits.length}`, ...JSON.parse(body || '{}') }))
    })
  })
  const acme = (baseUrl: string) =>
    defineConnector({
      id: 'acme',
      name: 'Acme',
      auth: apiKey({ fields: z.object({ key: z.string() }), header: 'X-Key', format: '{key}' }),
      baseUrl,
      identify: async () => ({ externalId: 'acme', name: 'acme' }),
      scopes: { 'acme:write': 'Write things', 'acme:delete': 'Delete things', 'acme:proxy': 'Raw reads' },
      proxy: { allow: ['GET /files/*'] },
      actions: {
        createThing: action({
          method: 'POST',
          path: '/things',
          scope: 'acme:write',
          input: z.object({ name: z.string(), fail: z.number().optional() }),
          output: z.object({ id: z.string(), name: z.string() }),
          run: (ctx, { name, fail }) => ctx.json(`/things${fail ? `?fail=${fail}` : ''}`, { method: 'POST', body: JSON.stringify({ name }) }),
        }),
        pokeThing: action({
          method: 'POST',
          path: '/poke',
          scope: 'acme:write',
          input: z.object({ mode: z.enum(['empty', 'html', 'slow']) }),
          run: (ctx, { mode }) => ctx.json(`/things?mode=${mode}`, { method: 'POST', body: '{}' }),
        }),
        deleteThing: action({
          method: 'DELETE',
          path: '/things',
          scope: 'acme:delete',
          confirm: true,
          input: z.object({ id: z.string() }),
          run: async (ctx, { id }) => {
            await ctx.fetch(`/things?id=${id}`, { method: 'DELETE' })
            return { deleted: id }
          },
        }),
      },
    })

  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, opts: { body?: object; headers?: Record<string, string>; token?: string | null } = {}) =>
    app.inject({
      method,
      url: path,
      headers: { ...(opts.token !== null && { authorization: `Bearer ${opts.token ?? token}` }), ...opts.headers },
      ...(opts.body && { payload: opts.body }),
    })
  const auditRows = (connectionId: string) => owner.select().from(schema.auditLog).where(eq(schema.auditLog.connectionId, connectionId)).orderBy(schema.auditLog.createdAt)
  const upstreamCalls = async () => (await fetch(`${fake.url}/calls`)).json() as Promise<Record<string, number>>

  beforeAll(async () => {
    fake = await startFakeUpstream()
    await new Promise<void>((ok) => acmeUpstream.listen(0, '127.0.0.1', ok))
    for (const p of ['google', 'todoist']) {
      const P = p.toUpperCase()
      process.env[`MINDSPACE_${P}_CLIENT_ID`] = `fake-${p}-client`
      process.env[`MINDSPACE_${P}_CLIENT_SECRET`] = `fake-${p}-secret`
      process.env[`MINDSPACE_${P}_AUTHORIZE_URL`] = `${fake.url}/${p}/authorize`
      process.env[`MINDSPACE_${P}_TOKEN_URL`] = `${fake.url}/${p}/token`
      process.env[`MINDSPACE_${P}_BASE_URL`] = `${fake.url}/${p}`
    }
    process.env.MINDSPACE_SSRF_ALLOW = '127.0.0.0/8,::1/128' // the fake upstreams are on loopback
    // The registry reads the URL overrides at import, so import after setting them.
    const { buildApp } = await import('../app.ts')
    const { mountConnector, mountProxy } = await import('./gateway.ts')
    proxiedPath = (await import('./gateway.ts')).proxiedPath
    const deps: Deps = { db, redis, secrets, env: { PUBLIC_URL, MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: undefined, MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: undefined } }
    app = await buildApp({}, deps)
    // Holds the reply in onSend past the reset upstream's 50 ms, so its body fails while onSend (the audit) runs.
    app.addHook('onSend', async (req, _reply, payload) => {
      if (req.url.endsWith('/proxy/files/reset')) await new Promise((ok) => setTimeout(ok, 200))
      return payload
    })
    const acmeConnector = acme(`http://127.0.0.1:${(acmeUpstream.address() as AddressInfo).port}`)
    mountConnector(app, deps, acmeConnector)
    mountProxy(app, deps, acmeConnector)
    me = await signedInAccount(owner, 'gateway')
    const web = { 'x-csrf-token': 'c' }
    const cookies = { msh_csrf: 'c', msh_session: me.session }

    // Google, connected through the real OAuth round trip so the fake upstream knows the access token.
    const started = await app.inject({ method: 'POST', url: '/v1/connections', payload: { connectorId: 'google' }, headers: web, cookies })
    const authorize = new URL(started.json().authorizeUrl)
    const consent = await fetch(`${fake.url}/google/consent`, { method: 'POST', body: new URLSearchParams([...authorize.searchParams, ['account', 'ada@example.com'], ['decision', 'allow']]), redirect: 'manual' })
    const back = new URL(consent.headers.get('location')!)
    expect((await app.inject({ url: back.pathname + back.search, cookies })).statusCode).toBe(302)
    // Todoist the same way, for If-Match on its tasks.
    const tdStarted = await app.inject({ method: 'POST', url: '/v1/connections', payload: { connectorId: 'todoist' }, headers: web, cookies })
    const tdAuthorize = new URL(tdStarted.json().authorizeUrl)
    const tdConsent = await fetch(`${fake.url}/todoist/consent`, { method: 'POST', body: new URLSearchParams([...tdAuthorize.searchParams, ['account', 'ada@example.com'], ['decision', 'allow']]), redirect: 'manual' })
    const tdBack = new URL(tdConsent.headers.get('location')!)
    expect((await app.inject({ url: tdBack.pathname + tdBack.search, cookies })).statusCode).toBe(302)
    // Karakeep through API-key connect, so its base URL is the connection's settings.baseUrl.
    const kk = await app.inject({ method: 'POST', url: '/v1/connections', payload: { connectorId: 'karakeep', fields: { apiKey: 'kk-ada' }, instance: `${fake.url}/karakeep` }, headers: web, cookies })
    expect(kk.statusCode).toBe(201)
    const rows = await owner.select().from(schema.connections).where(eq(schema.connections.workspaceId, me.workspaceId))
    conn.google = rows.find((r) => r.connectorId === 'google')!.id
    conn.karakeep = rows.find((r) => r.connectorId === 'karakeep')!.id
    conn.todoist = rows.find((r) => r.connectorId === 'todoist')!.id
    // Acme (not in the registry): seeded as the owner.
    const [a] = await owner.insert(schema.connections).values({ workspaceId: me.workspaceId, connectorId: 'acme', externalAccountId: 'acme', displayName: 'acme' }).returning()
    conn.acme = a!.id
    await owner.insert(schema.credentials).values({ connectionId: a!.id, workspaceId: me.workspaceId, ...secrets.encrypt({ key: 'k' }) })
    // A token for every scope used here (acme's aren't in the catalogue, so it is seeded too).
    token = `msh_${me.workspaceId.replaceAll('-', '')}_${newToken()}`
    const [t] = await owner
      .insert(schema.apiTokens)
      .values({ workspaceId: me.workspaceId, name: 'gateway test', tokenHash: sha256(token), scopes: ['gmail:read', 'calendar:read', 'calendar:write', 'todoist:write', 'karakeep:read', 'acme:write', 'acme:delete', 'acme:proxy'] })
      .returning()
    tokenId = t!.id
  })

  afterAll(async () => {
    await owner.delete(schema.workspaces).where(eq(schema.workspaces.id, me.workspaceId))
    await app.close()
    await fake.close()
    acmeUpstream.close()
    await db.$client.end()
    await owner.$client.end()
    redis.disconnect()
  })

  test('a read action runs against the upstream with the signed credential, and writes an audit row', async () => {
    const res = await call('GET', `/v1/google/${conn.google}/gmail/messages?q=is:unread`)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ messages: [{ id: 'm1', threadId: 't1' }], resultSizeEstimate: 1 })
    const [row] = await auditRows(conn.google)
    expect(row).toMatchObject({ workspaceId: me.workspaceId, tokenId, action: 'google.listMessages', status: 200 })
    expect(row!.latencyMs).toBeGreaterThanOrEqual(0)
    expect(Object.keys(row!)).not.toContain('payload')
  })

  test('an expired Google token is refreshed on the way', async () => {
    await owner.update(schema.credentials).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.credentials.connectionId, conn.google))
    const res = await call('GET', `/v1/google/${conn.google}/calendar/events`)
    expect(res.statusCode).toBe(200)
    expect(res.json().items[0].summary).toBe("ada@example.com's event")
    const [cred] = await owner.select().from(schema.credentials).where(eq(schema.credentials.connectionId, conn.google))
    expect(cred!.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000)
  })

  test("an instance connector's actions use the connection's own base URL", async () => {
    const res = await call('GET', `/v1/karakeep/${conn.karakeep}/bookmarks`)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ bookmarks: [{ id: 'bm-1', title: "ada's bookmark" }], nextCursor: null })
  })

  test('upstream errors keep their status class; a read is retried once on a 5xx, never a 4xx', async () => {
    const before = (await upstreamCalls())['GET /google/gmail/v1/users/me/messages'] ?? 0
    const down = await call('GET', `/v1/google/${conn.google}/gmail/messages?q=fail:503`)
    expect(down.statusCode).toBe(502)
    expect(down.json()).toEqual({ error: 'upstream_error', message: 'The upstream answered 503.', upstreamStatus: 503, retried: true })
    const missing = await call('GET', `/v1/google/${conn.google}/gmail/messages?q=fail:404`)
    expect(missing.statusCode).toBe(404)
    expect(missing.json()).toMatchObject({ error: 'upstream_error', upstreamStatus: 404, retried: false })
    const revoked = await call('GET', `/v1/google/${conn.google}/gmail/messages?q=fail:401`)
    expect(revoked.statusCode).toBe(403) // not 401: that would read as a bad Mindspace token
    expect((await upstreamCalls())['GET /google/gmail/v1/users/me/messages']! - before).toBe(4) // 2 + 1 + 1
  })

  test('If-Match: a stale revision gets 412 and no write reaches Todoist; a replay with the key is the same 412; the current revision writes', async () => {
    const path = `/v1/todoist/${conn.todoist}/tasks`
    const body = { id: 'taskrev', content: 'Changed' }
    const headers = { 'idempotency-key': randomBytes(8).toString('hex'), 'if-match': '2026-01-01T00:00:00.000000Z' }
    const before = await upstreamCalls()
    const stale = await call('PATCH', path, { body, headers })
    expect(stale.statusCode).toBe(412)
    expect(stale.json()).toEqual({ error: 'revision_mismatch', message: 'The item changed since that revision.', revision: FAKE_UPDATED_AT })
    const replay = await call('PATCH', path, { body, headers })
    expect(replay.statusCode).toBe(412)
    expect(replay.headers['idempotent-replayed']).toBe('true')
    expect(replay.json()).toEqual(stale.json())
    const after = await upstreamCalls()
    expect(after['POST /todoist/tasks/taskrev'] ?? 0).toBe(before['POST /todoist/tasks/taskrev'] ?? 0) // no write
    expect(after['GET /todoist/tasks/taskrev']! - (before['GET /todoist/tasks/taskrev'] ?? 0)).toBe(1) // one check; the replay reached nothing
    // The same key with another revision is another request, not a replay.
    expect((await call('PATCH', path, { body, headers: { ...headers, 'if-match': FAKE_UPDATED_AT } })).statusCode).toBe(422)
    const current = await call('PATCH', path, { body, headers: { 'idempotency-key': randomBytes(8).toString('hex'), 'if-match': FAKE_UPDATED_AT } })
    expect(current.statusCode).toBe(200)
    expect(current.json()).toMatchObject({ id: 'taskrev', content: 'Changed', revision: FAKE_UPDATED_AT })
    expect((await upstreamCalls())['POST /todoist/tasks/taskrev']! - (before['POST /todoist/tasks/taskrev'] ?? 0)).toBe(1)
    // No If-Match: an unconditional write, as before.
    expect((await call('PATCH', path, { body, headers: { 'idempotency-key': randomBytes(8).toString('hex') } })).statusCode).toBe(200)
  })

  test("If-Match on a Calendar event uses Google's own If-Match: a stale etag is 412 with the current one", async () => {
    const path = `/v1/google/${conn.google}/calendar/events`
    const stale = await call('PATCH', path, { body: { id: 'evrev', summary: 'x' }, headers: { 'idempotency-key': randomBytes(8).toString('hex'), 'if-match': '"stale"' } })
    expect(stale.statusCode).toBe(412)
    expect(stale.json()).toMatchObject({ error: 'revision_mismatch', revision: FAKE_ETAG })
    const sent = await (await fetch(`${fake.url}/last?call=${encodeURIComponent('PATCH /google/calendar/v3/calendars/primary/events/evrev')}`)).json()
    expect(sent.headerNames).toContain('if-match')
    const ok = await call('PATCH', path, { body: { id: 'evrev', summary: 'x' }, headers: { 'idempotency-key': randomBytes(8).toString('hex'), 'if-match': FAKE_ETAG } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({ id: 'evrev', revision: FAKE_ETAG })
    const read = await call('GET', path)
    expect(read.json().items[0]).toMatchObject({ id: 'e1', revision: FAKE_ETAG })
  })

  test('If-Match to an action without revision support gets 400 before the upstream; a malformed one too', async () => {
    const n = hits.length
    const res = await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 'a' }, headers: { 'idempotency-key': randomBytes(8).toString('hex'), 'if-match': 'r1' } })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: 'revision_not_supported' })
    expect((await call('GET', `/v1/google/${conn.google}/calendar/events`, { headers: { 'if-match': 'r1' } })).json()).toMatchObject({ error: 'revision_not_supported' })
    expect(hits.length).toBe(n)
    for (const value of ['x'.repeat(256), '*', '"a", "b"', 'a b']) {
      const bad = await call('PATCH', `/v1/google/${conn.google}/calendar/events`, { body: { id: 'evbad' }, headers: { 'idempotency-key': randomBytes(8).toString('hex'), 'if-match': value } })
      expect(bad.json()).toMatchObject({ error: 'invalid_request' }) // `*` or a list would let Google write unconditionally
    }
    expect((await upstreamCalls())['PATCH /google/calendar/v3/calendars/primary/events/evbad']).toBeUndefined()
  })

  test('a write without an Idempotency-Key gets 400, and the upstream is not called', async () => {
    const n = hits.length
    const res = await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 'a' } })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: 'idempotency_key_required' })
    expect(hits.length).toBe(n)
  })

  test('a replay returns the stored response without calling the upstream again; another body with the key gets 422', async () => {
    const key = randomBytes(8).toString('hex')
    const headers = { 'idempotency-key': key }
    const first = await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 'once' }, headers })
    expect(first.statusCode).toBe(200)
    const n = hits.length
    const again = await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 'once' }, headers })
    expect(again.statusCode).toBe(200)
    expect(again.json()).toEqual(first.json())
    expect(again.headers['idempotent-replayed']).toBe('true')
    expect(hits.length).toBe(n)
    const other = await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 'twice' }, headers })
    expect(other.statusCode).toBe(422)
    expect(other.json()).toMatchObject({ error: 'idempotency_key_reused' })
    expect(await redis.ttl(`idempotency:${me.workspaceId}:${sha256(key)}`)).toBeGreaterThan(23 * 3600)
  })

  test('a failed write is stored too, and never retried', async () => {
    const n = hits.length
    const headers = { 'idempotency-key': randomBytes(8).toString('hex') }
    const res = await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 'x', fail: 503 }, headers })
    expect(res.statusCode).toBe(502)
    expect(res.json()).toMatchObject({ upstreamStatus: 503, retried: false })
    expect((await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 'x', fail: 503 }, headers })).statusCode).toBe(502)
    expect(hits.length).toBe(n + 1)
  })

  test('an upstream 429 or 401 frees the key, so a retry with it reaches the upstream again', async () => {
    for (const [fail, status, error] of [[429, 503, 'upstream_rate_limited'], [401, 403, 'upstream_error']] as const) {
      const n = hits.length
      const headers = { 'idempotency-key': randomBytes(8).toString('hex') }
      for (let i = 0; i < 2; i++) {
        const res = await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 'x', fail }, headers })
        expect(res.statusCode).toBe(status)
        expect(res.json()).toMatchObject({ error, upstreamStatus: fail, retried: false })
      }
      expect(hits.length).toBe(n + 2)
    }
  })

  test("an upstream 429 is 503 with the upstream's Retry-After (header, else Todoist's body, else 60; at most an hour), and is not retried", async () => {
    const write = (name: string) => call('POST', `/v1/acme/${conn.acme}/things`, { body: { name, fail: 429 }, headers: { 'idempotency-key': randomBytes(8).toString('hex') } })
    const header = await write('x')
    expect(header.statusCode).toBe(503)
    expect(header.headers['retry-after']).toBe('7')
    expect(header.json()).toMatchObject({ error: 'upstream_rate_limited', retryAfter: 7 })
    const body = await write('body')
    expect([body.headers['retry-after'], body.json().retryAfter]).toEqual(['12', 12])
    const huge = await write('huge')
    expect([huge.headers['retry-after'], huge.json().retryAfter]).toEqual(['3600', 3600]) // an hour at most
    // A read is not retried on a 429 either (it is retried once on a 5xx).
    const before = (await upstreamCalls())['GET /google/gmail/v1/users/me/messages'] ?? 0
    const read = await call('GET', `/v1/google/${conn.google}/gmail/messages?q=fail:429`)
    expect(read.statusCode).toBe(503)
    expect(read.json()).toMatchObject({ error: 'upstream_rate_limited', upstreamStatus: 429, retried: false })
    expect(read.headers['retry-after']).toBe('60') // the fake upstream doesn't say
    expect((await upstreamCalls())['GET /google/gmail/v1/users/me/messages']! - before).toBe(1)
  })

  test('a write whose upstream answers 204 succeeds with null; a 200 that is not JSON is 502, stored like any outcome', async () => {
    const empty = await call('POST', `/v1/acme/${conn.acme}/poke`, { body: { mode: 'empty' }, headers: { 'idempotency-key': randomBytes(8).toString('hex') } })
    expect(empty.statusCode).toBe(200)
    expect(empty.body).toBe('null')
    const headers = { 'idempotency-key': randomBytes(8).toString('hex') }
    const html = await call('POST', `/v1/acme/${conn.acme}/poke`, { body: { mode: 'html' }, headers })
    expect(html.statusCode).toBe(502)
    expect(html.json()).toMatchObject({ error: 'upstream_unexpected_response', upstreamStatus: 200, retried: false })
    const n = hits.length
    expect((await call('POST', `/v1/acme/${conn.acme}/poke`, { body: { mode: 'html' }, headers })).headers['idempotent-replayed']).toBe('true')
    expect(hits.length).toBe(n)
  })

  test('a second request with the key while the first still runs gets 409; the upstream is called once', async () => {
    const n = hits.length
    const headers = { 'idempotency-key': randomBytes(8).toString('hex') }
    const opts = { body: { mode: 'slow' }, headers }
    const [a, b] = await Promise.all([call('POST', `/v1/acme/${conn.acme}/poke`, opts), new Promise((ok) => setTimeout(ok, 50)).then(() => call('POST', `/v1/acme/${conn.acme}/poke`, opts))])
    expect([a.statusCode, b.statusCode]).toEqual([200, 409])
    expect(b.json()).toMatchObject({ error: 'idempotency_in_progress' })
    expect(hits.length).toBe(n + 1)
  })

  test('invalid input gets the envelope, with a machine code', async () => {
    const res = await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 42 }, headers: { 'idempotency-key': 'k' } })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: 'invalid_request' })
  })

  test('a confirm action without Confirm: true gets 400; with it, it runs', async () => {
    const n = hits.length
    const body = { id: 'thing-1' }
    const unconfirmed = await call('DELETE', `/v1/acme/${conn.acme}/things`, { body, headers: { 'idempotency-key': randomBytes(8).toString('hex') } })
    expect(unconfirmed.statusCode).toBe(400)
    expect(unconfirmed.json()).toMatchObject({ error: 'confirmation_required' })
    expect(hits.length).toBe(n)
    const confirmed = await call('DELETE', `/v1/acme/${conn.acme}/things`, { body, headers: { 'idempotency-key': randomBytes(8).toString('hex'), confirm: 'true' } })
    expect(confirmed.statusCode).toBe(200)
    expect(confirmed.json()).toEqual({ deleted: 'thing-1' })
    expect(hits.at(-1)).toBe('DELETE /things?id=thing-1')
  })

  test('every call that reached its connection has one audit row', async () => {
    const before = (await auditRows(conn.acme)).length
    await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 'a' } }) // 400
    await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 'b' }, headers: { 'idempotency-key': randomBytes(8).toString('hex') } }) // 200
    const rows = (await auditRows(conn.acme)).slice(before)
    expect(rows.map((r) => [r.action, r.status, r.tokenId])).toEqual([
      ['acme.createThing', 400, tokenId],
      ['acme.createThing', 200, tokenId],
    ])
  })

  test('a write with no token gets 401 from the bearer check, not 403 from CSRF', async () => {
    const res = await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 'a' }, token: null })
    expect(res.statusCode).toBe(401)
    expect(res.json()).toEqual({ error: 'unauthenticated' })
  })

  test('a connection that needs reconnecting, or is disabled, gets 409 without calling the upstream', async () => {
    const n = hits.length
    for (const status of ['needs_reconnect', 'disabled'] as const) {
      await owner.update(schema.connections).set({ status, lastError: 'refresh token rejected' }).where(eq(schema.connections.id, conn.acme))
      const res = await call('POST', `/v1/acme/${conn.acme}/things`, { body: { name: 'a' }, headers: { 'idempotency-key': randomBytes(8).toString('hex') } })
      expect(res.statusCode).toBe(409)
      expect(res.json().error).toBe(status)
    }
    await owner.update(schema.connections).set({ status: 'active', lastError: null }).where(and(eq(schema.connections.id, conn.acme)))
    expect(hits.length).toBe(n)
  })

  describe('raw proxy', () => {
    const proxy = (path: string, opts: Parameters<typeof call>[2] & { method?: 'GET' | 'POST' | 'DELETE' } = {}) => call(opts.method ?? 'GET', `/v1/acme/${conn.acme}/proxy${path}`, opts)

    test('a path, method or traversal outside proxy.allow gets 403 without calling the upstream', async () => {
      const n = hits.length
      for (const [method, path] of [
        ['GET', '/things'],
        ['GET', '/files/a/b'],
        ['GET', '/files/%2e%2e'],
        ['GET', '/files/..%2Fthings'],
        ['GET', '/files//x'],
        ['POST', '/files/bin'],
        ['DELETE', '/files/bin'],
      ] as const) {
        const res = await proxy(path, { method, ...(method === 'POST' && { body: {} }) })
        expect([method, path, res.statusCode, res.json().error]).toEqual([method, path, 403, 'proxy_path_not_allowed'])
      }
      expect(hits.length).toBe(n)
    })

    test("the client's Authorization and Cookie are dropped; the upstream gets the connection's credential", async () => {
      const res = await proxy('/files/echo?x=1', { headers: { cookie: 'msh_session=s', 'x-key': 'forged', accept: 'application/json', 'x-forwarded-for': '1.2.3.4' } })
      expect(res.statusCode).toBe(200)
      const { url, headers } = res.json()
      expect(url).toBe('/files/echo?x=1')
      expect(headers['x-key']).toBe('k') // signed by the server, not the client's
      expect(headers.accept).toBe('application/json')
      for (const h of ['authorization', 'cookie', 'x-forwarded-for']) expect(headers).not.toHaveProperty(h)
    })

    test('a binary body passes through byte for byte, without the upstream’s Set-Cookie, and is audited', async () => {
      const res = await proxy('/files/bin')
      expect(res.statusCode).toBe(200)
      expect(res.rawPayload.equals(bytes)).toBe(true)
      expect(res.headers['content-type']).toBe('application/octet-stream')
      expect(res.headers['set-cookie']).toBeUndefined()
      expect(res.headers['x-internal']).toBeUndefined()
      expect((await auditRows(conn.acme)).at(-1)).toMatchObject({ action: 'acme.proxy', status: 200, tokenId })
    })

    test('a path is only proxied if it is exactly what will be sent (no #, dot segments, encoded slashes) under the route', () => {
      const prefix = `/v1/acme/${conn.acme}/proxy`
      expect(proxiedPath(`${prefix}/files/f1?alt=media`, prefix)).toEqual({ path: '/files/f1', query: '?alt=media' })
      // Inject and Bruno normalise these away; a raw socket sends them as is.
      for (const bad of ['/files/x#/y', '/files/./x', '/files/%2e%2e', '/files/a%2fb', '/files/a\\b', '/files//x', '/files/a b'])
        expect([bad, proxiedPath(prefix + bad, prefix)]).toEqual([bad, undefined])
      expect(proxiedPath(`/v1/acme/${conn.acme}/%70roxy/proxy/files/f1`, prefix)).toBeUndefined()
    })

    test('an upstream that dies mid-body while the audit runs: an enveloped 500, one audit row, the server stays up', async () => {
      const before = (await auditRows(conn.acme)).length
      const reset = await proxy('/files/reset')
      expect([reset.statusCode, reset.json().error]).toEqual([500, 'internal'])
      expect((await auditRows(conn.acme)).length).toBe(before + 1)
      const res = await proxy('/files/bin')
      expect(res.statusCode).toBe(200)
      expect(res.headers['x-content-type-options']).toBe('nosniff')
      expect(res.headers['content-security-policy']).toBe('sandbox')
      expect(res.headers['cache-control']).toBe('no-store')
    })

    test('an upstream error passes through, a 401 as 403', async () => {
      expect((await proxy('/files/x?fail=404')).statusCode).toBe(404)
      expect((await proxy('/files/x?fail=401')).statusCode).toBe(403)
      expect((await proxy('/files/x?fail=503')).statusCode).toBe(503)
    })
  })
})

test("the proxies don't log an upstream's own answer (an UpstreamError) as an error", async () => {
  const { unexpected } = await import('./gateway.ts')
  expect(unexpected(new UpstreamError(999, 'test: GET / returned 999'))).toBe(false) // what ctx.fetch throws behind a query-string key
  expect(unexpected(new Error('a bug'))).toBe(true)
})
