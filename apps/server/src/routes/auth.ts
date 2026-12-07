// Sign-up, sign-in and web sessions (ADR 0006). users, workspaces, memberships
// and sessions are not RLS tables, so every query here filters by the user.
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { schema, type Db } from '@mindspace-hub/db'
import { and, asc, eq, gt, inArray, lt, ne, notInArray } from 'drizzle-orm'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { App, Deps } from '../app.ts'

const { users, workspaces, memberships, sessions } = schema

const SESSION_MS = 30 * 24 * 3600 * 1000 // absolute, not sliding
const GOOGLE_AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth'
export const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token'

export const sha256 = (s: string) => createHash('sha256').update(s).digest('base64url')
export const newToken = () => randomBytes(32).toString('base64url')
/** Constant-time; hashing first makes the lengths equal whatever bytes come in. */
const safeEqual = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())

/** Over https every cookie takes the __Host- prefix, so a sibling subdomain cannot plant one. */
export function cookies(env: Deps['env']) {
  const secure = env.PUBLIC_URL.startsWith('https:')
  const p = secure ? '__Host-' : ''
  return { secure, session: `${p}msh_session`, csrf: `${p}msh_csrf`, google: `${p}msh_google` }
}

// ---- Passwords: scrypt at OWASP's parameters, 128 MiB per hash -------------

const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }
const DUMMY_HASH = `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${'A'.repeat(22)}$${'A'.repeat(43)}`
let hashing = 0

/** At most 4 hashes run at once per process (4 × 128 MiB); beyond that, 503. */
async function scryptKey(password: string, salt: Buffer, o: { N: number; r: number; p: number }) {
  if (hashing >= 4) throw Object.assign(new Error('Too many sign-ins in progress. Try again.'), { statusCode: 503 })
  hashing++
  try {
    return await new Promise<Buffer>((ok, fail) =>
      scrypt(password, salt, 32, { ...o, maxmem: SCRYPT.maxmem }, (e, k) => (e ? fail(e) : ok(k))),
    )
  } finally {
    hashing--
  }
}

async function hashPassword(password: string) {
  const salt = randomBytes(16)
  const key = await scryptKey(password, salt, SCRYPT)
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('$')
}

/** Always hashes, even with no stored hash, so timing does not reveal which emails exist. */
async function verifyPassword(password: string, stored: string | null | undefined) {
  const [, N = '', r = '', p = '', salt = '', key = ''] = (stored ?? DUMMY_HASH).split('$')
  const got = await scryptKey(password, Buffer.from(salt, 'base64url'), { N: +N, r: +r, p: +p })
  return stored != null && safeEqual(got.toString('base64url'), key)
}

// ---- Rate limits: a fixed window per key, in Redis so API instances share it

/** The rate-limit key for a client address: an IPv6 client gets a whole /64 (one subscriber's
 * prefix, which it can rotate through freely), an IPv4 one (or IPv4-mapped IPv6) its address. */
