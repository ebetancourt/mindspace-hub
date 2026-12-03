// OAuth and API-key connect against the verify skill's fake upstream
// (authorization server and API), the real database (app role) and Redis. Needs DATABASE_URL,
// MIGRATION_DATABASE_URL and REDIS_URL.
import { randomBytes } from 'node:crypto'
import { createDb, schema } from '@mindspace-hub/db'
import { and, eq } from 'drizzle-orm'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { fakeAccountId, startFakeUpstream } from '../../../../.claude/skills/verify-mindspace-hub/fake-upstream.ts'
import type { App } from '../app.ts'
import { createSecrets } from '../services/secrets.ts'
import { signedInAccount, testQueue } from '../testing.ts'

const url = process.env.DATABASE_URL
const ownerUrl = process.env.MIGRATION_DATABASE_URL
const redisUrl = process.env.REDIS_URL
const PUBLIC_URL = 'http://localhost:5173'

describe.skipIf(!url || !ownerUrl || !redisUrl)('connect', { timeout: 30_000 }, () => {
  const db = createDb(url!)
  const owner = createDb(ownerUrl!)
  const redis = new Redis(redisUrl!)
  const secrets = createSecrets({ SECRETS_KEY: randomBytes(32).toString('base64'), SECRETS_KEY_VERSION: 1, SECRETS_KEYS_PREVIOUS: new Map() })
  let fake: Awaited<ReturnType<typeof startFakeUpstream>>
  let app: App
  let me: Awaited<ReturnType<typeof signedInAccount>>
  const csrf = 'csrf-token'

  const inject = (opts: { method?: 'GET' | 'POST'; url: string; payload?: object; session?: string }) =>
    app.inject({
      method: opts.method ?? 'GET',
      url: opts.url,
      headers: { 'x-csrf-token': csrf },
      cookies: { msh_csrf: csrf, msh_session: opts.session ?? me.session },
      ...(opts.payload && { payload: opts.payload }),
    })

  /** Start a connect; returns the authorize URL the browser would be sent to. */
  async function start(connectorId: string, session?: string) {
    const res = await inject({ method: 'POST', url: '/v1/connections', payload: { connectorId }, session })
    expect(res.statusCode).toBe(200)
    return new URL(res.json().authorizeUrl)
  }

  /** The person picks an account and answers at the fake upstream; returns where the provider redirects (our callback). */
  async function consent(authorize: URL, account: string, decision = 'allow') {
    const form = new URLSearchParams([...authorize.searchParams, ['account', account], ['decision', decision]])
    const provider = authorize.pathname.split('/')[1]
    const res = await fetch(`${fake.url}/${provider}/consent`, { method: 'POST', body: form, redirect: 'manual' })
    const back = new URL(res.headers.get('location')!)
    expect(back.origin + back.pathname).toBe(`${PUBLIC_URL}/v1/oauth/callback`)
    return back.pathname + back.search
  }

  /** The whole round trip; returns the app's final redirect. */
  async function connect(connectorId: string, account: string) {
    const res = await inject({ url: await consent(await start(connectorId), account) })
    expect(res.statusCode).toBe(302)
    return res.headers.location
  }

  const syncQueue = testQueue(redis)
  const rows = () => owner.select().from(schema.connections).where(eq(schema.connections.workspaceId, me.workspaceId))

  beforeAll(async () => {
    fake = await startFakeUpstream()
    for (const p of ['google', 'todoist']) {
      const P = p.toUpperCase()
      process.env[`MINDSPACE_${P}_CLIENT_ID`] = `fake-${p}-client`
      process.env[`MINDSPACE_${P}_CLIENT_SECRET`] = `fake-${p}-secret`
      process.env[`MINDSPACE_${P}_AUTHORIZE_URL`] = `${fake.url}/${p}/authorize`
      process.env[`MINDSPACE_${P}_TOKEN_URL`] = `${fake.url}/${p}/token`
      process.env[`MINDSPACE_${P}_BASE_URL`] = `${fake.url}/${p}`
    }
    process.env.MINDSPACE_SSRF_ALLOW = '127.0.0.0/8,::1/128' // the fake upstream is on loopback
    // The registry reads the URL overrides at import, so import after setting them.
    const { buildApp } = await import('../app.ts')
    app = await buildApp({}, { db, redis, secrets, syncQueue, env: { PUBLIC_URL, MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: undefined, MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: undefined } })
    me = await signedInAccount(owner, 'connect')
  })

  // One user makes far more connects here than the 20 a minute a person gets.
  beforeEach(() => redis.del(`ratelimit:connect:user:${me.userId}`))

  afterAll(async () => {
    await owner.delete(schema.workspaces).where(eq(schema.workspaces.id, me.workspaceId))
    await app.close()
    await syncQueue.drop()
    await fake.close()
    await db.$client.end()
    await owner.$client.end()
    redis.disconnect()
  })

  test('the authorize URL carries state, PKCE, the scopes and Google’s prompt; the state waits in Redis for 10 minutes', async () => {
    const google = await start('google')
    const q = google.searchParams
    expect(google.origin + google.pathname).toBe(`${fake.url}/google/authorize`)
    expect(q.get('client_id')).toBe('fake-google-client')
    expect(q.get('redirect_uri')).toBe(`${PUBLIC_URL}/v1/oauth/callback`)
    expect(q.get('response_type')).toBe('code')
    expect(q.get('scope')!.split(' ')).toContain('https://www.googleapis.com/auth/gmail.modify')
    expect(q.get('code_challenge_method')).toBe('S256')
    expect(q.get('code_challenge')).toMatch(/^[\w-]{43}$/)
    expect(q.get('prompt')).toBe('consent select_account')
    expect(q.get('access_type')).toBe('offline')
    const ttl = await redis.ttl(`oauth:${q.get('state')}`)
    expect(ttl).toBeGreaterThan(590)
    expect(ttl).toBeLessThanOrEqual(600)
    expect(await redis.get(`oauth:${q.get('state')}`)).not.toMatch(/fake-google-secret/)

    const todoist = (await start('todoist')).searchParams
    expect(todoist.get('scope')).toBe('data:read_write,data:delete,project:delete')
    expect(todoist.get('code_challenge')).toBeNull() // pkce: false
  })

  test('unknown connectors and signed-out starts are refused', async () => {
    expect((await inject({ method: 'POST', url: '/v1/connections', payload: { connectorId: 'nope' } })).json()).toEqual({ error: 'unknown_connector' })
    expect((await inject({ method: 'POST', url: '/v1/connections', payload: { connectorId: 'google' }, session: 'nobody' })).statusCode).toBe(401)
  })

  test('connecting stores the encrypted credential; a second account adds a row; reconnecting updates the first', async () => {
    expect(await connect('google', 'ada@example.com')).toBe('/?connected=google')
    let all = await rows()
    expect(all).toEqual([expect.objectContaining({ connectorId: 'google', externalAccountId: fakeAccountId('ada@example.com'), displayName: 'ada@example.com', status: 'active' })])
    const ada = all[0]!
    const [cred] = await owner.select().from(schema.credentials).where(eq(schema.credentials.connectionId, ada.id))
    expect(cred!.ciphertext).not.toMatch(/rt-ada/)
    expect(secrets.decrypt(cred!)).toEqual({ accessToken: expect.stringMatching(/^at-/), refreshToken: 'rt-ada@example.com' })
    expect(cred!.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 3500_000)
    // Sync is scheduled: one job scheduler per Google stream (features/sync.md).
    const scheduled = (await syncQueue.getJobSchedulers()).map((s) => s.key)
    expect(scheduled.sort()).toEqual(['calendar', 'drive', 'gmail'].map((stream) => `${ada.id}:${stream}`)) // schedulerId(); importing jobs/sync.ts here would load the registry too early

    expect(await connect('google', 'bob@example.com')).toBe('/?connected=google')
    expect((await rows()).map((r) => r.displayName).sort()).toEqual(['ada@example.com', 'bob@example.com'])

    await owner.update(schema.connections).set({ status: 'needs_reconnect', lastError: 'refresh token rejected', label: 'Work' }).where(eq(schema.connections.id, ada.id))
    expect(await connect('google', 'ada@example.com')).toBe('/?connected=google')
    all = await rows()
    expect(all).toHaveLength(2)
    expect(all.find((r) => r.id === ada.id)).toMatchObject({ status: 'active', lastError: null, label: 'Work' }) // same row, label kept
    const [again] = await owner.select().from(schema.credentials).where(eq(schema.credentials.connectionId, ada.id))
    expect(secrets.decrypt(again!)).not.toEqual(secrets.decrypt(cred!)) // the new access token

    // Another connector for the same email is its own connection; Todoist tokens never expire.
    expect(await connect('todoist', 'ada@example.com')).toBe('/?connected=todoist')
    const [todoist] = await owner.select().from(schema.connections).where(and(eq(schema.connections.workspaceId, me.workspaceId), eq(schema.connections.connectorId, 'todoist')))
    const [todoistCred] = await owner.select().from(schema.credentials).where(eq(schema.credentials.connectionId, todoist!.id))
    expect(todoistCred!.expiresAt).toBeNull()
  })

  test('a bad, replayed, expired or foreign state is refused before any token exchange', async () => {
    const before = (await rows()).length
    expect((await inject({ url: '/v1/oauth/callback?code=x&state=forged' })).headers.location).toBe('/?connect_error=state')
    expect((await inject({ url: '/v1/oauth/callback?code=x' })).headers.location).toBe('/?connect_error=state')

    const back = await consent(await start('google'), 'carol@example.com')
    expect((await inject({ url: back })).headers.location).toBe('/?connected=google')
    expect((await inject({ url: back })).headers.location).toBe('/?connect_error=state') // replayed

    const expired = await consent(await start('google'), 'dan@example.com')
    await redis.del(`oauth:${new URL(expired, PUBLIC_URL).searchParams.get('state')}`) // what the 10-minute TTL does
    expect((await inject({ url: expired })).headers.location).toBe('/?connect_error=state')

    // Finished in another person's session: refused, so their account can't land here or ours there.
    const other = await signedInAccount(owner, 'other')
    const foreign = await consent(await start('google'), 'erin@example.com')
    expect((await inject({ url: foreign, session: other.session })).headers.location).toBe('/?connect_error=state')
    await owner.delete(schema.workspaces).where(eq(schema.workspaces.id, other.workspaceId))

    expect((await rows()).length).toBe(before + 1) // only carol
  })

  test('an expiring token with no refresh token is an error, and stores nothing', async () => {
    const before = (await rows()).length
    expect(await connect('google', 'norefresh@example.com')).toBe('/?connect_error=no_refresh_token')
    expect((await rows()).length).toBe(before)
  })

  test('an unexpected failure still redirects, and stores nothing', async () => {
    const before = (await rows()).length
    vi.spyOn(secrets, 'encrypt').mockImplementationOnce(() => {
      throw new Error('boom')
    })
    expect(await connect('google', 'faye@example.com')).toBe('/?connect_error=server')
    expect((await rows()).length).toBe(before)
  })

  describe('API key (Karakeep)', () => {
    const connectKey = (fields: object, instance = `${fake.url}/karakeep`) => inject({ method: 'POST', url: '/v1/connections', payload: { connectorId: 'karakeep', fields, instance } })
    const karakeep = () => owner.select().from(schema.connections).where(and(eq(schema.connections.workspaceId, me.workspaceId), eq(schema.connections.connectorId, 'karakeep')))

    test('invalid fields get 400 with field errors, and call nothing upstream', async () => {
      for (const fields of [{}, { apiKey: '   ' }, { apiKey: 42 }]) {
        const res = await connectKey(fields)
        expect(res.statusCode).toBe(400)
        expect(res.json()).toEqual({ error: 'invalid_fields', fields: { apiKey: 'Enter your API key' } })
      }
      expect(await karakeep()).toEqual([])
    })

    test('a key the service rejects, or an answer with no account id, is identify_failed, and stores nothing', async () => {
      for (const apiKey of ['wrong', 'kk-noid']) {
        const res = await connectKey({ apiKey })
        expect(res.statusCode).toBe(400)
        expect(res.json()).toEqual({ error: 'identify_failed' })
      }
      expect((await connectKey({ apiKey: `kk-${'x'.repeat(600)}` })).json()).toEqual({ error: 'invalid_fields', fields: { apiKey: 'That key is too long' } })
      expect(await karakeep()).toEqual([])
    })

    test('the same key twice updates rather than duplicates; a key for another account adds a row', async () => {
      const first = await connectKey({ apiKey: ' kk-ada ', extra: 'dropped' })
      expect(first.statusCode).toBe(201)
      expect(first.json().connection).toMatchObject({ connectorId: 'karakeep', displayName: 'ada@karakeep.example', status: 'active' })
      const again = await connectKey({ apiKey: 'kk-ada.2' }) // a new key for the same account
      expect(again.json().connection.id).toBe(first.json().connection.id)
      expect(await karakeep()).toHaveLength(1)
      const [cred] = await owner.select().from(schema.credentials).where(eq(schema.credentials.connectionId, first.json().connection.id))
      expect(secrets.decrypt(cred!)).toEqual({ apiKey: 'kk-ada.2' }) // trimmed, unknown fields dropped, the newest key kept
      expect(cred!.ciphertext).not.toMatch(/kk-ada/)
      expect(cred!.expiresAt).toBeNull()

      expect((await connectKey({ apiKey: 'kk-bob' })).statusCode).toBe(201)
      expect((await karakeep()).map((r) => r.displayName).sort()).toEqual(['ada@karakeep.example', 'bob@karakeep.example'])
      expect((await karakeep())[0]!.settings).toEqual({ baseUrl: `${fake.url}/karakeep/api/v1` })
    })

    test('the instance address: checked, refused when private, and part of the account key', async () => {
      const bad = async (instance: string) => (await connectKey({ apiKey: 'kk-carol' }, instance)).json().fields.instance
      expect(await bad('')).toBe('Enter the karakeep address')
      expect(await bad('karakeep.example.com')).toBe('Enter a full address, like https://karakeep.example.com')
      expect(await bad('http://karakeep.example.com')).toBe('The address must start with https://')
      expect(await bad('https://me:pw@karakeep.example.com')).toBe('Leave the user name and password out of the address')
      for (const ip of ['https://10.0.0.1', 'https://169.254.169.254', 'https://[fd00:ec2::254]']) {
        expect(await bad(ip)).toBe("Mindspace Hub can't reach that address. Use the service's public https address.")
      }
      // Production (no allowlist) refuses the loopback fake itself.
      const allow = process.env.MINDSPACE_SSRF_ALLOW
      delete process.env.MINDSPACE_SSRF_ALLOW
      try {
        expect(await bad(`${fake.url}/karakeep`)).toBe("Mindspace Hub can't reach that address. Use the service's public https address.")
      } finally {
        process.env.MINDSPACE_SSRF_ALLOW = allow
      }
      // The same account id on another server is another connection.
      const other = await connectKey({ apiKey: 'kk-ada' }, `${fake.url.replace('127.0.0.1', 'localhost')}/karakeep/`)
      expect(other.statusCode).toBe(201)
      expect((await karakeep()).filter((r) => r.displayName === 'ada@karakeep.example')).toHaveLength(2)
    })
  })

  test('a denied consent comes back as denied', async () => {
    const back = await consent(await start('google'), 'ada@example.com', 'deny')
    expect((await inject({ url: back })).headers.location).toBe('/?connect_error=denied')
  })
})
