// Contract tests: each action sends the request Todoist's API v1 reference documents
// (https://developer.todoist.com/api/v1/) and its output schema accepts a documented response.
import { RevisionMismatch } from '@mindspace-hub/sdk'
import { expect, test } from 'vitest'
import { recordingCtx, runAction } from '../testing.ts'
import todoist from './index.ts'

const a = todoist.actions!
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
    const stale = await a[name]!.run(ctx, a[name]!.input!.parse({ id: item.id })).catch((e) => e)
    expect(stale).toBeInstanceOf(RevisionMismatch)
    expect(stale.current).toBe(item.updated_at)
    expect(sent).toEqual([{ method: 'GET', url: path }]) // the check only: nothing written
  }
  // No If-Match: no extra read.
  expect((await runAction(a.completeTask!, { id: task.id }, () => null)).sent).toEqual([{ method: 'POST', url: `/tasks/${task.id}/close` }])
})

test('a list page without its array is passed through, so the output schema refuses it (502), not read as empty', async () => {
  await expect(runAction(a.listTasks!, {}, () => ({ error: 'x' }))).rejects.toThrow()
})