export function ipKey(ip: string) {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1]
  if (v4 || isIP(ip) !== 6) return v4 ?? ip
  const [head = '', tail] = ip.split('%')[0]!.split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`
}

/** ponytail: fixed window; switch to a sliding window if bursts at the boundary matter. */
export const limiter = (redis: Deps['redis']) => async (key: string, max = 10, windowMs = 60_000) => {
  const [[, n]] = (await redis.multi().incr(`ratelimit:${key}`).pexpire(`ratelimit:${key}`, windowMs, 'NX').exec()) as [[unknown, number]]
  return typeof n === 'number' && n <= max // fail closed on a Redis error
}

// ---- CSRF: double-submit token on every state-changing cookie request ------

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS'])

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Bearer-token routes (the gateway): they never read the cookie, so CSRF doesn't apply. */
    bearerOnly?: boolean
  }
}

/** Root-level hook (not encapsulated): every request without an Authorization
 * header gets a csrf cookie, and a state-changing one must echo it in X-CSRF-Token.
 * No path test: the router decodes paths, so `/%761/…` would dodge one. Routes marked
 * `bearerOnly` skip it, so a write with no token gets the bearer check's 401. */
export function csrfProtection(app: App, env: Deps['env']) {
  const c = cookies(env)
  app.addHook('onRequest', async (req, reply) => {
    if (req.headers.authorization || req.routeOptions.config.bearerOnly) return
    const have = req.cookies[c.csrf]
    if (!have) reply.setCookie(c.csrf, newToken(), { path: '/', sameSite: 'lax', secure: c.secure })
    if (SAFE.has(req.method)) return
    const sent = req.headers['x-csrf-token']
    if (!have || typeof sent !== 'string' || !safeEqual(sent, have)) return reply.code(403).send({ error: 'csrf' })
  })
}

// ---- Sessions ---------------------------------------------------------------

const Me = z.object({
  user: z.object({ id: z.uuid(), email: z.string(), name: z.string().nullable() }),
  workspace: z.object({ id: z.uuid(), name: z.string() }),
})
type Me = z.infer<typeof Me>
export const Err = z.object({ error: z.string() })

const meColumns = {
  user: { id: users.id, email: users.email, name: users.name },
  workspace: { id: workspaces.id, name: workspaces.name },
}

/** The signed-in user and active workspace, or null. A request with an
 * Authorization header is never authenticated by the cookie. */
export async function sessionOf({ db, env }: Deps, req: FastifyRequest): Promise<Me | null> {
  const token = !req.headers.authorization && req.cookies[cookies(env).session]
  if (!token) return null
  const [me] = await db
    .select(meColumns)
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(memberships, and(eq(memberships.userId, sessions.userId), eq(memberships.workspaceId, sessions.activeWorkspaceId)))
    .innerJoin(workspaces, eq(workspaces.id, sessions.activeWorkspaceId))
    .where(and(eq(sessions.idHash, sha256(token)), gt(sessions.expiresAt, new Date())))
  return me ?? null
}

/** A user and their first workspace (v0: their only one). */
async function accountOf(db: Db, where: ReturnType<typeof eq>): Promise<Me | undefined> {
  const [me] = await db
    .select(meColumns)
    .from(users)
    .innerJoin(memberships, eq(memberships.userId, users.id))
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(where)
    .orderBy(asc(memberships.createdAt))
    .limit(1)
  return me
}

/** User + workspace + owner membership, or undefined if the email (or Google account) is taken. */
function createAccount(db: Db, values: typeof users.$inferInsert) {
  return db.transaction(async (tx) => {
    const [user] = await tx.insert(users).values(values).onConflictDoNothing().returning()
    if (!user) return undefined
    const [workspace] = await tx.insert(workspaces).values({ name: 'My workspace' }).returning()
    await tx.insert(memberships).values({ workspaceId: workspace!.id, userId: user.id, role: 'owner' })
    return { user: { id: user.id, email: user.email, name: user.name }, workspace: { id: workspace!.id, name: workspace!.name } }
  })
}

// ---- Routes -----------------------------------------------------------------

const Credentials = z.object({
  email: z.email().max(254).toLowerCase(),
  password: z.string().min(8).max(256),
})

export async function authRoutes(app: App, deps: Deps) {
  const { db, env } = deps
  const c = cookies(env)
  const allow = limiter(deps.redis)
  const google = env.MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID && env.MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET
    ? { id: env.MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID, secret: env.MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET, redirect: `${env.PUBLIC_URL}/v1/auth/google/callback` }
    : undefined

  /** Per IP on every auth POST (and per email on sign-in, against spraying from many IPs). */
  const limit = (...keys: string[]) => async (req: FastifyRequest, reply: FastifyReply) => {
    for (const k of [`${req.routeOptions.url}:ip:${ipKey(req.ip)}`, ...keys]) {
      if (!(await allow(k))) return reply.code(429).header('retry-after', 60).send({ error: 'rate_limited' })
    }
  }

  /** Replaces the browser's current session, if any, and drops the user's expired ones. */
  async function startSession(req: FastifyRequest, reply: FastifyReply, me: Me) {
    const token = newToken()
    const expiresAt = new Date(Date.now() + SESSION_MS)
    const old = req.cookies[c.session]
    if (old) await db.delete(sessions).where(eq(sessions.idHash, sha256(old)))
    await db.delete(sessions).where(and(eq(sessions.userId, me.user.id), lt(sessions.expiresAt, new Date())))
    await db.insert(sessions).values({ idHash: sha256(token), userId: me.user.id, activeWorkspaceId: me.workspace.id, expiresAt })
    reply.setCookie(c.session, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: c.secure, expires: expiresAt })
  }

  const tags = ['Auth']
  const postErrors = { 403: Err, 429: Err } // CSRF, rate limit

  app.post(
    '/v1/auth/sign-up',
    {
      schema: { operationId: 'signUp', tags, summary: 'Create an account, its workspace, and a session', body: Credentials, response: { 201: Me, 409: Err, ...postErrors } },
      preHandler: limit(),
    },
    async (req, reply) => {
      const me = await createAccount(db, { email: req.body.email, passwordHash: await hashPassword(req.body.password) })
      if (!me) return reply.code(409).send({ error: 'email_taken' })
      await startSession(req, reply, me)
      return reply.code(201).send(me)
    },
  )

  app.post(
    '/v1/auth/sign-in',
    {
      schema: { operationId: 'signIn', tags, summary: 'Sign in with an email and password', body: Credentials, response: { 200: Me, 401: Err, ...postErrors } },
      preHandler: (req, reply) => limit(`sign-in:email:${req.body.email}`)(req, reply),
    },
    async (req, reply) => {
      const [user] = await db.select().from(users).where(eq(users.email, req.body.email))
      if (!(await verifyPassword(req.body.password, user?.passwordHash))) return reply.code(401).send({ error: 'invalid_credentials' })
      const me = await accountOf(db, eq(users.id, user!.id))
      if (!me) throw new Error(`user ${user!.id} has no workspace`)
      await startSession(req, reply, me)
      return me
    },
  )

  app.post(
    '/v1/auth/sign-out',
    { schema: { operationId: 'signOut', tags, summary: 'End this session', response: { 204: z.null(), ...postErrors } }, preHandler: limit() },
    async (req, reply) => {
      const token = !req.headers.authorization && req.cookies[c.session]
      if (token) await db.delete(sessions).where(eq(sessions.idHash, sha256(token)))
      reply.clearCookie(c.session, { path: '/', secure: c.secure })
      return reply.code(204).send(null)
    },
  )

  app.get(
    '/v1/me',
    { schema: { operationId: 'getMe', tags, summary: 'The signed-in user and their current workspace', response: { 200: Me, 401: Err } } },
    async (req, reply) => (await sessionOf(deps, req)) ?? reply.code(401).send({ error: 'unauthenticated' }),
  )

  app.patch(
    '/v1/me',
    {
      schema: {
        operationId: 'updateMe',
        tags,
        summary: 'Change your name or the name of your current workspace',
        body: z.object({ name: z.string().trim().max(100).optional(), workspaceName: z.string().trim().min(1).max(100).optional() }),
        response: { 200: Me, 401: Err, 403: Err },
      },
    },
    async (req, reply) => {
      const me = await sessionOf(deps, req)
      if (!me) return reply.code(401).send({ error: 'unauthenticated' })
      const { name, workspaceName } = req.body
      // ponytail: any member may rename the workspace; v0 has one owner per workspace, #27 adds roles.
      await db.transaction(async (tx) => {
        if (name !== undefined) await tx.update(users).set({ name: name || null }).where(eq(users.id, me.user.id))
        if (workspaceName !== undefined) await tx.update(workspaces).set({ name: workspaceName }).where(eq(workspaces.id, me.workspace.id))
      })
      return (await sessionOf(deps, req))!
    },
  )

  app.delete(
    '/v1/me',
    {
      schema: {
        operationId: 'deleteMe',
        tags,
        summary: 'Delete your account, and every workspace only you belong to with everything in it',
        body: z.object({ confirm: z.literal(true) }),
        response: { 204: z.null(), 401: Err, 403: Err },
      },
    },
    async (req, reply) => {
      const me = await sessionOf(deps, req)
      if (!me) return reply.code(401).send({ error: 'unauthenticated' })
      const id = me.user.id
      await db.transaction(async (tx) => {
        // Workspaces with no other member go too; their tenant rows cascade.
        // ponytail: a shared workspace can lose its last owner, and upstream grants aren't revoked;
        // #27 (roles) and #7/#8 (connections) must handle both.
        const others = tx.select({ w: memberships.workspaceId }).from(memberships).where(ne(memberships.userId, id))
        const solo = tx.select({ w: memberships.workspaceId }).from(memberships).where(and(eq(memberships.userId, id), notInArray(memberships.workspaceId, others)))
        await tx.delete(workspaces).where(inArray(workspaces.id, solo))
        await tx.delete(users).where(eq(users.id, id)) // memberships and sessions cascade
      })
      reply.clearCookie(c.session, { path: '/', secure: c.secure })
      return reply.code(204).send(null)
    },
  )

  app.get(
    '/v1/auth/methods',
    { schema: { operationId: 'getSignInMethods', tags, summary: 'Which sign-in methods this server offers', response: { 200: z.object({ google: z.boolean() }) } } },
    () => ({ google: !!google }),
  )

  // Google sign-in: authorization code + PKCE, state and nonce in a short-lived cookie.
  app.get(
    '/v1/auth/google',
    { schema: { operationId: 'startGoogleSignIn', tags, summary: 'Redirect to Google to sign in', response: { 404: Err } } },
    async (_req, reply) => {
      if (!google) return reply.code(404).send({ error: 'not_configured' })
      const [state, verifier, nonce] = [newToken(), newToken(), newToken()]
      reply.setCookie(c.google, [state, verifier, nonce].join('.'), { path: '/', httpOnly: true, sameSite: 'lax', secure: c.secure, maxAge: 600 })
      const url = new URL(GOOGLE_AUTHORIZE)
      url.search = new URLSearchParams({
        client_id: google.id,
        redirect_uri: google.redirect,
        response_type: 'code',
        scope: 'openid email profile',
        state,
        nonce,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        prompt: 'select_account',
      }).toString()
      return reply.redirect(url.toString())
    },
  )

  app.get(
    '/v1/auth/google/callback',
    {
      schema: {
        operationId: 'finishGoogleSignIn',
        tags,
        summary: 'Google redirects here; signs in and redirects to the app',
        querystring: z.object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional() }),
        response: { 404: Err, 429: Err },
      },
      preHandler: limit(), // each call spends a request to Google with our client secret
    },
    async (req, reply) => {
      if (!google) return reply.code(404).send({ error: 'not_configured' })
      const fail = (why: string) => reply.redirect(`/sign-in?error=${why}`)
      const [state = '', verifier = '', nonce = ''] = (req.cookies[c.google] ?? '').split('.')
      reply.clearCookie(c.google, { path: '/', secure: c.secure })
      if (!state || !req.query.code || !safeEqual(state, req.query.state ?? '')) return fail('google')

      const res = await fetch(GOOGLE_TOKEN, {
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
        body: new URLSearchParams({
          code: req.query.code,
          client_id: google.id,
          client_secret: google.secret,
          redirect_uri: google.redirect,
          grant_type: 'authorization_code',
          code_verifier: verifier,
        }),
      }).catch(() => undefined)
      if (!res?.ok) return fail('google')
      // Straight from Google's token endpoint over TLS, so the signature check
      // may be skipped (OIDC Core 3.1.3.7); the claims are still checked.
      const idToken = String(((await res.json().catch(() => ({}))) as { id_token?: unknown }).id_token ?? '')
      const claims = z
        .object({
          iss: z.enum(['https://accounts.google.com', 'accounts.google.com']),
          aud: z.literal(google.id),
          exp: z.number().refine((exp) => exp * 1000 > Date.now()),
          nonce: z.literal(nonce),
          sub: z.string().min(1),
          email: z.email().toLowerCase(),
          email_verified: z.literal(true),
          name: z.string().optional(),
        })
        .safeParse(decodeJwtPayload(idToken))
      if (!claims.success) return fail('google')

      // No account linking in v0 (ADR 0006): match on google_sub only.
      const { sub, email, name } = claims.data
      const me = (await accountOf(db, eq(users.googleSub, sub))) ?? (await createAccount(db, { email, googleSub: sub, name }))
      if (!me) return fail('email_taken')
      await startSession(req, reply, me)
      return reply.redirect('/')
    },
  )
}

function decodeJwtPayload(jwt: string): unknown {
  try {
    return JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString())
  } catch {
    return null
  }
}
