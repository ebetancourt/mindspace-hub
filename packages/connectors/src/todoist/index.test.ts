// Contract tests: each action sends the request Todoist's API v1 reference documents
// (https://developer.todoist.com/api/v1/) and its output schema accepts a documented response.
import { type Action, RevisionMismatch } from '@mindspace-hub/sdk'
import { expect, test } from 'vitest'
import { recordingCtx, runAction } from '../testing.ts'
import todoist from './index.ts'

const a: Record<string, Action> = todoist.actions!
const task = { id: '6X7rM8997g3RQmvh', content: 'Buy milk', description: '', project_id: '6Jf8VQXxpwv56VQ7', checked: false, priority: 1, labels: [], due: null, user_id: '2671355', updated_at: '2026-12-01T10:00:00.000000Z' }
const project = { id: '6Jf8VQXxpwv56VQ7', name: 'Shopping', color: 'charcoal', is_favorite: false, view_style: 'list', updated_at: '2026-12-02T08:00:00.000000Z' }

test('listTasks: GET /tasks; the page is results and next_cursor', async () => {
  const r = await runAction(a.listTasks!, { project_id: project.id }, () => ({ results: [task], next_cursor: null }))
  expect(r.sent).toEqual([{ method: 'GET', url: `/tasks?project_id=${project.id}` }])
  expect(r.out).toMatchObject({ results: [{ id: task.id }], next_cursor: null })
})

test('createTask: POST /tasks', async () => {
  const r = await runAction(a.createTask!, { content: 'Buy milk', due_string: 'tomorrow', priority: 4 }, () => task)
  expect(r.sent).toEqual([{ method: 'POST', url: '/tasks', contentType: 'application/json', body: { content: 'Buy milk', due_string: 'tomorrow', priority: 4 } }])
  expect(r.out).toMatchObject({ id: task.id, content: 'Buy milk' })
})

test('updateTask: POST /tasks/{id} with only the fields sent', async () => {
  const r = await runAction(a.updateTask!, { id: task.id, content: 'Buy oat milk' }, () => ({ ...task, content: 'Buy oat milk' }))
  expect(r.sent).toEqual([{ method: 'POST', url: `/tasks/${task.id}`, contentType: 'application/json', body: { content: 'Buy oat milk' } }])
})

test('completeTask: POST /tasks/{id}/close (204)', async () => {
  const r = await runAction(a.completeTask!, { id: task.id }, () => null)
  expect(r.sent).toEqual([{ method: 'POST', url: `/tasks/${task.id}/close` }])
  expect(r.out).toEqual({ id: task.id, completed: true })
})

test('deleteTask: DELETE /tasks/{id} (204), confirmed, with the delete scope', async () => {
  const r = await runAction(a.deleteTask!, { id: task.id }, () => null)
  expect(r.sent).toEqual([{ method: 'DELETE', url: `/tasks/${task.id}` }])
  expect(r.out).toEqual({ id: task.id, deleted: true })
  expect(a.deleteTask).toMatchObject({ confirm: true, scope: 'todoist:delete' })
})

test('createProject, updateProject: POST /projects and /projects/{id}', async () => {
  const created = await runAction(a.createProject!, { name: 'Shopping', color: 'charcoal' }, () => project)
  expect(created.sent).toEqual([{ method: 'POST', url: '/projects', contentType: 'application/json', body: { name: 'Shopping', color: 'charcoal' } }])
  expect(created.out).toMatchObject({ id: project.id, name: 'Shopping' })
  const updated = await runAction(a.updateProject!, { id: project.id, is_favorite: true }, () => ({ ...project, is_favorite: true }))
  expect(updated.sent).toEqual([{ method: 'POST', url: `/projects/${project.id}`, contentType: 'application/json', body: { is_favorite: true } }])
})

test('deleteProject: DELETE /projects/{id} (204), confirmed', async () => {
  const r = await runAction(a.deleteProject!, { id: project.id }, () => null)
  expect(r.sent).toEqual([{ method: 'DELETE', url: `/projects/${project.id}` }])
  expect(a.deleteProject).toMatchObject({ confirm: true, scope: 'todoist:delete' })
})

test('an id that would reach another endpoint is refused', () => {
  for (const name of ['updateTask', 'completeTask', 'deleteTask', 'updateProject', 'deleteProject'] as const) {
    expect(a[name]!.input!.safeParse({ id: '../projects/x' }).success).toBe(false)
  }
})

