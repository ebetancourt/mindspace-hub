# Todoist's surface

Todoist's read and write actions (#67), mounted like every connector action ([gateway-actions.md](gateway-actions.md)) at `/v1/todoist/{connectionId}{path}` and listed as hub MCP tools ([hub-mcp.md](hub-mcp.md)). Source: `packages/connectors/src/todoist/index.ts`, each action citing its page of the [API v1 reference](https://developer.todoist.com/api/v1/). Scopes stay three: `todoist:read`, `todoist:write`, `todoist:delete`.

## Sub-features

Ids go in the input (no path parameters), `[A-Za-z0-9_-]` only. A GET's input is its query string, so `limit` is a string of digits, 1-200 (Todoist's default 50). Lists answer Todoist's cursor page `{results, next_cursor}` unless noted.

| Action | Route | Upstream (`https://api.todoist.com/api/v1`) |
| --- | --- | --- |
| `listTasks` | `GET /tasks` (`project_id`, `section_id`, `parent_id`, `label`, `cursor`, `limit`) | `GET /tasks` |
| `listInbox` | `GET /tasks/inbox` (`cursor`, `limit`) | `GET /user` for `inbox_project_id`, then `GET /tasks?project_id=`; the page carries `inbox_project_id` |
| `filterTasks` | `GET /tasks/filter` (`query` 1-1024, `lang`, `cursor`, `limit`) | `GET /tasks/filter` |
| `listCompletedTasks` | `GET /tasks/completed` (`since`, `until` required ISO times; `project_id`, `section_id`, `parent_id`, `filter_query`, `filter_lang`, `cursor`, `limit`) | `GET /tasks/completed/by_completion_date`, answering `{items, next_cursor}` |
| `getTask` | `GET /task?id=` | `GET /tasks/{id}` (active tasks only) |
| `createTask` | `POST /tasks` `{content, project_id?, section_id?, parent_id?, description?, labels?, priority?, due_string?, due_date?, due_datetime?, deadline_date?, duration?, duration_unit?}` (`due_string: "no date"` clears a due date; `null` clears `deadline_date` and the duration) | `POST /tasks` |
| `updateTask` | `PATCH /tasks` `{id, …the same fields, no parents}` | `POST /tasks/{id}` |
| `moveTask` | `POST /tasks/move` `{id}` + exactly one of `project_id`, `section_id`, `parent_id` | `POST /tasks/{id}/move` |
| `completeTask` | `POST /tasks/complete` `{id}` → `{id, completed: true}` | `POST /tasks/{id}/close` (204) |
| `reopenTask` | `POST /tasks/reopen` `{id}` → `{id, reopened: true}` | `POST /tasks/{id}/reopen` (204) |
| `deleteTask` | `DELETE /tasks` `{id}` | `DELETE /tasks/{id}` (204) |
| `listProjects`, `listArchivedProjects` | `GET /projects`, `GET /projects/archived` (`cursor`, `limit`) | the same |
| `getProject` | `GET /project?id=` | `GET /projects/{id}` |
| `createProject`, `updateProject`, `deleteProject` | `POST`, `PATCH`, `DELETE /projects` (`name`, `color`, `is_favorite`, `view_style` list\|board\|calendar, `description`; `parent_id` on create) | `POST /projects`, `POST`/`DELETE /projects/{id}` |
| `archiveProject`, `unarchiveProject` | `POST /projects/archive`, `/projects/unarchive` `{id}` → the project | `POST /projects/{id}/archive`, `/unarchive` |
| `listSections` | `GET /sections` (`project_id`, `cursor`, `limit`) | `GET /sections` |
| `listArchivedSections` | `GET /sections/archived` (`project_id` required, `cursor`, `limit`) | the same, answering `{sections, has_more, next_cursor}` |
| `getSection`, `createSection`, `updateSection`, `deleteSection` | `GET /section?id=`; `POST`, `PATCH`, `DELETE /sections` (`{name, project_id, description?}` to create) | `/sections`, `/sections/{id}` |
| `listLabels`, `getLabel`, `createLabel`, `updateLabel`, `deleteLabel` | `GET /labels`, `GET /label?id=`; `POST`, `PATCH`, `DELETE /labels` (`{name 1-128, color?, is_favorite?}`) | personal labels: `/labels`, `/labels/{id}` |
| `listComments`, `getComment`, `createComment`, `updateComment`, `deleteComment` | `GET /comments` (exactly one of `task_id`, `project_id`), `GET /comment?id=`; `POST` (`{content 1-15000}` + exactly one parent), `PATCH` (`{id, content}`), `DELETE /comments` | `/comments`, `/comments/{id}` |
| `listReminders`, `getReminder`, `createReminder`, `updateReminder`, `deleteReminder` | `GET /reminders` (`task_id`), `GET /reminder?id=`; `POST` (`{task_id, reminder_type?: absolute\|relative, minute_offset?, due?}`), `PATCH` (`minute_offset`, `due`; the type can't change), `DELETE /reminders` | `/reminders`, `/reminders/{id}`; a plan without reminders answers 403, passed on as 403 |
| `listActivity` | `GET /activity` (`object_type` project\|item\|note\|section, `object_id`, `parent_project_id`, `parent_item_id`, `event_type`, `date_from`, `date_to`, `cursor`, `limit`) | `GET /activities` |

- **Writes:** every non-GET needs an `Idempotency-Key`; every DELETE needs `todoist:delete` and `Confirm: true`. An update sends only the fields given.
- **Revisions:** every item a read, create or update returns carries `revision`: Todoist's `updated_at` for tasks, projects and sections; for labels, comments and reminders, which have none, a hash of the item (32 base64url characters, keys sorted, the same from a list and a read, and any field's change moves it). Every write to an existing item takes `If-Match` (412 `revision_mismatch` with the current one, nothing written), except `reopenTask`: `GET /tasks/{id}` doesn't return a completed task, so there is nothing to compare (for the same reason, `If-Match` on deleting a completed task is 404: the check can't read it). The check reads the item first (Todoist has no conditional write; [gateway-actions.md](gateway-actions.md)).
- **Rate limits:** a Todoist 429 is **503** `upstream_rate_limited` with `Retry-After` (the header, else Todoist's `error_extra.retry_after`, else 60; at most 3600) and `retryAfter` in the body; the gateway doesn't retry it, and a write's `Idempotency-Key` is freed.
- **Streams** are unchanged: `tasks` and `projects` ([sync.md](sync.md)). Sections and labels would each need their own sync token, one more sync call each every 15 minutes against Todoist's 1000 partial syncs per 15 minutes, so they aren't streams.

## How to get to it (user POV)

An app or agent with a token holding the Todoist scopes calls the routes, or the hub MCP's `todoist.*` tools. The typed client has them all (`packages/client/openapi.json`, operation ids `todoist.<action>`).

## Driving it with verify.sh

```sh
.claude/skills/verify-mindspace-hub/verify.sh bru todoist
```

Expect 41 requests, 41 tests. `01` seeds a signed-in person (no sign-up budget), `02`-`03` connect Todoist through the fake's OAuth round trip, `04` makes `token` with the three Todoist scopes. Then one request per new or changed action against the fake upstream (its `TODOIST` items, the inbox `inbox1`): each read checks its shape and revision; each write counts its upstream call with the fake's `GET /calls` before and after. `23` keeps the labels' hash revision from the list, `24` reads it back equal, `26` updates with it, `27` shows a stale one is 412 with no DELETE reaching the fake, and `28` deletes with it. `40` refuses a move to two places before the upstream (400). `41` filters with `query=fail:429`: **503**, `Retry-After: 30` from the fake's Todoist-shaped body, one upstream call.

Unit proof: `packages/connectors/src/todoist/index.test.ts` (each action's request and output schema against documented answers, the inbox lookup, confirm and revision on the right actions, refused inputs, hash revisions) and the gateway's 429 test in `apps/server/src/routes/gateway.test.ts` ([gateway-actions.md](gateway-actions.md)).

## Gotchas

- `GET /task`, `/project`, `/section`, `/label`, `/comment`, `/reminder` are singular because a route's path must be unique per method and ids can't be path parameters.
- The fake answers the same canned item for every id, so a stale revision is any value other than `2026-12-01T10:00:00.000000Z` (or the label's hash).
- `GET /calls` counts by path across the whole instance: compare before and after, never an absolute number.
