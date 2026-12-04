import { createDb } from '@mindspace-hub/db'
import { Redis } from 'ioredis'
import { buildApp } from './app.ts'
import { loadEnv } from './env.ts'
import { createSecrets } from './services/secrets.ts'

const env = loadEnv()
const app = await buildApp({ logger: true, trustProxy: env.TRUST_PROXY }, { db: createDb(env.DATABASE_URL), redis: new Redis(env.REDIS_URL), secrets: createSecrets(env), env })
await app.listen({ port: env.PORT, host: env.HOST })
