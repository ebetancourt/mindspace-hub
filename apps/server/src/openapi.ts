// Writes the OpenAPI spec without listening. `pnpm gen` runs this, then the
// client codegen. CI regenerates and fails if the committed files differ.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildApp } from './app.ts'

// Spec generation never runs a handler, so it needs no database.
const app = await buildApp({}, { db: undefined as never, redis: undefined as never, secrets: undefined as never, env: { PUBLIC_URL: 'http://localhost', MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID: undefined, MINDSPACE_GOOGLE_SIGNIN_CLIENT_SECRET: undefined } })
await app.ready()
const out = join(import.meta.dirname, '../../../packages/client/openapi.json')
writeFileSync(out, `${JSON.stringify(app.swagger(), null, 2)}\n`)
await app.close()
console.log(`wrote ${out}`)
