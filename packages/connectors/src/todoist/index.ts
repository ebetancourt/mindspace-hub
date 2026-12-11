import { action, type Ctx, defineConnector, oauth2, RevisionMismatch, stream, z } from '@mindspace-hub/sdk'

// Todoist API v1: https://developer.todoist.com/api/v1/ (tasks: /api/v1/tasks, projects: /api/v1/projects).
// New OAuth apps get 1-hour access tokens with rotating refresh tokens; buildCtx refreshes and stores the new one.

// IDs go into upstream paths, so only URL-safe characters: an id like "../x" must not reach another endpoint.
const Id = z.string().regex(/^[\w-]{1,64}$/, 'letters, digits, _ and - only')

const Due = z.looseObject({ date: z.string().optional(), string: z.string().optional() })
const Task = () =>
  z.looseObject({
    id: z.string(),
    content: z.string(),
    description: z.string().optional(),
    project_id: z.string().optional(),
    checked: z.boolean().optional(),
    priority: z.number().optional(),
    labels: z.array(z.string()).optional(),
    due: Due.nullable().optional(),
    updated_at: z.string().nullable().optional(),
    /** Send it as If-Match to write only if the task is unchanged since this read. */
    revision: z.string().optional(),
  })
const Project = () =>
  z.looseObject({ id: z.string(), name: z.string(), color: z.string().optional(), is_favorite: z.boolean().optional(), updated_at: z.string().nullable().optional(), revision: z.string().optional() })

type Stamped = { updated_at?: string | null; added_at?: string | null; created_at?: string | null }
/** An item's revision: when it last changed (Todoist has no etag). */
const revisionOf = (x: Stamped) => x.updated_at ?? x.added_at ?? x.created_at ?? undefined
const withRevision = <T,>(x: T): T => ({ ...x, revision: revisionOf(x as Stamped) })

/**
 * If-Match for Todoist, which has no conditional write: read the item, and refuse if its revision isn't the caller's.
 * ponytail: not atomic. A change that lands between this read and the write is overwritten (docs/threat-model.md);
 * Todoist would need a conditional write for better.
 */
async function unchanged(ctx: Ctx, path: string) {
  if (ctx.ifMatch === undefined) return
  const current = revisionOf(await ctx.json<Stamped>(path)) ?? ''
  if (current !== ctx.ifMatch) throw new RevisionMismatch(current)
}

const taskFields = {
  description: z.string().max(16_384).optional(),
  labels: z.array(z.string()).max(100).optional(),
  /** 1 (normal) to 4 (urgent). */
  priority: z.number().int().min(1).max(4).optional(),
  /** Natural language, e.g. "tomorrow at 9". */
  due_string: z.string().max(500).optional(),
  due_date: z.iso.date().optional(),
}
const projectFields = { color: z.string().max(50).optional(), is_favorite: z.boolean().optional() }

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

