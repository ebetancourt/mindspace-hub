import { createDb } from '@mindspace-hub/db'
import { Queue, Worker } from 'bullmq'
import { Redis } from 'ioredis'
import { loadEnv } from './env.ts'
import { RefusedJob, runSync, SYNC_QUEUE, type SyncJob } from './jobs/sync.ts'
import { createSecrets } from './services/secrets.ts'

const env = loadEnv()
const deps = { db: createDb(env.DATABASE_URL), secrets: createSecrets(env), browserWsUrl: env.BROWSER_WS_URL }
const queue = new Queue<SyncJob>(SYNC_QUEUE, { connection: new Redis(env.REDIS_URL) })

const worker = new Worker<SyncJob>(
  SYNC_QUEUE,
  async (job) => {
    try {
      return await runSync(deps, job)
    } catch (e) {
      // A scheduler's jobs all carry the same data, so one that is refused will always be
      // (say, its connection went with a deleted account): drop the scheduler.
      if (e instanceof RefusedJob && job.repeatJobKey) await queue.removeJobScheduler(job.repeatJobKey)
      throw e
    }
  },
  // BullMQ workers need maxRetriesPerRequest: null (blocking commands).
  // ponytail: one global concurrency for every tenant; per-tenant limits when a noisy tenant shows they are needed.
  { connection: new Redis(env.REDIS_URL, { maxRetriesPerRequest: null }), concurrency: 5 },
)

worker.on('ready', () => console.log(`worker listening on queue "${SYNC_QUEUE}"`))
worker.on('completed', (job, r) => console.log(`job ${job.id} ${job.data.connectionId}/${job.data.stream}: ${r.status}, ${r.records} records`))
worker.on('failed', (job, err) => console.error(`job ${job?.id} ${job?.data.connectionId}/${job?.data.stream} failed: ${err.message}`))

for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => void Promise.all([worker.close(), queue.close()]).then(() => process.exit(0)))
