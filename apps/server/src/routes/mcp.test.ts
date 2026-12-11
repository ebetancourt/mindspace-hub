// The hub's MCP server (POST /mcp) against the verify skill's fake upstream: the tool list follows the
// token's scopes and connection allowlist, and tool calls keep the gateway's scope, allowlist, Confirm and
// Idempotency-Key rules. Needs DATABASE_URL, MIGRATION_DATABASE_URL and REDIS_URL.
import { randomBytes } from 'node:crypto'
import { createDb, schema } from '@mindspace-hub/db'
import { eq } from 'drizzle-orm'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { FAKE_ETAG, startFakeUpstream } from '../../../../.claude/skills/verify-mindspace-hub/fake-upstream.ts'
import type { App, Deps } from '../app.ts'
import { createSecrets } from '../services/secrets.ts'
import { signedInAccount } from '../testing.ts'
import { newToken, sha256 } from './auth.ts'

const url = process.env.DATABASE_URL
const ownerUrl = process.env.MIGRATION_DATABASE_URL
const redisUrl = process.env.REDIS_URL

describe.skipIf(!url || !ownerUrl || !redisUrl)('mcp', { timeout: 30_000 }, () => {
  const db = createDb(url!)
  const owner = createDb(ownerUrl!)
  const redis = new Redis(redisUrl!)
  const secrets = createSecrets({ SECRETS_KEY: randomBytes(32).toString('base64'), SECRETS_KEY_VERSION: 1, SECRETS_KEYS_PREVIOUS: new Map() })
  let fake: Awaited<ReturnType<typeof startFakeUpstream>>
  let app: App
  let me: Awaited<ReturnType<typeof signedInAccount>>
  const conn = { work: '', personal: '', karakeep: '' }

  const tokenWith = async (scopes: string[], connectionIds?: string[]) => {
    const t = `msh_${me.workspaceId.replaceAll('-', '')}_${newToken()}`
    await owner.insert(schema.apiTokens).values({ workspaceId: me.workspaceId, name: 'mcp test', tokenHash: sha256(t), scopes, connectionIds })
    return t
  }
  let n = 0
  const rpc = (token: string | null, method: string, params?: object) =>
    app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { accept: 'application/json, text/event-stream', ...(token && { authorization: `Bearer ${token}` }) },
      payload: { jsonrpc: '2.0', id: ++n, method, ...(params && { params }) },
    })
  const tools = async (token: string) => (await rpc(token, 'tools/list')).json().result.tools as { name: string; inputSchema: { properties: { connectionId: { enum: string[] } }; required: string[] } }[]
  const callTool = async (token: string, name: string, args: object) => {
    const r = (await rpc(token, 'tools/call', { name, arguments: args })).json().result as { content: { text: string }[]; isError?: boolean }
    return { isError: !!r.isError, body: JSON.parse(r.content[0]!.text) }
  }
  const upstreamCalls = async () => (await fetch(`${fake.url}/calls`)).json() as Promise<Record<string, number>>

  beforeAll(async () => {
    fake = await startFakeUpstream()
    process.env.MINDSPACE_GOOGLE_CLIENT_ID = 'fake-google-client'
    process.env.MINDSPACE_GOOGLE_CLIENT_SECRET = 'fake-google-secret'
    process.env.MINDSPACE_GOOGLE_AUTHORIZE_URL = `${fake.url}/google/authorize`
    process.env.MINDSPACE_GOOGLE_TOKEN_URL = `${fake.url}/google/token`
    process.env.MINDSPACE_GOOGLE_BASE_URL = `${fake.url}/google`
    process.env.MINDSPACE_SSRF_ALLOW = '127.0.0.0/8,::1/128'
    const { buildApp } = await import('../app.ts') // the registry reads the URL overrides at import
    const deps: Deps = { db, redis, secrets, env: { PUBLIC_URL: 'http://localhost:5173', MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: undefined, MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: undefined } }
    app = await buildApp({}, deps)
    me = await signedInAccount(owner, 'mcp')
    const web = { 'x-csrf-token': 'c' }
    const cookies = { msh_csrf: 'c', msh_session: me.session }
    // Two Google accounts through the OAuth round trip, so the fake upstream knows their access tokens.
    for (const account of ['work@example.com', 'personal@example.com']) {
      const started = await app.inject({ method: 'POST', url: '/v1/connections', payload: { connectorId: 'google' }, headers: web, cookies })
      const authorize = new URL(started.json().authorizeUrl)
      const consent = await fetch(`${fake.url}/google/consent`, { method: 'POST', body: new URLSearchParams([...authorize.searchParams, ['account', account], ['decision', 'allow']]), redirect: 'manual' })
      const back = new URL(consent.headers.get('location')!)
      expect((await app.inject({ url: back.pathname + back.search, cookies })).statusCode).toBe(302)
    }
    const rows = await owner.select().from(schema.connections).where(eq(schema.connections.workspaceId, me.workspaceId))
    conn.work = rows.find((r) => r.displayName === 'work@example.com')!.id
    conn.personal = rows.find((r) => r.displayName === 'personal@example.com')!.id
    await owner.update(schema.connections).set({ label: 'Work' }).where(eq(schema.connections.id, conn.work))
    const [kk] = await owner.insert(schema.connections).values({ workspaceId: me.workspaceId, connectorId: 'karakeep', externalAccountId: 'kk', displayName: 'kk' }).returning()
    conn.karakeep = kk!.id
  })

  afterAll(async () => {
    await owner.delete(schema.workspaces).where(eq(schema.workspaces.id, me.workspaceId))
    await app.close()
    await fake.close()
    await db.$client.end()
    await owner.$client.end()
    redis.disconnect()
  })

  test('initialize, ping, notifications, unknown methods; no token is 401; GET is 405', async () => {
    const token = await tokenWith(['gmail:read'])
    const init = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    expect(init.statusCode).toBe(200)
    expect(init.json().result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mindspace-hub' } })
    expect((await rpc(token, 'initialize', { protocolVersion: '1999-01-01' })).json().result.protocolVersion).toBe('2025-11-25')
    expect((await rpc(token, 'ping')).json()).toEqual({ jsonrpc: '2.0', id: n, result: {} })
    const note = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', method: 'notifications/initialized' } })
    expect([note.statusCode, note.body]).toEqual([202, ''])
    expect((await rpc(token, 'resources/list')).json().error.code).toBe(-32601)
    const bad = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: '{nope' })
    expect([bad.statusCode, bad.json().error.code]).toEqual([400, -32700])
    const text = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/xml' }, payload: '<x/>' })
    expect([text.statusCode, text.json().error.code]).toEqual([415, -32600])
    expect((await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] })).json().error.code).toBe(-32600)
    const none = await rpc(null, 'tools/list')
    expect([none.statusCode, none.headers['www-authenticate']]).toEqual([401, 'Bearer'])
    expect((await app.inject({ method: 'GET', url: '/mcp', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(405)
  })

  test("the tool list holds exactly the actions the token's scopes allow", async () => {
    const names = (await tools(await tokenWith(['gmail:read', 'calendar:delete']))).map((t) => t.name)
    expect(names).toEqual(['google.listMessages', 'google.deleteEvent'])
    const all = (await tools(await tokenWith(['gmail:read', 'gmail:write', 'calendar:read', 'calendar:write', 'calendar:delete', 'drive:read', 'drive:write', 'karakeep:read']))).map((t) => t.name)
    expect(all).toContain('karakeep.listBookmarks')
    expect(all.filter((n) => n.startsWith('google.'))).toHaveLength(11)
    expect(await tools(await tokenWith(['google:proxy']))).toEqual([]) // proxy is not an action
  })

  test('the tool list follows the connection allowlist: only allowed accounts, and no tools for a connector with none', async () => {
    const both = await tools(await tokenWith(['gmail:read', 'karakeep:read']))
    expect(both.find((t) => t.name === 'google.listMessages')!.inputSchema.properties.connectionId.enum.sort()).toEqual([conn.work, conn.personal].sort())
    const one = await tools(await tokenWith(['gmail:read', 'karakeep:read'], [conn.work]))
    expect(one.map((t) => t.name)).toEqual(['google.listMessages']) // karakeep's only connection is not allowed
    expect(one[0]!.inputSchema.properties.connectionId).toMatchObject({ enum: [conn.work], description: expect.stringContaining(`${conn.work} is Work (work@example.com)`) })
  })

  test('a read tool runs through the gateway with the connection’s credential, and is audited', async () => {
    const token = await tokenWith(['gmail:read'])
    const res = await callTool(token, 'google.listMessages', { connectionId: conn.work, input: { q: 'is:unread' } })
    expect(res).toEqual({ isError: false, body: { messages: [{ id: 'm1', threadId: 't1' }], resultSizeEstimate: 1 } })
    const audit = await owner.select().from(schema.auditLog).where(eq(schema.auditLog.connectionId, conn.work))
    expect(audit.at(-1)).toMatchObject({ action: 'google.listMessages', status: 200 })
  })

  test('scope and allowlist hold on tools/call too, whatever the list showed', async () => {
    const narrow = await tokenWith(['gmail:read'], [conn.work])
    expect(await callTool(narrow, 'google.listEvents', { connectionId: conn.work })).toEqual({ isError: true, body: { error: 'insufficient_scope' } })
    expect(await callTool(narrow, 'google.listMessages', { connectionId: conn.personal })).toEqual({ isError: true, body: { error: 'not_found' } })
    // A connectionId can't steer the injected path: it must be a UUID.
    for (const connectionId of ['../../tokens', `${conn.work}/../x`]) expect((await callTool(narrow, 'google.listMessages', { connectionId })).body.error).toBe('invalid_request')
    // An argument outside `input` is refused, not dropped (the call would otherwise run unfiltered).
    expect((await callTool(narrow, 'google.listMessages', { connectionId: conn.work, q: 'is:unread' })).body.error).toBe('invalid_request')
    for (const name of ['google.nope', 'google.constructor', 'google.__proto__', 'nope', 42, { toString: 'x' }]) expect((await rpc(narrow, 'tools/call', { name, arguments: {} })).json().error.code).toBe(-32602)
  })

  test('a delete without confirm is refused before the upstream; without an idempotencyKey too; with both it runs once', async () => {
    const token = await tokenWith(['calendar:delete'])
    const key = 'DELETE /google/calendar/v3/calendars/primary/events/ev9'
    const before = (await upstreamCalls())[key] ?? 0
    const args = { connectionId: conn.work, input: { id: 'ev9' } }
    expect(await callTool(token, 'google.deleteEvent', { ...args, idempotencyKey: randomBytes(8).toString('hex') })).toMatchObject({ isError: true, body: { error: 'confirmation_required' } })
    expect(await callTool(token, 'google.deleteEvent', { ...args, confirm: false, idempotencyKey: randomBytes(8).toString('hex') })).toMatchObject({ isError: true, body: { error: 'confirmation_required' } })
    expect(await callTool(token, 'google.deleteEvent', { ...args, confirm: true })).toMatchObject({ isError: true, body: { error: 'idempotency_key_required' } })
    expect((await upstreamCalls())[key] ?? 0).toBe(before)
    const idempotencyKey = randomBytes(8).toString('hex')
    const done = await callTool(token, 'google.deleteEvent', { ...args, confirm: true, idempotencyKey })
    expect(done).toEqual({ isError: false, body: { id: 'ev9', deleted: true } })
    expect(await callTool(token, 'google.deleteEvent', { ...args, confirm: true, idempotencyKey })).toEqual(done) // a retry replays
    expect(await callTool(token, 'google.deleteEvent', { connectionId: conn.work, input: { id: 'ev8' }, confirm: true, idempotencyKey })).toMatchObject({ isError: true, body: { error: 'idempotency_key_reused' } })
    expect((await upstreamCalls())[key]).toBe(before + 1)
  })

  test('expectedRevision is the If-Match header: listed only on revision actions, a stale one is refused, the current one runs', async () => {
    const token = await tokenWith(['calendar:delete', 'gmail:read'])
    const list = await tools(token)
    expect(list.find((t) => t.name === 'google.deleteEvent')!.inputSchema.properties).toHaveProperty('expectedRevision')
    expect(list.find((t) => t.name === 'google.listMessages')!.inputSchema.properties).not.toHaveProperty('expectedRevision')
    const args = { connectionId: conn.work, input: { id: 'evrev' }, confirm: true }
    const stale = await callTool(token, 'google.deleteEvent', { ...args, idempotencyKey: randomBytes(8).toString('hex'), expectedRevision: '"stale"' })
    expect(stale).toMatchObject({ isError: true, body: { error: 'revision_mismatch', revision: FAKE_ETAG } })
    const sent = await (await fetch(`${fake.url}/last?call=${encodeURIComponent('DELETE /google/calendar/v3/calendars/primary/events/evrev')}`)).json()
    expect(sent.headerNames).toContain('if-match') // Google's own conditional delete refused it
    const ok = await callTool(token, 'google.deleteEvent', { ...args, idempotencyKey: randomBytes(8).toString('hex'), expectedRevision: FAKE_ETAG })
    expect(ok).toEqual({ isError: false, body: { id: 'evrev', deleted: true } })
    // Misplaced inside input, it is refused rather than dropped (which would delete unconditionally).
    const before = (await upstreamCalls())['DELETE /google/calendar/v3/calendars/primary/events/evnested'] ?? 0
    const nested = await callTool(token, 'google.deleteEvent', { connectionId: conn.work, input: { id: 'evnested', expectedRevision: '"stale"' }, confirm: true, idempotencyKey: randomBytes(8).toString('hex') })
    expect(nested).toMatchObject({ isError: true, body: { error: 'invalid_request' } })
    const asRevision = await callTool(token, 'google.deleteEvent', { connectionId: conn.work, input: { id: 'evnested', revision: '"stale"' }, confirm: true, idempotencyKey: randomBytes(8).toString('hex') })
    expect(asRevision).toMatchObject({ isError: true, body: { error: 'invalid_request' } })
    // A space-only one would reach Google as an empty If-Match, which a server may read as none.
    const blank = await callTool(token, 'google.deleteEvent', { ...args, idempotencyKey: randomBytes(8).toString('hex'), expectedRevision: ' ' })
    expect(blank).toMatchObject({ isError: true, body: { error: 'invalid_request' } })
    expect((await upstreamCalls())['DELETE /google/calendar/v3/calendars/primary/events/evnested'] ?? 0).toBe(before)
    const read = await callTool(token, 'google.listMessages', { connectionId: conn.work, expectedRevision: 'x' })
    expect(read).toMatchObject({ isError: true, body: { error: 'revision_not_supported' } })
  })
})
