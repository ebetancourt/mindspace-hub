import { createDb } from '@mindspace-hub/db'
import { Redis } from 'ioredis'
import { buildApp } from './app.ts'
import { loadEnv } from './env.ts'

const env = loadEnv()
const app = await buildApp({ logger: true }, { db: createDb(env.DATABASE_URL), redis: new Redis(env.REDIS_URL), env })
await app.listen({ port: env.PORT, host: env.HOST })
