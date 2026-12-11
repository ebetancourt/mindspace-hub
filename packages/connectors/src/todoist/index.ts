import { createHash } from 'node:crypto'
import { action, type Ctx, defineConnector, oauth2, RevisionMismatch, stream, z } from '@mindspace-hub/sdk'

// Todoist API v1: https://developer.todoist.com/api/v1/ (one page per resource: tasks.md, projects.md, sections.md, …).
// New OAuth apps get 1-hour access tokens with rotating refresh tokens; buildCtx refreshes and stores the new one.

// IDs go into upstream paths, so only URL-safe characters: an id like "../x" must not reach another endpoint.
const Id = z.string().regex(/^[\w-]{1,64}$/, 'letters, digits, _ and - only')

const Due = z.looseObject({ date: z.string().nullish(), string: z.string().nullish() })
/** Every item carries `revision`: send it as If-Match to write only if the item is unchanged since this read. */
const Revision = { revision: z.string().optional() }
const Task = () =>
  z.looseObject({
    id: z.string(),
    content: z.string(),
    description: z.string().optional(),
    project_id: z.string().optional(),
    section_id: z.string().nullable().optional(),
    parent_id: z.string().nullable().optional(),
    checked: z.boolean().optional(),
    priority: z.number().optional(),
    labels: z.array(z.string()).optional(),
    due: Due.nullable().optional(),
    updated_at: z.string().nullable().optional(),
    ...Revision,
  })
const Project = () =>
  z.looseObject({ id: z.string(), name: z.string(), color: z.string().optional(), is_favorite: z.boolean().optional(), updated_at: z.string().nullable().optional(), ...Revision })
const Section = () => z.looseObject({ id: z.string(), name: z.string(), project_id: z.string().optional(), updated_at: z.string().nullable().optional(), ...Revision })
const Label = () => z.looseObject({ id: z.string(), name: z.string(), color: z.string().optional(), is_favorite: z.boolean().optional(), ...Revision })
const Comment = () => z.looseObject({ id: z.string(), content: z.string(), posted_at: z.string().nullable().optional(), ...Revision })
const Reminder = () => z.looseObject({ id: z.string(), item_id: z.string().optional(), type: z.string().optional(), minute_offset: z.number().nullable().optional(), due: Due.nullable().optional(), ...Revision })
const Event = () => z.looseObject({ object_type: z.string(), object_id: z.string().optional(), event_type: z.string(), event_date: z.string().optional() })
/** A cursor page: https://developer.todoist.com/api/v1/ (Pagination). */
const Page = <T extends z.ZodType>(item: T) => z.looseObject({ results: z.array(item), next_cursor: z.string().nullable() })
const paging = {
  cursor: z.string().min(1).max(1024).optional(),
  /** 1-200, default 50. A query string, so a string of digits. */
  limit: z.string().regex(/^([1-9]\d?|1\d\d|200)$/, '1 to 200').optional(),
}

/** Labels, comments and reminders have no `updated_at`: their revision is a hash of the item, so any change counts. */
function hashOf(x: unknown) {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).filter((k) => k !== 'revision').sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])])) : v
  return createHash('sha256').update(JSON.stringify(canonical(x))).digest('base64url').slice(0, 32)
}
/** An item's revision: when it last changed, or a hash of it where Todoist keeps no such time. */
const revisionOf = (x: { updated_at?: unknown }) => (typeof x.updated_at === 'string' ? x.updated_at : hashOf(x))
const withRevision = <T,>(x: T): T => ({ ...x, revision: revisionOf(x as { updated_at?: unknown }) })
/** A page's items with their revisions. A malformed page is passed on as it is, so the output schema answers 502. */
const revised = <P,>(page: P, key: 'results' | 'items' | 'sections'): P => {
  const items = (page as Record<string, unknown> | null)?.[key]
  return Array.isArray(items) ? { ...page, [key]: items.map(withRevision) } : page
}

/**
 * If-Match for Todoist, which has no conditional write: read the item, and refuse if its revision isn't the caller's.
 * ponytail: not atomic. A change that lands between this read and the write is overwritten (docs/threat-model.md);
 * Todoist would need a conditional write for better.
 */
