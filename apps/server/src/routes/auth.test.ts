// Sign-up, sign-in, sessions, CSRF and rate limits against the real database,
// as the app role, with Redis for the rate limits. Needs DATABASE_URL and
// REDIS_URL (docker compose up -d && pnpm db:migrate).
import { createDb, schema, withTenant } from '@mindspace-hub/db'
import { eq, inArray } from 'drizzle-orm'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { buildApp, type App } from '../app.ts'
import { GOOGLE_TOKEN } from './auth.ts'

const url = process.env.DATABASE_URL
const redisUrl = process.env.REDIS_URL
const run = `${Date.now()}`
// Rate-limit windows outlive a run, so each run limits its own IPs.
const ip = (n: number) => `10.${(Date.now() / 1000) & 255}.${n}.${Math.floor(Math.random() * 250)}`
const email = (who: string) => `${who}-${run}@example.com`
const password = 'correct horse battery'

describe.skipIf(!url || !redisUrl)('auth', { timeout: 60_000 }, () => {
  const db = createDb(url!)
  const redis = new Redis(redisUrl!)
  let app: App
  let csrf: string
  const defaultIp = ip(0)

  /** A browser: carries the csrf cookie and header, plus a session once signed in. */
  const post = (path: string, body?: object, session?: string, headers: Record<string, string> = { 'x-csrf-token': csrf }, remoteAddress = defaultIp) =>
    app.inject({ method: 'POST', url: path, remoteAddress, ...(body && { payload: body }), headers, cookies: { msh_csrf: csrf, ...(session && { msh_session: session }) } })
  const me = (session?: string, headers = {}) => app.inject({ url: '/v1/me', headers, cookies: session ? { msh_session: session } : {} })
  const sessionCookie = (res: { cookies: { name: string; value: string }[] }) => res.cookies.find((c) => c.name === 'msh_session')?.value

  beforeAll(async () => {
    app = await buildApp({}, { db, redis, secrets: undefined as never, env: { PUBLIC_URL: 'http://localhost:5173', MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: 'test-client', MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: 'test-secret' } })
    const first = await me()
    csrf = first.cookies.find((c) => c.name === 'msh_csrf')!.value
  })

  afterAll(async () => {
    const mine = await db.select().from(schema.users).where(inArray(schema.users.email, ['ada', 'bob', 'rate', 'g', 'taken', 'acct', 'gone', 'bob2'].map(email)))
    const ws = await db.select().from(schema.memberships).where(inArray(schema.memberships.userId, mine.map((u) => u.id)))
    if (ws.length) await db.delete(schema.workspaces).where(inArray(schema.workspaces.id, ws.map((m) => m.workspaceId)))
    if (mine.length) await db.delete(schema.users).where(inArray(schema.users.id, mine.map((u) => u.id)))
    await app.close()
    await db.$client.end()
    redis.disconnect()
  })

  test('sign-up creates exactly one user, workspace and owner membership, and signs in', async () => {
    const res = await post('/v1/auth/sign-up', { email: email('Ada').toUpperCase(), password })
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.user.email).toBe(email('ada')) // lowercased

    const users = await db.select().from(schema.users).where(eq(schema.users.email, email('ada')))
    expect(users).toHaveLength(1)
    expect(users[0]!.passwordHash).toMatch(/^scrypt\$131072\$8\$1\$/)
    const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.userId, users[0]!.id))
    expect(ms).toEqual([expect.objectContaining({ workspaceId: body.workspace.id, role: 'owner' })])
    expect(await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, body.workspace.id))).toHaveLength(1)

    const cookie = res.headers['set-cookie']!.toString()
    expect(cookie).toMatch(/msh_session=[^;]+; .*HttpOnly/)
    expect(cookie).toMatch(/SameSite=Lax/)
    expect((await me(sessionCookie(res))).json()).toEqual(body)
  })

  test('the same email cannot sign up twice, in any case', async () => {
    const res = await post('/v1/auth/sign-up', { email: email('ADA'), password })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({ error: 'email_taken' })
  })

  test('a wrong password is rejected; the right one signs in', async () => {
    const wrong = await post('/v1/auth/sign-in', { email: email('ada'), password: 'not the password' })
    expect(wrong.statusCode).toBe(401)
    expect(wrong.json()).toEqual({ error: 'invalid_credentials' })
    expect(sessionCookie(wrong)).toBeUndefined()

    const unknown = await post('/v1/auth/sign-in', { email: email('nobody'), password })
    expect(unknown.statusCode).toBe(401)

    const right = await post('/v1/auth/sign-in', { email: email('ada'), password })
    expect(right.statusCode).toBe(200)
    expect((await me(sessionCookie(right))).json().user.email).toBe(email('ada'))
  })

  test('a POST without the CSRF token is refused', async () => {
    const none = await post('/v1/auth/sign-up', { email: email('bob'), password }, undefined, {})
    expect(none.statusCode).toBe(403)
    expect(none.json()).toEqual({ error: 'csrf' })
    const wrong = await post('/v1/auth/sign-up', { email: email('bob'), password }, undefined, { 'x-csrf-token': 'x'.repeat(csrf.length) })
    expect(wrong.statusCode).toBe(403)
    const nonAscii = await post('/v1/auth/sign-up', { email: email('bob'), password }, undefined, { 'x-csrf-token': 'é'.repeat(csrf.length) })
    expect(nonAscii.statusCode).toBe(403) // not a 500 from timingSafeEqual's length check
    // The router decodes paths, so an encoded one must not dodge the check.
    const encoded = await post('/%761/auth/sign-up', { email: email('bob'), password }, undefined, {})
    expect(encoded.statusCode).toBe(403)
    expect(await db.select().from(schema.users).where(eq(schema.users.email, email('bob')))).toEqual([])
  })

  test('/v1/me returns only the signed-in user and their workspace', async () => {
    const a = await post('/v1/auth/sign-in', { email: email('ada'), password })
    const b = await post('/v1/auth/sign-up', { email: email('bob'), password })
    const [meA, meB] = [(await me(sessionCookie(a))).json(), (await me(sessionCookie(b))).json()]
    expect(meA.user.email).toBe(email('ada'))
    expect(meB.user.email).toBe(email('bob'))
    expect(meA.workspace.id).not.toBe(meB.workspace.id)
    expect((await me()).statusCode).toBe(401)
    expect((await me('not-a-session')).statusCode).toBe(401)
    // A bearer request is never authenticated by the cookie.
    expect((await me(sessionCookie(a), { authorization: 'Bearer x' })).statusCode).toBe(401)
  })

  test('sign-out ends the session', async () => {
    const s = sessionCookie(await post('/v1/auth/sign-in', { email: email('ada'), password }))
    expect((await me(s)).statusCode).toBe(200)
    const out = await post('/v1/auth/sign-out', undefined, s)
    expect(out.statusCode).toBe(204)
    expect(out.headers['set-cookie']!.toString()).toMatch(/msh_session=;/)
    expect((await me(s)).statusCode).toBe(401)
  })

  test('signing in again replaces the browser\'s session; a bearer sign-out leaves the cookie alone', async () => {
    const first = sessionCookie(await post('/v1/auth/sign-in', { email: email('ada'), password }))
    const second = sessionCookie(await post('/v1/auth/sign-in', { email: email('ada'), password }, first))
    expect((await me(first)).statusCode).toBe(401)
    expect((await me(second)).statusCode).toBe(200)
    expect((await post('/v1/auth/sign-out', undefined, second, { authorization: 'Bearer x' })).statusCode).toBe(204)
    expect((await me(second)).statusCode).toBe(200)
  })

  test('sign-in trips the rate limit after 10 attempts a minute, per IP and per email', async () => {
    await post('/v1/auth/sign-up', { email: email('rate'), password })
    const signIn = (who: string, pw: string, ip: string) => post('/v1/auth/sign-in', { email: email(who), password: pw }, undefined, undefined, ip)
    const codes: number[] = []
    const [a, b, c] = [ip(1), ip(2), ip(3)]
    for (let i = 0; i < 11; i++) codes.push((await signIn('rate', 'wrong password', a)).statusCode)
    expect(codes).toEqual([...Array(10).fill(401), 429])
    // The email stays limited from another IP, even with the right password.
    const res = await signIn('rate', password, b)
    expect(res.statusCode).toBe(429)
    expect(res.json()).toEqual({ error: 'rate_limited' })
    expect(res.headers['retry-after']).toBe('60')
    // The IP stays limited for other emails.
    expect((await signIn('ada', password, a)).statusCode).toBe(429)
    expect((await signIn('ada', password, c)).statusCode).toBe(200)
  })

  /** A signed-in browser's PATCH or DELETE on /v1/me. */
  const account = (method: 'PATCH' | 'DELETE', session: string | undefined, payload: object, headers: Record<string, string> = { 'x-csrf-token': csrf }) =>
    app.inject({ method, url: '/v1/me', remoteAddress: defaultIp, payload, headers, cookies: { msh_csrf: csrf, ...(session && { msh_session: session }) } })

  test('PATCH /v1/me renames the user and the workspace; blank fields are refused', async () => {
    const s = sessionCookie(await post('/v1/auth/sign-up', { email: email('acct'), password }))
    const res = await account('PATCH', s, { name: '  Ada Lovelace ', workspaceName: 'Analytical engine' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ user: { name: 'Ada Lovelace' }, workspace: { name: 'Analytical engine' } })
    expect((await me(s)).json()).toEqual(res.json())
    // Only the fields sent change; an empty name clears it.
    expect((await account('PATCH', s, { name: '' })).json()).toMatchObject({ user: { name: null }, workspace: { name: 'Analytical engine' } })
    expect((await account('PATCH', s, { workspaceName: '   ' })).statusCode).toBe(400)
    expect((await account('PATCH', s, { workspaceName: 'x'.repeat(101) })).statusCode).toBe(400)
    expect((await account('PATCH', s, { name: 'x'.repeat(101) })).statusCode).toBe(400)
    expect((await account('PATCH', undefined, { name: 'x' })).statusCode).toBe(401)
    expect((await account('PATCH', s, { name: 'x' }, {})).statusCode).toBe(403) // CSRF
  })

  test('DELETE /v1/me needs confirm, then removes the user, their workspace and its tenant rows', async () => {
    const res = await post('/v1/auth/sign-up', { email: email('gone'), password })
    const s = sessionCookie(res)
    const { user, workspace } = res.json()
    await withTenant(db, workspace.id, (tx) =>
      tx.insert(schema.connections).values({ workspaceId: workspace.id, connectorId: 'todoist', externalAccountId: 'x', displayName: 'x' }),
    )
    const other = (await me(sessionCookie(await post('/v1/auth/sign-in', { email: email('acct'), password })))).json()

    expect((await account('DELETE', s, {})).statusCode).toBe(400)
    expect((await account('DELETE', s, { confirm: false })).statusCode).toBe(400)
    expect((await account('DELETE', s, { confirm: true }, {})).statusCode).toBe(403) // CSRF
    expect((await account('DELETE', undefined, { confirm: true })).statusCode).toBe(401)
    const del = await account('DELETE', s, { confirm: true })
    expect(del.statusCode).toBe(204)
    expect(del.headers['set-cookie']!.toString()).toMatch(/msh_session=;/)

    expect((await me(s)).statusCode).toBe(401)
    expect(await db.select().from(schema.users).where(eq(schema.users.id, user.id))).toEqual([])
    expect(await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspace.id))).toEqual([])
    expect(await withTenant(db, workspace.id, (tx) => tx.select().from(schema.connections))).toEqual([])
    expect((await post('/v1/auth/sign-in', { email: email('gone'), password })).statusCode).toBe(401)
    // Nobody else's account or workspace is touched.
    expect(await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, other.workspace.id))).toHaveLength(1)
  })

  test('DELETE /v1/me keeps a workspace that has another member', async () => {
    const a = (await post('/v1/auth/sign-in', { email: email('acct'), password })).json()
    const b = await post('/v1/auth/sign-up', { email: email('bob2'), password })
    await db.insert(schema.memberships).values({ workspaceId: a.workspace.id, userId: b.json().user.id, role: 'member' })
    expect((await account('DELETE', sessionCookie(b), { confirm: true })).statusCode).toBe(204)
    expect(await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, b.json().workspace.id))).toEqual([])
    expect(await db.select().from(schema.memberships).where(eq(schema.memberships.workspaceId, a.workspace.id))).toHaveLength(1)
  })

  describe('Google sign-in', () => {
    const idToken = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`
    const claims = (nonce: string, over: object = {}) => ({
      iss: 'https://accounts.google.com',
      aud: 'test-client',
      exp: Date.now() / 1000 + 300,
      nonce,
      sub: `sub-${run}`,
      email: email('g'),
      email_verified: true,
      name: 'Grace',
      ...over,
    })

    /** Start the flow, then come back from Google with the ID token it would return. */
    async function signInWithGoogle(over: object = {}, state?: string) {
      const start = await app.inject({ url: '/v1/auth/google' })
      expect(start.statusCode).toBe(302)
      const to = new URL(start.headers.location as string)
      expect(to.origin + to.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
      expect(to.searchParams.get('scope')).toBe('openid email profile')
      expect(to.searchParams.get('code_challenge_method')).toBe('S256')
      const cookie = start.cookies.find((c) => c.name === 'msh_google')!.value
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id_token: idToken(claims(to.searchParams.get('nonce')!, over)) }))
      try {
        const back = await app.inject({ url: `/v1/auth/google/callback?code=abc&state=${state ?? to.searchParams.get('state')}`, remoteAddress: defaultIp, cookies: { msh_google: cookie } })
        return { back, calls: [...fetch.mock.calls] } // mockRestore clears them
      } finally {
        fetch.mockRestore()
      }
    }

    test('a new Google account gets a user, workspace and session', async () => {
      const { back, calls } = await signInWithGoogle()
      expect(calls).toEqual([[GOOGLE_TOKEN, expect.objectContaining({ method: 'POST' })]])
      expect((calls[0]![1]!.body as URLSearchParams).get('code_verifier')).toBeTruthy()
      expect(back.statusCode).toBe(302)
      expect(back.headers.location).toBe('/')
      const body = (await me(sessionCookie(back))).json()
      expect(body.user).toMatchObject({ email: email('g'), name: 'Grace' })
      const [u] = await db.select().from(schema.users).where(eq(schema.users.email, email('g')))
      expect(u).toMatchObject({ googleSub: `sub-${run}`, passwordHash: null })
    })

    test('a returning Google account signs into the same workspace', async () => {
      const first = (await me(sessionCookie((await signInWithGoogle()).back))).json()
      const again = (await me(sessionCookie((await signInWithGoogle({ email: email('changed') })).back))).json()
      expect(again).toEqual(first) // matched on sub; the stored email is not updated
    })

    test('an email that already has an account is refused, not linked', async () => {
      await post('/v1/auth/sign-up', { email: email('taken'), password })
      const { back } = await signInWithGoogle({ sub: `other-${run}`, email: email('taken') })
      expect(back.headers.location).toBe('/sign-in?error=email_taken')
      expect(sessionCookie(back)).toBeUndefined()
      const [u] = await db.select().from(schema.users).where(eq(schema.users.email, email('taken')))
      expect(u!.googleSub).toBeNull()
    })

    test('a wrong state, a wrong nonce or an unverified email fails', async () => {
      for (const [over, state] of [[{}, 'forged'], [{ nonce: 'other' }], [{ email_verified: false }], [{ aud: 'someone-else' }]] as const) {
        const { back } = await signInWithGoogle(over, state)
        expect(back.headers.location).toBe('/sign-in?error=google')
        expect(sessionCookie(back)).toBeUndefined()
      }
    })
  })
})