test("revisions are updated_at: reads carry them; with If-Match a write first reads the item, and a stale one never writes", async () => {
  const list = await runAction(a.listTasks!, {}, () => ({ results: [task], next_cursor: null }))
  expect(list.out).toMatchObject({ results: [{ id: task.id, revision: task.updated_at }] })
  const cases = [
    ['updateTask', `/tasks/${task.id}`, task],
    ['completeTask', `/tasks/${task.id}`, task],
    ['deleteTask', `/tasks/${task.id}`, task],
    ['updateProject', `/projects/${project.id}`, project],
    ['deleteProject', `/projects/${project.id}`, project],
  ] as const
  for (const [name, path, item] of cases) {
    expect(a[name]!.revision).toBe(true)
    const answer = (req: { method: string }) => (req.method === 'GET' ? item : name.startsWith('update') ? item : null)
    const ok = await runAction(a[name]!, { id: item.id }, answer, item.updated_at)
    expect(ok.sent.map((r) => `${r.method} ${r.url}`)[0]).toBe(`GET ${path}`)
    expect(ok.sent).toHaveLength(2)
    const { ctx, sent } = recordingCtx(answer, '2026-01-01T00:00:00.000000Z')
    const stale = await a[name]!.run(ctx, a[name]!.input!.parse({ id: item.id })).catch((e: RevisionMismatch) => e)
    expect(stale).toBeInstanceOf(RevisionMismatch)
    expect((stale as RevisionMismatch).current).toBe(item.updated_at)
    expect(sent).toEqual([{ method: 'GET', url: path }]) // the check only: nothing written
  }
  // No If-Match: no extra read.
  expect((await runAction(a.completeTask!, { id: task.id }, () => null)).sent).toEqual([{ method: 'POST', url: `/tasks/${task.id}/close` }])
})

test('a list page without its array is passed through, so the output schema refuses it (502), not read as empty', async () => {
  await expect(runAction(a.listTasks!, {}, () => ({ error: 'x' }))).rejects.toThrow()
})

const section = { id: '6Jf8VQXxpwv56VQ8', name: 'Groceries', project_id: project.id, order: 1, updated_at: '2026-12-03T08:00:00.000000Z' }
const label = { id: '2156154810', name: 'Food', color: 'charcoal', order: 1, is_favorite: false }
const comment = { id: '6X7rfFVPjhvv84XG', content: 'Need one bottle', task_id: task.id, posted_at: '2026-12-04T08:00:00.000000Z' }
const reminder = { id: '6X7rfEWvP2W4RHgr', item_id: task.id, type: 'relative', minute_offset: 30, due: null }
const event = { object_type: 'item', object_id: task.id, event_type: 'added', event_date: '2026-12-01T10:00:00.000000Z' }
const page = (x: unknown) => ({ results: [x], next_cursor: null })
const json = 'application/json'

