// Credentials at rest: AES-256-GCM, stored as base64(iv | tag | ciphertext) with
// the key version beside it. The current key encrypts; any known version decrypts,
// so rotation is: make the new key current, keep the old one in SECRETS_KEYS_PREVIOUS
// until no row uses it.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { Env } from '../env.ts'

const IV = 12
const TAG = 16

export type Sealed = { ciphertext: string; keyVersion: number }

export function createSecrets(env: Pick<Env, 'SECRETS_KEY' | 'SECRETS_KEY_VERSION' | 'SECRETS_KEYS_PREVIOUS'>) {
  const current = env.SECRETS_KEY_VERSION
  const keys = new Map(env.SECRETS_KEYS_PREVIOUS).set(current, Buffer.from(env.SECRETS_KEY, 'base64'))

  return {
    encrypt(json: unknown): Sealed {
      const iv = randomBytes(IV)
      const cipher = createCipheriv('aes-256-gcm', keys.get(current)!, iv)
      const body = Buffer.concat([cipher.update(JSON.stringify(json), 'utf8'), cipher.final()])
      return { ciphertext: Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64'), keyVersion: current }
    },

    /** Throws on an unknown key version, a wrong key or any tampering. */
    decrypt(row: Sealed): unknown {
      const key = keys.get(row.keyVersion)
      if (!key) throw new Error(`no secrets key for version ${row.keyVersion}`)
      const buf = Buffer.from(row.ciphertext, 'base64')
      if (buf.length < IV + TAG) throw new Error('ciphertext too short')
      const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, IV), { authTagLength: TAG })
      decipher.setAuthTag(buf.subarray(IV, IV + TAG))
      return JSON.parse(Buffer.concat([decipher.update(buf.subarray(IV + TAG)), decipher.final()]).toString('utf8'))
    },
  }
}

export type Secrets = ReturnType<typeof createSecrets>