async function unchanged(ctx: Ctx, path: string) {
  if (ctx.ifMatch === undefined) return
  const current = revisionOf(await ctx.json<{ updated_at?: unknown }>(path))
  if (current !== ctx.ifMatch) throw new RevisionMismatch(current)
}

const taskFields = {
  description: z.string().max(16_384).optional(),
  labels: z.array(z.string()).max(100).optional(),
  /** 1 (normal) to 4 (urgent). */
  priority: z.number().int().min(1).max(4).optional(),
  /** Natural language, e.g. "tomorrow at 9"; "no date" clears the due date. */
  due_string: z.string().max(500).optional(),
  due_date: z.iso.date().optional(),
  due_datetime: z.iso.datetime({ offset: true }).optional(),
  /** null clears it, as for duration. */
  deadline_date: z.iso.date().nullable().optional(),
  duration: z.number().int().min(1).nullable().optional(),
  duration_unit: z.enum(['minute', 'day']).nullable().optional(),
}
const projectFields = { color: z.string().max(50).optional(), is_favorite: z.boolean().optional(), view_style: z.enum(['list', 'board', 'calendar']).optional() }
const labelFields = { color: z.string().max(50).optional(), is_favorite: z.boolean().optional() }
/** What a reminder's update takes; a create also takes its type. */
const reminderFields = {
  minute_offset: z.number().int().min(0).optional(),
  due: z.object({ date: z.string().max(64).optional(), string: z.string().max(500).optional(), timezone: z.string().max(64).optional() }).optional(),
}
/** Exactly one of `task_id` or `project_id` (comments hang off one or the other). */
const oneParent = (x: { task_id?: string; project_id?: string }) => (x.task_id === undefined) !== (x.project_id === undefined)

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const query = (input: Record<string, string | undefined>) => {
  const qs = new URLSearchParams(Object.entries(input).filter((e): e is [string, string] => e[1] !== undefined)).toString()
  return qs && `?${qs}`
}

/** GET one item: /{route} with `id` in the query, from /{upstream}/{id}. */
const getOne = <T extends z.ZodType>(route: string, upstream: string, noun: string, item: T) =>
  action({
    method: 'GET',
    path: route,
    scope: 'todoist:read',
    summary: `Get one ${noun}`,
    input: z.object({ id: Id }),
    output: item,
    run: async (ctx, { id }) => withRevision(await ctx.json(`${upstream}/${id}`)),
  })
/** List a resource: cursor pages, each item with its revision. */
const listOf = <T extends z.ZodType, F extends z.ZodRawShape>(path: string, upstream: string, summary: string, item: T, filters: F) =>
  action({
    method: 'GET',
    path,
    scope: 'todoist:read',
    summary,
    input: z.object({ ...filters, ...paging }),
    output: Page(item),
    run: async (ctx, input) => revised(await ctx.json(`${upstream}${query(input as Record<string, string | undefined>)}`), 'results'),
  })
/** Change an item (only the fields sent): POST /{upstream}/{id}, honouring If-Match. */
const updateOne = <T extends z.ZodType, F extends z.ZodRawShape>(path: string, upstream: string, noun: string, item: T, fields: F) =>
  action({
    method: 'PATCH',
    path,
    scope: 'todoist:write',
    summary: `Change a ${noun} (only the fields sent)`,
    revision: true,
    input: z.object({ id: Id, ...fields }),
    output: item,
    run: async (ctx, input) => {
      const { id, ...rest } = input as { id: string }
      await unchanged(ctx, `${upstream}/${id}`)
      return withRevision(await ctx.json(`${upstream}/${id}`, post(rest)))
    },
  })
/** DELETE /{upstream}/{id} (204), confirmed, honouring If-Match. */
const deleteOne = (path: string, upstream: string, summary: string) =>
  action({
    method: 'DELETE',
    path,
    scope: 'todoist:delete',
    confirm: true,
    revision: true,
    summary,
    input: z.object({ id: Id }),
    output: z.object({ id: z.string(), deleted: z.literal(true) }),
    run: async (ctx, { id }) => {
      await unchanged(ctx, `${upstream}/${id}`)
      await ctx.json(`${upstream}/${id}`, { method: 'DELETE' })
      return { id, deleted: true as const }
    },
  })