// [action, input, Todoist's answer, the request it sends]
const cases: [string, Record<string, unknown>, unknown, { method: string; url: string; body?: unknown }][] = [
  ['listTasks', { section_id: section.id, label: 'Food', limit: '200', cursor: 'c1' }, page(task), { method: 'GET', url: `/tasks?section_id=${section.id}&label=Food&cursor=c1&limit=200` }],
  ['filterTasks', { query: 'today | overdue', lang: 'en' }, page(task), { method: 'GET', url: '/tasks/filter?query=today+%7C+overdue&lang=en' }],
  ['listCompletedTasks', { since: '2026-12-01T00:00:00Z', until: '2026-12-08T00:00:00Z', project_id: project.id }, { items: [task], next_cursor: null }, { method: 'GET', url: `/tasks/completed/by_completion_date?since=2026-12-01T00%3A00%3A00Z&until=2026-12-08T00%3A00%3A00Z&project_id=${project.id}` }],
  ['getTask', { id: task.id }, task, { method: 'GET', url: `/tasks/${task.id}` }],
  ['moveTask', { id: task.id, section_id: section.id }, { ...task, section_id: section.id }, { method: 'POST', url: `/tasks/${task.id}/move`, body: { section_id: section.id } }],
  ['reopenTask', { id: task.id }, null, { method: 'POST', url: `/tasks/${task.id}/reopen` }],
  ['listProjects', {}, page(project), { method: 'GET', url: '/projects' }],
  ['listArchivedProjects', { limit: '50' }, page(project), { method: 'GET', url: '/projects/archived?limit=50' }],
  ['getProject', { id: project.id }, project, { method: 'GET', url: `/projects/${project.id}` }],
  ['archiveProject', { id: project.id }, project, { method: 'POST', url: `/projects/${project.id}/archive` }],
  ['unarchiveProject', { id: project.id }, project, { method: 'POST', url: `/projects/${project.id}/unarchive` }],
  ['listSections', { project_id: project.id }, page(section), { method: 'GET', url: `/sections?project_id=${project.id}` }],
  ['listArchivedSections', { project_id: project.id }, { sections: [section], has_more: false, next_cursor: null }, { method: 'GET', url: `/sections/archived?project_id=${project.id}` }],
  ['getSection', { id: section.id }, section, { method: 'GET', url: `/sections/${section.id}` }],
  ['createSection', { name: 'Groceries', project_id: project.id }, section, { method: 'POST', url: '/sections', body: { name: 'Groceries', project_id: project.id } }],
  ['updateSection', { id: section.id, name: 'Food' }, section, { method: 'POST', url: `/sections/${section.id}`, body: { name: 'Food' } }],
  ['deleteSection', { id: section.id }, null, { method: 'DELETE', url: `/sections/${section.id}` }],
  ['listLabels', {}, page(label), { method: 'GET', url: '/labels' }],
  ['getLabel', { id: label.id }, label, { method: 'GET', url: `/labels/${label.id}` }],
  ['createLabel', { name: 'Food', color: 'charcoal' }, label, { method: 'POST', url: '/labels', body: { name: 'Food', color: 'charcoal' } }],
  ['updateLabel', { id: label.id, is_favorite: true }, label, { method: 'POST', url: `/labels/${label.id}`, body: { is_favorite: true } }],
  ['deleteLabel', { id: label.id }, null, { method: 'DELETE', url: `/labels/${label.id}` }],
  ['listComments', { task_id: task.id }, page(comment), { method: 'GET', url: `/comments?task_id=${task.id}` }],
  ['getComment', { id: comment.id }, comment, { method: 'GET', url: `/comments/${comment.id}` }],
  ['createComment', { content: 'Need one bottle', task_id: task.id }, comment, { method: 'POST', url: '/comments', body: { content: 'Need one bottle', task_id: task.id } }],
  ['updateComment', { id: comment.id, content: 'Two' }, comment, { method: 'POST', url: `/comments/${comment.id}`, body: { content: 'Two' } }],
  ['deleteComment', { id: comment.id }, null, { method: 'DELETE', url: `/comments/${comment.id}` }],
  ['listReminders', { task_id: task.id }, page(reminder), { method: 'GET', url: `/reminders?task_id=${task.id}` }],
  ['getReminder', { id: reminder.id }, reminder, { method: 'GET', url: `/reminders/${reminder.id}` }],
  ['createReminder', { task_id: task.id, reminder_type: 'relative', minute_offset: 30 }, reminder, { method: 'POST', url: '/reminders', body: { task_id: task.id, reminder_type: 'relative', minute_offset: 30 } }],
  ['updateReminder', { id: reminder.id, minute_offset: 60 }, reminder, { method: 'POST', url: `/reminders/${reminder.id}`, body: { minute_offset: 60 } }],
  ['deleteReminder', { id: reminder.id }, null, { method: 'DELETE', url: `/reminders/${reminder.id}` }],
  ['listActivity', { object_type: 'item', event_type: 'completed', date_from: '2026-12-01T00:00:00Z' }, page(event), { method: 'GET', url: '/activities?object_type=item&event_type=completed&date_from=2026-12-01T00%3A00%3A00Z' }],
]

test.each(cases)('%s sends the documented request and accepts the documented answer', async (name, input, answer, want) => {
  const r = await runAction(a[name]!, input, () => answer)
  expect(r.sent).toEqual([{ ...want, ...(want.body !== undefined && { contentType: json }) }])
})

