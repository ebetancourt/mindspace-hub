import { z } from 'zod'

const key = z.base64().refine((k) => Buffer.from(k, 'base64').length === 32, '32 bytes, base64')

/** `version:base64,…`: retired keys that still decrypt rows written under them. */
const previousKeys = z
  .string()
  .default('')
  .transform((s, ctx) => {
    const keys = new Map<number, Buffer>()
    for (const entry of s.split(',').filter((e) => e.trim())) {
      const [v, k = ''] = entry.trim().split(':')
      const version = Number(v)
      if (!Number.isInteger(version) || version < 1 || !key.safeParse(k).success || keys.has(version)) {
        ctx.addIssue({ code: 'custom', message: `bad entry "${v}:…": want version:base64 with a unique positive version and a 32-byte key` })
        return z.NEVER
      }
      keys.set(version, Buffer.from(k, 'base64'))
    }
    return keys
  })

/** Parsed once at process start; a missing variable fails fast with its name. */
export const loadEnv = (source: NodeJS.ProcessEnv = process.env) =>
  z
    .object({
      DATABASE_URL: z.url(),
      REDIS_URL: z.url(),
      PORT: z.coerce.number().default(3060),
      /** 127.0.0.1 locally; 0.0.0.0 in a container. */
      HOST: z.string().default('127.0.0.1'),
      PUBLIC_URL: z.url(),
      SECRETS_KEY: key,
      SECRETS_KEY_VERSION: z.coerce.number().int().positive(),
      SECRETS_KEYS_PREVIOUS: previousKeys,
    })
    .refine((e) => !e.SECRETS_KEYS_PREVIOUS.has(e.SECRETS_KEY_VERSION), {
      path: ['SECRETS_KEYS_PREVIOUS'],
      message: 'must not repeat SECRETS_KEY_VERSION',
    })
    .parse(source)

export type Env = ReturnType<typeof loadEnv>
