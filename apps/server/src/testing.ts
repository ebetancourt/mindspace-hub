// Test fixtures, written as the owner role (bypasses RLS). Never imported by app code.
import { createHash, randomBytes } from 'node:crypto'
import { type Db, schema } from '@mindspace-hub/db'
import { Queue } from 'bullmq'
import type { Redis } from 'ioredis'
import type { SyncJob } from './jobs/sync.ts'

/** A user with their own workspace and a live session; `session` is the cookie value. */
export async function signedInAccount(owner: Db, name: string) {
  const [user] = await owner.insert(schema.users).values({ email: `${name}-${randomBytes(6).toString('hex')}@example.com` }).returning()
  const [workspace] = await owner.insert(schema.workspaces).values({ name }).returning()
  await owner.insert(schema.memberships).values({ workspaceId: workspace!.id, userId: user!.id })
  const session = randomBytes(32).toString('base64url')
  const idHash = createHash('sha256').update(session).digest('base64url')
  await owner.insert(schema.sessions).values({ idHash, userId: user!.id, activeWorkspaceId: workspace!.id, expiresAt: new Date(Date.now() + 3600_000) })
  return { userId: user!.id, workspaceId: workspace!.id, session }
}

/** A sync queue of the test's own, for Deps.syncQueue: a running worker (a verify instance's)
 * never picks up its jobs. `drop()` deletes it. */
export function testQueue(redis: Redis) {
  const queue = new Queue<SyncJob>(`sync-test-${randomBytes(4).toString('hex')}`, { connection: redis })
  return Object.assign(queue, { drop: () => queue.obliterate({ force: true }).then(() => queue.close()) })
}
