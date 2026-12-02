import { randomBytes } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import { loadEnv } from '../env.ts'
import { createSecrets } from './secrets.ts'

const newKey = () => randomBytes(32).toString('base64')
const k1 = newKey()
const k2 = newKey()
const v1 = createSecrets({ SECRETS_KEY: k1, SECRETS_KEY_VERSION: 1, SECRETS_KEYS_PREVIOUS: new Map() })
const secret = { accessToken: 'at-123', refreshToken: 'rt-456', expiresAt: 1_800_000_000 }

/** Flip one bit of the decoded blob at `at` (negative counts from the end). */
const flip = (ciphertext: string, at: number) => {
  const b = Buffer.from(ciphertext, 'base64')
  b[at < 0 ? b.length + at : at]! ^= 1
  return b.toString('base64')
}

describe('secrets', () => {
  test('round trip, with a fresh IV each time', () => {
    const a = v1.encrypt(secret)
    const b = v1.encrypt(secret)
    expect(a.keyVersion).toBe(1)
    expect(a.ciphertext).not.toBe(b.ciphertext)
    expect(a.ciphertext).not.toContain('at-123')
    expect(v1.decrypt(a)).toEqual(secret)
  })

  test('a wrong key fails', () => {
    const other = createSecrets({ SECRETS_KEY: k2, SECRETS_KEY_VERSION: 1, SECRETS_KEYS_PREVIOUS: new Map() })
    expect(() => other.decrypt(v1.encrypt(secret))).toThrow()
  })

  test('tampered ciphertext fails', () => {
    const s = v1.encrypt(secret)
    expect(() => v1.decrypt({ ...s, ciphertext: flip(s.ciphertext, -1) })).toThrow()
  })

  test('tampered tag fails', () => {
    const s = v1.encrypt(secret)
    expect(() => v1.decrypt({ ...s, ciphertext: flip(s.ciphertext, 12) })).toThrow() // tag starts after the 12-byte IV
  })

  test('truncated ciphertext fails', () => {
    expect(() => v1.decrypt({ ciphertext: 'AAAA', keyVersion: 1 })).toThrow('too short')
  })

  test('a previous key version still decrypts; new rows use the current key', () => {
    const old = v1.encrypt(secret)
    const rotated = createSecrets({ SECRETS_KEY: k2, SECRETS_KEY_VERSION: 2, SECRETS_KEYS_PREVIOUS: new Map([[1, Buffer.from(k1, 'base64')]]) })
    expect(rotated.decrypt(old)).toEqual(secret)
    const fresh = rotated.encrypt(secret)
    expect(fresh.keyVersion).toBe(2)
    expect(() => v1.decrypt(fresh)).toThrow('no secrets key for version 2')
  })
})

describe('env', () => {
  const base = { DATABASE_URL: 'postgres://a@b/c', REDIS_URL: 'redis://b', PUBLIC_URL: 'http://b', SECRETS_KEY: k1, SECRETS_KEY_VERSION: '1' }
  const fails = (env: Record<string, string | undefined>, name: string) => expect(() => loadEnv(env)).toThrow(name)

  test('parses the keyring', () => {
    const env = loadEnv({ ...base, SECRETS_KEY_VERSION: '3', SECRETS_KEYS_PREVIOUS: `1:${k1}, 2:${k2}` })
    expect([...env.SECRETS_KEYS_PREVIOUS.keys()]).toEqual([1, 2])
    expect(loadEnv(base).SECRETS_KEYS_PREVIOUS.size).toBe(0)
  })

  test('a missing or short key fails with the variable name', () => {
    fails({ ...base, SECRETS_KEY: undefined }, 'SECRETS_KEY')
    fails({ ...base, SECRETS_KEY: randomBytes(16).toString('base64') }, 'SECRETS_KEY')
    fails({ ...base, SECRETS_KEY_VERSION: undefined }, 'SECRETS_KEY_VERSION')
  })

  test('a bad previous key fails with the variable name', () => {
    fails({ ...base, SECRETS_KEYS_PREVIOUS: `1:${randomBytes(16).toString('base64')}` }, 'SECRETS_KEYS_PREVIOUS')
    fails({ ...base, SECRETS_KEYS_PREVIOUS: k2 }, 'SECRETS_KEYS_PREVIOUS')
    fails({ ...base, SECRETS_KEYS_PREVIOUS: `2:${k2},2:${k2}` }, 'SECRETS_KEYS_PREVIOUS')
    fails({ ...base, SECRETS_KEYS_PREVIOUS: `1:${k2}` }, 'SECRETS_KEYS_PREVIOUS') // repeats the current version
    fails({ ...base, SECRETS_KEYS_PREVIOUS: `0x2:${k2}` }, 'SECRETS_KEYS_PREVIOUS')
    fails({ ...base, SECRETS_KEYS_PREVIOUS: `2:${k2}:junk` }, 'SECRETS_KEYS_PREVIOUS')
    fails({ ...base, SECRETS_KEYS_PREVIOUS: `${2 ** 31}:${k2}` }, 'SECRETS_KEYS_PREVIOUS')
    fails({ ...base, SECRETS_KEY_VERSION: String(2 ** 31) }, 'SECRETS_KEY_VERSION')
  })

  test('a malformed keyring never echoes key material', () => {
    for (const bad of [k2, `${k2}:2`, `2=${k2}`, `2:${k2}:junk`]) {
      expect(() => loadEnv({ ...base, SECRETS_KEYS_PREVIOUS: bad })).toThrow(expect.objectContaining({ message: expect.not.stringContaining(k2.slice(0, 16)) }))
    }
  })
})