/** POST /{upstream}/{id}/{verb}, honouring If-Match. `answer` is the item Todoist returns, or null for a 204. */
const verbOne = <T extends z.ZodType>(path: string, upstream: string, verb: string, summary: string, output: T, answer: (id: string, out: unknown) => unknown, revision = true) =>
  action({
    method: 'POST',
    path,
    scope: 'todoist:write',
    summary,
    ...(revision && { revision: true }),
    input: z.object({ id: Id }),
    output,
    run: async (ctx, { id }) => {
      await unchanged(ctx, `${upstream}/${id}`)
      return answer(id, await ctx.json(`${upstream}/${id}/${verb}`, { method: 'POST' })) as z.infer<T>
    },
  })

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
    'todoist:read': 'Read tasks, projects, sections, labels, comments, reminders and activity',
    'todoist:write': 'Create and change tasks, projects, sections, labels, comments and reminders',
    'todoist:delete': 'Delete tasks, projects, sections, labels, comments and reminders',
  },
  // Each action cites its page of https://developer.todoist.com/api/v1/. Ids go in the input (no path parameters).
  actions: {
    // ---- Tasks: tasks.md
    listTasks: listOf('/tasks', '/tasks', 'List active tasks', Task(), {
      project_id: Id.optional(),
      section_id: Id.optional(),
      parent_id: Id.optional(),
      label: z.string().max(128).optional(),
    }),
    // The inbox is the project /user names as inbox_project_id.
    listInbox: action({
      method: 'GET',
      path: '/tasks/inbox',
      scope: 'todoist:read',
      summary: 'List the tasks in the inbox',
      input: z.object(paging),
      output: Page(Task()).extend({ inbox_project_id: z.string() }),
      run: async (ctx, input) => {
        const { inbox_project_id } = await ctx.json<{ inbox_project_id: string }>('/user')
        const page = await ctx.json<{ results: z.infer<ReturnType<typeof Task>>[]; next_cursor: string | null }>(`/tasks${query({ project_id: inbox_project_id, ...input })}`)
        return { ...revised(page, 'results'), inbox_project_id }
      },
    }),
    // GET /tasks/filter: Todoist's filter language, e.g. "today | overdue".
    filterTasks: listOf('/tasks/filter', '/tasks/filter', 'List tasks matching a filter query', Task(), {
      query: z.string().min(1).max(1024),
      lang: z.string().max(16).optional(),
    }),
    // GET /tasks/completed/by_completion_date: completed between `since` (inclusive) and `until` (exclusive).
    listCompletedTasks: action({
      method: 'GET',
      path: '/tasks/completed',
      scope: 'todoist:read',
      summary: 'List tasks completed in a time range',
      input: z.object({
        since: z.iso.datetime({ offset: true }),
        until: z.iso.datetime({ offset: true }),
        project_id: Id.optional(),
        section_id: Id.optional(),
        parent_id: Id.optional(),
        filter_query: z.string().min(1).max(1024).optional(),
        filter_lang: z.string().max(16).optional(),
        ...paging,
      }),
      output: z.looseObject({ items: z.array(Task()), next_cursor: z.string().nullable().optional() }),
      run: async (ctx, input) => revised(await ctx.json(`/tasks/completed/by_completion_date${query(input)}`), 'items'),
    }),
    getTask: getOne('/task', '/tasks', 'active task', Task()),
    // POST /tasks
    createTask: action({
      method: 'POST',
      path: '/tasks',
      scope: 'todoist:write',
      summary: 'Create a task',
      input: z.object({ content: z.string().min(1).max(500), project_id: Id.optional(), section_id: Id.optional(), parent_id: Id.optional(), ...taskFields }),
      output: Task(),
      run: async (ctx, task) => withRevision(await ctx.json('/tasks', post(task))),
    }),
    // POST /tasks/{task_id}: only the fields sent change. Moving is moveTask.
    updateTask: updateOne('/tasks', '/tasks', 'task', Task(), { content: z.string().min(1).max(500).optional(), ...taskFields }),
    // POST /tasks/{task_id}/move: to exactly one of a project, a section or a parent task.
    moveTask: action({
      method: 'POST',
      path: '/tasks/move',
      scope: 'todoist:write',
      summary: 'Move a task to a project, a section or under another task',
      revision: true,
      input: z
        .object({ id: Id, project_id: Id.optional(), section_id: Id.optional(), parent_id: Id.optional() })
        .refine((x) => [x.project_id, x.section_id, x.parent_id].filter((v) => v !== undefined).length === 1, 'set exactly one of project_id, section_id or parent_id'),
      output: Task(),
      run: async (ctx, { id, ...to }) => {
        await unchanged(ctx, `/tasks/${id}`)
        return withRevision(await ctx.json(`/tasks/${id}/move`, post(to)))
      },
    }),
    // POST /tasks/{task_id}/close (204)
    completeTask: verbOne('/tasks/complete', '/tasks', 'close', 'Complete a task', z.object({ id: z.string(), completed: z.literal(true) }), (id) => ({ id, completed: true })),
    // POST /tasks/{task_id}/reopen (204). No If-Match: GET /tasks/{id} doesn't return a completed task, so there is no revision to compare.
    reopenTask: verbOne('/tasks/reopen', '/tasks', 'reopen', 'Reopen a completed task', z.object({ id: z.string(), reopened: z.literal(true) }), (id) => ({ id, reopened: true }), false),
    // DELETE /tasks/{task_id} (204): its subtasks go too.
    deleteTask: deleteOne('/tasks', '/tasks', 'Delete a task and its subtasks'),

    // ---- Projects: projects.md
    listProjects: listOf('/projects', '/projects', 'List active projects', Project(), {}),
    listArchivedProjects: listOf('/projects/archived', '/projects/archived', 'List archived projects', Project(), {}),
    getProject: getOne('/project', '/projects', 'project', Project()),
    // POST /projects
    createProject: action({
      method: 'POST',
      path: '/projects',
      scope: 'todoist:write',
      summary: 'Create a project',
      input: z.object({ name: z.string().min(1).max(120), parent_id: Id.optional(), description: z.string().max(16_384).optional(), ...projectFields }),
      output: Project(),
      run: async (ctx, project) => withRevision(await ctx.json('/projects', post(project))),
    }),
    // POST /projects/{project_id}: only the fields sent change.
    updateProject: updateOne('/projects', '/projects', 'project', Project(), { name: z.string().min(1).max(120).optional(), description: z.string().max(16_384).optional(), ...projectFields }),
    // POST /projects/{project_id}/archive and /unarchive: each answers the project.
    archiveProject: verbOne('/projects/archive', '/projects', 'archive', 'Archive a project', Project(), (_, out) => withRevision(out)),
    unarchiveProject: verbOne('/projects/unarchive', '/projects', 'unarchive', 'Unarchive a project', Project(), (_, out) => withRevision(out)),
    // DELETE /projects/{project_id} (204): its sections and tasks go too.
    deleteProject: deleteOne('/projects', '/projects', 'Delete a project with all its sections and tasks'),

    // ---- Sections: sections.md
    listSections: listOf('/sections', '/sections', 'List sections', Section(), { project_id: Id.optional() }),
    // GET /sections/archived: one project's, as {sections, has_more, next_cursor}.
    listArchivedSections: action({
      method: 'GET',
      path: '/sections/archived',
      scope: 'todoist:read',
      summary: "List a project's archived sections",
      input: z.object({ project_id: Id, ...paging }),
      output: z.looseObject({ sections: z.array(Section()), has_more: z.boolean().optional(), next_cursor: z.string().nullable().optional() }),
      run: async (ctx, input) => revised(await ctx.json(`/sections/archived${query(input)}`), 'sections'),
    }),
    getSection: getOne('/section', '/sections', 'section', Section()),
    createSection: action({
      method: 'POST',
      path: '/sections',
      scope: 'todoist:write',
      summary: 'Create a section in a project',
      input: z.object({ name: z.string().min(1).max(2048), project_id: Id, description: z.string().max(16_384).optional() }),
      output: Section(),
      run: async (ctx, section) => withRevision(await ctx.json('/sections', post(section))),
    }),
    updateSection: updateOne('/sections', '/sections', 'section', Section(), { name: z.string().min(1).max(2048).optional(), description: z.string().max(16_384).optional() }),
    // DELETE /sections/{section_id} (204): its tasks go too.
    deleteSection: deleteOne('/sections', '/sections', 'Delete a section and its tasks'),

    // ---- Labels (personal): labels.md
    listLabels: listOf('/labels', '/labels', 'List personal labels', Label(), {}),
    getLabel: getOne('/label', '/labels', 'label', Label()),
    createLabel: action({
      method: 'POST',
      path: '/labels',
      scope: 'todoist:write',
      summary: 'Create a personal label',
      input: z.object({ name: z.string().min(1).max(128), ...labelFields }),
      output: Label(),
      run: async (ctx, label) => withRevision(await ctx.json('/labels', post(label))),
    }),
    updateLabel: updateOne('/labels', '/labels', 'label', Label(), { name: z.string().min(1).max(128).optional(), ...labelFields }),
    // DELETE /labels/{label_id} (204): it comes off every task.
    deleteLabel: deleteOne('/labels', '/labels', 'Delete a personal label (it comes off every task)'),

    // ---- Comments: comments.md
    listComments: action({
      method: 'GET',
      path: '/comments',
      scope: 'todoist:read',
      summary: "List a task's or a project's comments",
      input: z.object({ task_id: Id.optional(), project_id: Id.optional(), ...paging }).refine(oneParent, 'set exactly one of task_id or project_id'),
      output: Page(Comment()),
      run: async (ctx, input) => revised(await ctx.json(`/comments${query(input)}`), 'results'),
    }),
    getComment: getOne('/comment', '/comments', 'comment', Comment()),
    createComment: action({
      method: 'POST',
      path: '/comments',
      scope: 'todoist:write',
      summary: 'Comment on a task or a project',
      input: z.object({ content: z.string().min(1).max(15_000), task_id: Id.optional(), project_id: Id.optional() }).refine(oneParent, 'set exactly one of task_id or project_id'),
      output: Comment(),
      run: async (ctx, comment) => withRevision(await ctx.json('/comments', post(comment))),
    }),
    updateComment: updateOne('/comments', '/comments', 'comment', Comment(), { content: z.string().min(1).max(15_000) }),
    deleteComment: deleteOne('/comments', '/comments', 'Delete a comment'),

    // ---- Reminders: reminders.md (some plans can't add them: Todoist answers 403)
    listReminders: listOf('/reminders', '/reminders', 'List reminders', Reminder(), { task_id: Id.optional() }),
    getReminder: getOne('/reminder', '/reminders', 'reminder', Reminder()),
    createReminder: action({
      method: 'POST',
      path: '/reminders',
      scope: 'todoist:write',
      summary: 'Add a reminder to a task',
      /** Absolute: at `due`. Relative: `minute_offset` minutes before the task is due. */
      input: z.object({ task_id: Id, reminder_type: z.enum(['absolute', 'relative']).optional(), ...reminderFields }),
      output: Reminder(),
      run: async (ctx, reminder) => withRevision(await ctx.json('/reminders', post(reminder))),
    }),
    updateReminder: updateOne('/reminders', '/reminders', 'reminder', Reminder(), reminderFields),
    deleteReminder: deleteOne('/reminders', '/reminders', 'Delete a reminder'),

    // ---- Activity log: activity.md
    listActivity: listOf('/activity', '/activities', 'List activity events', Event(), {
      object_type: z.enum(['project', 'item', 'note', 'section']).optional(),
      object_id: Id.optional(),
      parent_project_id: Id.optional(),
      parent_item_id: Id.optional(),
      /** e.g. added, updated, completed; a leading ! excludes it. */
      event_type: z.string().max(64).optional(),
      date_from: z.iso.datetime({ offset: true }).optional(),
      date_to: z.iso.datetime({ offset: true }).optional(),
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