export default defineConnector({
  id: 'todoist',
  name: 'Todoist',
  auth: oauth2({
    // https://developer.todoist.com/api/v1/authorization: data:delete covers tasks; deleting a project needs project:delete.
    authorizeUrl: 'https://app.todoist.com/oauth/authorize',
    tokenUrl: 'https://api.todoist.com/oauth/access_token',
    scopes: ['data:read_write', 'data:delete', 'project:delete'],
    scopeSeparator: ',',
    pkce: false,
  }),
  baseUrl: 'https://api.todoist.com/api/v1',
  // https://developer.todoist.com/api/v1/user
  identify: async (ctx) => {
    const me = await ctx.json<{ id: string; email: string }>('/user')
    return { externalId: String(me.id), name: me.email }
  },
  scopes: {
    'todoist:read': 'Read tasks and projects',
    'todoist:write': 'Create and change tasks and projects',
    'todoist:delete': 'Delete tasks and projects',
  },
  actions: {
    // ---- Tasks: https://developer.todoist.com/api/v1/tasks
    listTasks: action({
      method: 'GET',
      path: '/tasks',
      scope: 'todoist:read',
      summary: 'List active tasks',
      input: z.object({ project_id: z.string().optional(), cursor: z.string().optional() }),
      output: z.looseObject({ results: z.array(Task()), next_cursor: z.string().nullable() }),
      run: async (ctx, input) => {
        const qs = new URLSearchParams(Object.entries(input).filter((e): e is [string, string] => e[1] !== undefined))
        const page = await ctx.json<{ results: z.infer<ReturnType<typeof Task>>[]; next_cursor: string | null }>(`/tasks?${qs}`)
        return Array.isArray(page?.results) ? { ...page, results: page.results.map(withRevision) } : page // a malformed page: the output schema answers 502
      },
    }),
    // POST /tasks
    createTask: action({
      method: 'POST',
      path: '/tasks',
      scope: 'todoist:write',
      summary: 'Create a task',
      input: z.object({ content: z.string().min(1).max(500), project_id: Id.optional(), ...taskFields }),
      output: Task(),
      run: async (ctx, task) => withRevision(await ctx.json('/tasks', post(task))),
    }),
    // POST /tasks/{task_id}: only the fields sent change.
    updateTask: action({
      method: 'PATCH',
      path: '/tasks',
      scope: 'todoist:write',
      summary: 'Change a task (only the fields sent)',
      revision: true,
      input: z.object({ id: Id, content: z.string().min(1).max(500).optional(), ...taskFields }),
      output: Task(),
      run: async (ctx, { id, ...task }) => {
        await unchanged(ctx, `/tasks/${id}`)
        return withRevision(await ctx.json(`/tasks/${id}`, post(task)))
      },
    }),
    // POST /tasks/{task_id}/close (204)
    completeTask: action({
      method: 'POST',
      path: '/tasks/complete',
      scope: 'todoist:write',
      summary: 'Complete a task',
      revision: true,
      input: z.object({ id: Id }),
      output: z.object({ id: z.string(), completed: z.literal(true) }),
      run: async (ctx, { id }) => {
        await unchanged(ctx, `/tasks/${id}`)
        await ctx.json(`/tasks/${id}/close`, { method: 'POST' })
        return { id, completed: true as const }
      },
    }),
    // DELETE /tasks/{task_id} (204): its subtasks go too.
    deleteTask: action({
      method: 'DELETE',
      path: '/tasks',
      scope: 'todoist:delete',
      confirm: true,
      summary: 'Delete a task and its subtasks',
      revision: true,
      input: z.object({ id: Id }),
      output: z.object({ id: z.string(), deleted: z.literal(true) }),
      run: async (ctx, { id }) => {
        await unchanged(ctx, `/tasks/${id}`)
        await ctx.json(`/tasks/${id}`, { method: 'DELETE' })
        return { id, deleted: true as const }
      },
    }),

    // ---- Projects: https://developer.todoist.com/api/v1/projects
    // POST /projects
    createProject: action({
      method: 'POST',
      path: '/projects',
      scope: 'todoist:write',
      summary: 'Create a project',
      input: z.object({ name: z.string().min(1).max(120), parent_id: Id.optional(), ...projectFields }),
      output: Project(),
      run: async (ctx, project) => withRevision(await ctx.json('/projects', post(project))),
    }),
    // POST /projects/{project_id}: only the fields sent change.
    updateProject: action({
      method: 'PATCH',
      path: '/projects',
      scope: 'todoist:write',
      summary: 'Change a project (only the fields sent)',
      revision: true,
      input: z.object({ id: Id, name: z.string().min(1).max(120).optional(), ...projectFields }),
      output: Project(),
      run: async (ctx, { id, ...project }) => {
        await unchanged(ctx, `/projects/${id}`)
        return withRevision(await ctx.json(`/projects/${id}`, post(project)))
      },
    }),
    // DELETE /projects/{project_id} (204): its sections and tasks go too.
    deleteProject: action({
      method: 'DELETE',
      path: '/projects',
      scope: 'todoist:delete',
      confirm: true,
      summary: 'Delete a project with all its sections and tasks',
      revision: true,
      input: z.object({ id: Id }),
      output: z.object({ id: z.string(), deleted: z.literal(true) }),
      run: async (ctx, { id }) => {
        await unchanged(ctx, `/projects/${id}`)
        await ctx.json(`/projects/${id}`, { method: 'DELETE' })
        return { id, deleted: true as const }
      },
    }),
  },
  streams: {
    tasks: sync('items'),
    projects: sync('projects'),
  },
})

/** One resource type from the sync endpoint: '*' gets everything, then each sync token gets what changed since. */
function sync(resource: 'items' | 'projects') {
  return stream({
    scope: 'todoist:read',
    every: '15m',
    run: async (ctx, cursor) => {
      const syncToken = (cursor as { syncToken: string } | null)?.syncToken ?? '*'
      const body = new URLSearchParams({ sync_token: syncToken, resource_types: JSON.stringify([resource]) })
      const res = await ctx.json<{ sync_token: string } & Partial<Record<typeof resource, { id: string; is_deleted?: boolean }[]>>>('/sync', { method: 'POST', body })
      const records = (res[resource] ?? []).map((r) => ({ externalId: String(r.id), data: r, deleted: !!r.is_deleted }))
      return { records, cursor: { syncToken: res.sync_token }, done: true }
    },
  })
}
