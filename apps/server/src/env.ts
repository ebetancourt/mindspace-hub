import { z } from 'zod'

const key = z.base64().refine((k) => Buffer.from(k, 'base64').length === 32, '32 bytes, base64')
/** credentials.key_version is a Postgres integer. */
const keyVersion = z.number().int().min(1).max(2 ** 31 - 1)

/** `version:base64,…`: retired keys that still decrypt rows written under them. */
const previousKeys = z
  .string()
  .default('')
  .transform((s, ctx) => {
    const keys = new Map<number, Buffer>()
    for (const [i, entry] of s.split(',').filter((e) => e.trim()).entries()) {
      const [, v = '', k = ''] = /^\s*(\d+):(\S*)\s*$/.exec(entry) ?? []
      const version = Number(v)
      if (!keyVersion.safeParse(version).success || !key.safeParse(k).success || keys.has(version)) {
        // Never echo the entry: a malformed one may be a bare key.
        ctx.addIssue({ code: 'custom', message: `entry ${i + 1} is bad: want version:base64 with a unique version and a 32-byte key` })
        return z.NEVER
      }
      keys.set(version, Buffer.from(k, 'base64'))
    }
    return keys
  })

/** Settings that point the hub at fakes on loopback (the SSRF allowlist, the test-site connector, provider URL
 * overrides). A copied development .env must not carry them into production. */
const DEV_ONLY = /^MINDSPACE_(SSRF_ALLOW|TEST_SITE|\w+_(AUTHORIZE|TOKEN|BASE)_URL)$/

/** Parsed once at process start; a missing variable fails fast with its name. */
export const loadEnv = (source: NodeJS.ProcessEnv = process.env) =>
  z
    .object({
      DATABASE_URL: z.url(),
      REDIS_URL: z.url(),
      PORT: z.coerce.number().default(3060),
      /** 127.0.0.1 locally; 0.0.0.0 in a container. */
      HOST: z.string().default('127.0.0.1'),
      /** Fastify's trustProxy, so req.ip is the client's and not the TLS proxy's: `false` (default: nothing in front),
       * or the proxies' addresses as comma-separated IPs, CIDRs or proxy-addr presets (`uniquelocal` for a Docker network). */
      TRUST_PROXY: z
        .string()
        .default('false')
        .transform((v) => (!v || v === 'false' ? false : v)), // empty in .env = unset
      NODE_ENV: z.string().optional(),
      PUBLIC_URL: z.url(),
      SECRETS_KEY: key,
      SECRETS_KEY_VERSION: z.coerce.number().pipe(keyVersion),
      SECRETS_KEYS_PREVIOUS: previousKeys,
      /** Browser sessions: the Playwright server (`browser` in docker-compose.yml) that ctx.browser drives. */
      BROWSER_WS_URL: z.preprocess((v) => v || undefined, z.url().optional()), // empty in .env = unset
      /** Google sign-in. Its own OAuth client, never the Google connector's. Unset hides the button. */
      MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: z.string().optional().transform((v) => v || undefined), // empty in .env = unset
      MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: z.string().optional().transform((v) => v || undefined), // empty in .env = unset
    })
    .refine((e) => !e.SECRETS_KEYS_PREVIOUS.has(e.SECRETS_KEY_VERSION), {
      path: ['SECRETS_KEYS_PREVIOUS'],
      message: 'must not repeat SECRETS_KEY_VERSION',
    })
    .superRefine((e, ctx) => {
      if (!e.NODE_ENV || e.NODE_ENV === 'development' || e.NODE_ENV === 'test') return // anything else counts as production
      for (const [k, v] of Object.entries(source)) {
        if (v && DEV_ONLY.test(k)) ctx.addIssue({ code: 'custom', path: [k], message: `is for development only: unset it (NODE_ENV=${e.NODE_ENV})` })
      }
    })
    .parse(source)

export type Env = ReturnType<typeof loadEnv>