test('listInbox: the project /user names as the inbox, with its id beside the page', async () => {
  const r = await runAction(a.listInbox!, { limit: '200' }, (req) => (req.url === '/user' ? { id: '1', inbox_project_id: project.id } : page(task)))
  expect(r.sent.map((x) => x.url)).toEqual(['/user', `/tasks?project_id=${project.id}&limit=200`])
  expect(r.out).toMatchObject({ inbox_project_id: project.id, results: [{ id: task.id, revision: task.updated_at }] })
})

test('every DELETE is confirmed with the delete scope; every other write and only writes on an existing item take If-Match', () => {
  for (const [name, x] of Object.entries(a)) {
    if (x.method === 'DELETE') expect(x, name).toMatchObject({ confirm: true, scope: 'todoist:delete' })
    else expect(x.confirm, name).toBeFalsy()
    const onExisting = x.method !== 'GET' && !['createTask', 'createProject', 'createSection', 'createLabel', 'createComment', 'createReminder', 'reopenTask'].includes(name)
    expect(!!x.revision, name).toBe(onExisting)
  }
})

test('inputs Todoist would refuse are refused here', () => {
  const bad: [string, unknown][] = [
    ['moveTask', { id: task.id }],
    ['moveTask', { id: task.id, project_id: project.id, section_id: section.id }],
    ['listComments', {}],
    ['listComments', { task_id: task.id, project_id: project.id }],
    ['createComment', { content: 'x' }],
    ['listTasks', { limit: '201' }],
    ['listTasks', { limit: '0' }],
    ['filterTasks', {}],
    ['listCompletedTasks', { since: '2026-12-01T00:00:00Z' }],
    ['listArchivedSections', {}],
    ['getLabel', { id: '../labels' }],
  ]
  for (const [name, input] of bad) expect(a[name]!.input!.safeParse(input).success, `${name} ${JSON.stringify(input)}`).toBe(false)
})

test('labels, comments and reminders have no updated_at: their revision is a hash, the same from a list and a read, and any change moves it', async () => {
  const listed = (await runAction(a.listLabels!, {}, () => page(label))).out as { results: { revision: string }[] }
  const got = (await runAction(a.getLabel!, { id: label.id }, () => label)).out as { revision: string }
  expect(got.revision).toBe(listed.results[0]!.revision)
  const changed = (await runAction(a.getLabel!, { id: label.id }, () => ({ ...label, color: 'red' }))).out as { revision: string }
  expect(changed.revision).not.toBe(got.revision)
  // Key order doesn't matter.
  const reordered = Object.fromEntries(Object.entries(label).reverse())
  expect(((await runAction(a.getLabel!, { id: label.id }, () => reordered)).out as { revision: string }).revision).toBe(got.revision)
  // And it guards a write like any revision.
  const { ctx, sent } = recordingCtx(() => ({ ...label, color: 'red' }), got.revision)
  await expect(a.deleteLabel!.run(ctx, { id: label.id })).rejects.toBeInstanceOf(RevisionMismatch)
  expect(sent).toEqual([{ method: 'GET', url: `/labels/${label.id}` }])
})

test('every revision action checks If-Match before it writes: a stale revision sends only the read', async () => {
  const extra: Record<string, object> = { moveTask: { project_id: project.id }, updateComment: { content: 'x' } }
  const revisioned = Object.entries(a).filter(([, x]) => x.revision)
  expect(revisioned.length).toBe(16)
  for (const [name, x] of revisioned) {
    const { ctx, sent } = recordingCtx(() => ({ id: 'x1', content: 'c', name: 'n', updated_at: '2026-12-01T10:00:00.000000Z' }), 'stale')
    await expect(x.run(ctx, x.input!.parse({ id: 'x1', ...extra[name] })), name).rejects.toBeInstanceOf(RevisionMismatch)
    expect(sent, name).toHaveLength(1)
    expect(sent[0]!.method, name).toBe('GET')
    expect(sent[0]!.url, name).toMatch(/\/x1$/)
  }
})

test('a task update can clear its deadline and duration with null; a reminder update takes no type', () => {
  expect(a.updateTask!.input!.safeParse({ id: task.id, deadline_date: null, duration: null, duration_unit: null }).success).toBe(true)
  expect(a.updateReminder!.input!.parse({ id: reminder.id, reminder_type: 'absolute', minute_offset: 5 })).toEqual({ id: reminder.id, minute_offset: 5 })
  expect(a.createProject!.input!.parse({ name: 'Board', view_style: 'board' })).toEqual({ name: 'Board', view_style: 'board' })
})
