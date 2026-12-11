# Gateway action routes

Every connector action is mounted as a typed REST route, `{METHOD} /v1/{connectorId}/{connectionId}{path}`, appears in OpenAPI and the generated client, and runs for real against the upstream (#12): `apps/server/src/routes/gateway.ts`.

## Sub-features

- **Google** (every URL is relative to `https://www.googleapis.com`, so `MINDSPACE_GOOGLE_BASE_URL` points them all at the fake upstream; each action cites its reference page in `packages/connectors/src/google/index.ts`):

  | Action | Route | Scope | Upstream |
  | --- | --- | --- | --- |
  | `listMessages` | `GET /gmail/messages` (`q`, `pageToken`) | `gmail:read` | `GET /gmail/v1/users/me/messages` |
  | `labelMessage` | `POST /gmail/messages/labels` `{id, addLabelIds?, removeLabelIds?}` | `gmail:write` | `POST …/messages/{id}/modify` |
  | `archiveMessage` | `POST /gmail/messages/archive` `{id}` | `gmail:write` | `modify` removing `INBOX` |
  | `createDraft` | `POST /gmail/drafts` `{to[], cc?[], subject, body, threadId?}` | `gmail:write` | `POST …/drafts`, `message.raw` = base64url RFC 2822, plain text UTF-8 |
  | `listEvents` | `GET /calendar/events` (`timeMin`, `pageToken`) | `calendar:read` | primary calendar |
  | `createEvent` | `POST /calendar/events` `{summary?, description?, location?, start, end, attendees?}` | `calendar:write` | `events.insert` |
  | `updateEvent` | `PATCH /calendar/events` `{id, …}` | `calendar:write` | `events.patch` |
  | `deleteEvent` | `DELETE /calendar/events` `{id}`, **confirm** | `calendar:delete` | `events.delete` |
  | `listFiles` | `GET /drive/files` (`q`, `pageToken`) | `drive:read` | `files.list` |
  | `createFile` | `POST /drive/files` `{name, mimeType?, parents?, content?}` | `drive:write` | `files.create`; with `content`, a multipart upload to `/upload/drive/v3/files` |
  | `updateFile` | `PATCH /drive/files` `{id, name?, mimeType?, content?}` | `drive:write` | `files.update` (PATCH), multipart with `content` |
- **Todoist** (API v1, `https://api.todoist.com/api/v1`; doc links in `packages/connectors/src/todoist/index.ts`):

  | Action | Route | Scope | Upstream |
  | --- | --- | --- | --- |
  | `listTasks` | `GET /tasks` (`project_id`, `cursor`) | `todoist:read` | `GET /tasks` (`results`, `next_cursor`) |
  | `createTask` | `POST /tasks` `{content, project_id?, description?, labels?, priority?, due_string?, due_date?}` | `todoist:write` | `POST /tasks` |
  | `updateTask` | `PATCH /tasks` `{id, …}` | `todoist:write` | `POST /tasks/{id}` |
  | `completeTask` | `POST /tasks/complete` `{id}` | `todoist:write` | `POST /tasks/{id}/close` (204) |
  | `deleteTask` | `DELETE /tasks` `{id}`, **confirm** | `todoist:delete` | `DELETE /tasks/{id}` (204) |
  | `createProject` | `POST /projects` `{name, parent_id?, color?, is_favorite?}` | `todoist:write` | `POST /projects` |
  | `updateProject` | `PATCH /projects` `{id, …}` | `todoist:write` | `POST /projects/{id}` |
  | `deleteProject` | `DELETE /projects` `{id}`, **confirm** | `todoist:delete` | `DELETE /projects/{id}` (204) |
- Every Google and Todoist action declares an `output` schema (loose: the upstream's other fields pass through), so the generated client types the responses. Write inputs take ids in the body; ids must be `[A-Za-z0-9_-]`, so one can't steer the call to another upstream endpoint. A delete answers `{id, deleted: true}` and `completeTask` `{id, completed: true}`. `validateConnector` requires a write or delete scope on every non-GET action, and a delete scope plus `confirm` on every DELETE.
- Karakeep: `GET /bookmarks` (`cursor`), at the connection's own address (`connections.settings.baseUrl`, passed to `buildCtx`).
- `connectionId` must be a UUID (400 otherwise). Validation errors use the envelope, `{error: 'invalid_request', message}`; any other 4xx from Fastify (malformed JSON, an unparsed content type, a body over 1 MiB) keeps its status as `{error: 'bad_request', message}`; anything unexpected is **500** `internal` without its message. Unknown connectors and paths return 404 (under `…/proxy/` a 403, see [raw-proxy.md](raw-proxy.md)), and so does `HEAD` (no HEAD routes: one would run the action).
- Every route but `/health` also counts against the client's 600 requests a minute, checked first, and sends the API's security headers ([public-listener.md](public-listener.md)).
- **Bearer auth (#9)** runs first, before validation: no token, a malformed, unknown, revoked or expired one gets **401** `unauthenticated` with `WWW-Authenticate: Bearer`; a token without the action's scope gets **403** `insufficient_scope`. After validation, the connection must be in the token's allowlist, in its workspace (RLS) and of this connector, or the answer is **404** `not_found`. Failed lookups are limited to 10 a minute per IP (**429**). See [api-tokens.md](api-tokens.md).
- **Running the action:** a connection in `needs_reconnect` or `disabled` gets **409** with that `error` and the reason, without calling the upstream. Otherwise `buildCtx` loads the credential, refreshing an expired OAuth token under `FOR UPDATE` (Google's `invalid_grant`, no refresh token, or a connection already `needs_reconnect`/`disabled` is **409** `needs_reconnect`; any other failure, such as a missing credential, a token endpoint error or a missing OAuth client, is **503** `credential_unavailable`), and the action runs with the signed `ctx`. Its result is checked against the action's `output` schema when it has one (**502** `upstream_unexpected_response` if it doesn't match).
- **Upstream errors** use the one envelope `{error, message?, upstreamStatus?, retried?, revision?}` and keep their status class: a 4xx stays that 4xx (`upstream_error`), except a 401, which becomes **403** so it isn't read as a bad Mindspace token; a 5xx becomes **502**; a timeout **504** `upstream_timeout`; a refused or failed connection (or an address the SSRF guard refuses) **502** `upstream_unreachable`; a 2xx whose body isn't JSON **502** `upstream_unexpected_response` (`ctx.json` returns `null` for an empty body, such as a 204). A read (`GET`) is retried once on a 5xx, timeout or network failure (`retried: true`); a write never is.
- **Writes** (any non-GET action, unless it sets `idempotent: false`) need an `Idempotency-Key` header, 1-255 characters (**400** `idempotency_key_required`). The key is stored in Redis per workspace for 24 hours (`idempotency:<workspace>:<sha256 of key>`) with a fingerprint of method, URL and body. A replay gets the stored response and `Idempotent-Replayed: true` without calling the upstream; the same key with another request gets **422** `idempotency_key_reused`; one still running gets **409** `idempotency_in_progress` (a claim whose call never finished, e.g. after a crash, frees itself after 5 minutes). Only a call that reached `action.run` is stored, failures included (a 5xx write may have landed), except an upstream 401 or 429, which refused it outright: those free the key, so a retry reaches the upstream again.
- **Revisions (`If-Match`, #66):** an action with `revision: true` takes an optional `If-Match: <revision>` header, handed to `run` as `ctx.ifMatch` (connector code never sees request headers). Reads (and creates and updates) return each item's `revision`: a Calendar event's `etag`, a Todoist task's or project's `updated_at` (`added_at` or `created_at` if it has none). A stale revision gets **412** `revision_mismatch` with the current one in `revision`, and nothing is written. Google checks it itself (atomic: `If-Match` goes to `events.patch`/`events.delete`, and its 412 is followed by a read for the current etag); Todoist has no conditional write, so the action reads the item first and compares (not atomic, the `ponytail` note in the connector and [threat-model.md](../../../../docs/threat-model.md)). `If-Match` on any other action (reads included) is **400** `revision_not_supported`; one that isn't a single revision of 1-255 printable ASCII with no spaces (`*`, comma lists and blanks are refused: Google could read them as an unconditional write) is **400** `invalid_request`; both are checked after the connection lookup and before `Confirm`, the connection's status and the key (so they write an audit row and claim no key). `If-Match` is part of the idempotency fingerprint (only when sent), so a replay returns the stored 412 and the same key with another revision is **422**. Revision actions: Google `updateEvent`, `deleteEvent`; Todoist `updateTask`, `completeTask`, `deleteTask`, `updateProject`, `deleteProject`. OpenAPI lists the header and a 412 on them.
- **Confirmation:** an action with `confirm: true` (every DELETE) needs `Confirm: true` (**400** `confirmation_required`).
- **Audit:** every call that reached its connection writes one `audit_log` row (tenant-scoped): `token_id`, `connection_id`, `action` (`<connector>.<action>`), the `status` the caller got and `latency_ms`. Never the input or output. Calls refused before the connection lookup (401, 403, 400 validation, 404) write none; refusals after it (`If-Match`, `Confirm`, `Idempotency-Key`, 409, 422) and replays write one. The hub's MCP server ([hub-mcp.md](hub-mcp.md)) runs `tools/call` through these same routes, so the same rules apply and its rows carry the same `<connector>.<action>` names, indistinguishable from REST calls.
- **CSRF:** gateway routes are `bearerOnly`, so the cookie CSRF check skips them: a write with no `Authorization` gets the bearer check's **401**, not 403 `csrf`.

## How to get to it (user POV)

An app or agent calls the route with `Authorization: Bearer <token>`, a token made on the API tokens page or with `POST /v1/tokens`. The OpenAPI spec is `packages/client/openapi.json`.

## Driving it with verify.sh

```sh
.claude/skills/verify-mindspace-hub/verify.sh bru gateway
```

The folder is self-contained. `01`–`03` sign up a fresh account and create a token with `gmail:read`, `calendar:read`, `drive:read` and `karakeep:read` (no Todoist) into the `token` var. `04`–`05` connect Google through the OAuth round trip at the fake upstream (`googleConn`), and `06` connects Karakeep with the key `kk-gateway` at the fake upstream's instance address (`karakeepConn`). Every request after that sends `Authorization: Bearer {{token}}` unless noted:
- `gmail-authenticated`, `calendar-authenticated`, `drive-authenticated`: **200** with the fake upstream's canned data
- `karakeep-authenticated`: **200**, reached through the connection's `settings.baseUrl`
- `todoist-missing-scope`: **403** `insufficient_scope`
- `invalid-connection-id`, `invalid-query`: 400 from validation; `unknown-route`: 404
- `missing-token`: no token and a bad connection id, **401** (auth runs before validation)
- `unknown-connection`: the env's fixed `googleConnectionId`, which no workspace has, **404**
- `17-create-narrow-token` then `outside-allowlist`: a token limited to the Karakeep connection calling Google, **404**
- `upstream-error`: `q=fail:503` makes the fake answer 503, so **502** with `upstreamStatus: 503, retried: true`
- `needs-reconnect`: sets the Google connection to `needs_reconnect` with psql, expects **409** with the reason, then restores it
- `audit-log`: one more call, then checks the side effect in `audit_log`: one row per call that reached a connection, in order, with one token id and no payload columns

It should report 21 requests and 22 tests passing.

The write actions (#13) have their own folder:

```sh
$V bru gateway-writes
```

`01`–`03` sign up and create a token with every write and delete scope; `04`–`07` connect Google and Todoist through the OAuth round trip at the fake upstream. Then one request per write action (`08`–`23`), each with a fresh `Idempotency-Key`, expecting **200** with the fake's documented-shape answer. `10-gmail-draft` decodes the `message.raw` the fake received (`GET /last`) and checks the To, Subject and body; `15-drive-create` checks the multipart upload. `13-calendar-delete-unconfirmed` expects **400** `confirmation_required` and no upstream `DELETE` (`GET /calls`). `24` expects **400** `idempotency_key_required`, `25-replay` resends `17`'s key and body and expects the same task, `Idempotent-Replayed: true` and no new upstream `POST /tasks`, `26` reuses the key with another body for **422**, and `27-audit-log` checks every write's `audit_log` row in order (refusals and the replay included). Revisions (#66): `28` patches an event with a stale `If-Match` (**412**, the fake's etag, and `GET /last` shows Google got the header), `29` with the current etag (**200**), `30` a Todoist task with a stale revision (**412**; `GET /calls` shows the check read and no `POST /tasks/{id}`; a replay with the key is the same 412 and reaches nothing), `31` with the current one (**200**, one write), `32` `If-Match` on `createTask` (**400** `revision_not_supported`). It should report 32 requests and 35 tests passing.

The connectors' contract tests (`packages/connectors/src/{google,todoist}/index.test.ts`) run each action against a recording `ctx` with responses shaped like the providers' reference examples, checking the exact request (method, URL, body; the RFC 2822 draft and the multipart upload byte for byte) and that the output schema accepts the response:

```sh
$V cli contracts pnpm exec vitest run --project unit packages/connectors --reporter=verbose
```

`gateway.test.ts` proves the gateway's side against a test-only connector:

```sh
$V cli gateway pnpm exec vitest run --project unit apps/server/src/routes/gateway.test.ts --reporter=verbose
```

Expect 25 tests passed, none skipped (the raw proxy's 6 are among them, see [raw-proxy.md](raw-proxy.md)): the `If-Match` checks (a stale Todoist revision is 412 with no write, its replay the same 412, the same key with another revision 422, the current one writes; a stale Calendar etag is Google's 412; `revision_not_supported` and a malformed header are 400 before the upstream), a read through the fake upstream with its audit row, a refresh on the way, Karakeep's own base URL, the upstream error mapping and read retry, a missing key (400, upstream not called), a replay (stored response, no second upstream call, 422 for another body, a 24-hour TTL), a failed write stored and not retried, an upstream 429 or 401 freeing the key, a 204 write answering `null` and a non-JSON 200 stored as 502, a concurrent request with the same key getting 409 (one upstream call), the validation envelope, confirmation, one audit row per call, 401 not `csrf` for a token-less write, and 409 for `needs_reconnect` and `disabled`; and, outside the database suite, that the proxies don't log an upstream's own answer (`UpstreamError`) at error level.

The signed ctx and token refresh have their own unit proofs too:

```sh
V=.claude/skills/verify-mindspace-hub/verify.sh
$V cli ctx pnpm exec vitest run --project unit apps/server/src/services/ctx.test.ts --reporter=verbose
```

Expect 18 tests passed, including the 5 in `API key shapes (no database)` (#24: a header map, HTTP Basic, query parameters, a query key in no Response `url` or error, and the blank-`url` copy keeping its body across a garbage collection; the end-to-end proof is in [connect-api-key.md](connect-api-key.md), `bruno/connect-api-key/09-14`). The 7 in `buildCtx and refresh (database)` (one exchange for N concurrent refreshes, `invalid_grant` → `needs_reconnect`, no cross-workspace read) must show as passed, not skipped.

Every OAuth and API-key `ctx.fetch` goes through the SSRF guard (`apps/server/src/services/ssrf.ts`; proof `ssrf.test.ts`, see [connect-api-key.md](connect-api-key.md)); the tests allowlist loopback for the fake upstream. A session connector's `ctx.fetch` (#16) does not: it reaches only the connector's own `domains`, and `ctx.browser` is fenced by the browser service's egress rules ([browser-sessions.md](browser-sessions.md)). The gateway passes `BROWSER_WS_URL` to `buildCtx` for `ctx.browser`.

The fake upstream (`fake-upstream.ts`) serves the read actions with canned data, gives every Calendar event the etag `FAKE_ETAG` and every Todoist task and project the `updated_at` `FAKE_UPDATED_AT` (a Calendar `PATCH`/`DELETE` with another `If-Match` is 412; `GET` one event, task or project by id), answers `?fail=<status>` (or `q=fail:<status>`) on any API call with that status, serves the write actions (see `gateway-writes` above), counts Google and Todoist API calls (identify included, failed calls included) at `GET /calls`, and returns the last request for a call (its body, content type and header names) at `GET /last?call=METHOD /provider/path`. It also serves the raw proxy's reads ([raw-proxy.md](raw-proxy.md)).

## Owner-run live checklist (verified-unreachable here: needs real Google and Todoist accounts)

On a dev stack with real OAuth clients (`MINDSPACE_GOOGLE_CLIENT_ID`/`_SECRET`, `MINDSPACE_TODOIST_CLIENT_ID`/`_SECRET`, and no `_BASE_URL` overrides):
1. Connect a Google test account and a Todoist test account on Connections, and make a token with every Google and Todoist scope on API tokens.
2. `GET /v1/google/<id>/gmail/messages`, `/calendar/events` and `/drive/files`, and `GET /v1/todoist/<id>/tasks` with `Authorization: Bearer <token>` → **200** each. This also proves `www.googleapis.com/gmail/v1` serves Gmail.
3. Writes, each with a fresh `Idempotency-Key`, checking the result in the provider's own UI:
   - `POST /gmail/messages/labels` `{id: <a message id from step 2>, addLabelIds: ["STARRED"]}` → starred in Gmail; `POST /gmail/messages/archive` `{id}` → out of the inbox; `POST /gmail/drafts` `{to: ["<you>"], subject: "Café test", body: "Hello"}` → a draft with that subject (accent intact) and body.
   - `POST /calendar/events` with a `start` and `end` an hour apart → on the calendar; `PATCH /calendar/events` `{id, summary: "Renamed"}` → renamed; `DELETE /calendar/events` `{id}` with `Confirm: true` → gone.
   - `POST /drive/files` `{name: "mshub.txt", content: "hello"}` → a text file with that content; `PATCH /drive/files` `{id, content: "v2"}` → content replaced. Also: `PATCH` a `.md` file uploaded as `text/markdown` with `{id, content}` and check its type is still `text/markdown`, and `POST` `{name, mimeType: "application/vnd.google-apps.document", content: "hi"}` and check a Google Doc results. If either fails, the media part needs the file's own type or `text/plain`.
   - Todoist: create, update, complete and delete a task, and create, update and delete a project (deletes with `Confirm: true`) → each visible in the Todoist app.
   - Revisions (#66): `GET /calendar/events` → note an event's `revision`; rename it in Google Calendar; `PATCH /calendar/events` `{id, summary}` with `If-Match: <old revision>` → **412** with a new `revision`, and the event keeps the name you gave it; again with the new revision → **200**; with an unquoted `If-Match: abc` → **412**, not 200. The same for a Todoist task (`GET /tasks`, edit it in the app, `PATCH /tasks` with the old `revision` → **412**). This proves Google honours `If-Match` on `events.patch` and that Todoist's `updated_at` moves on an edit.
4. Wait over an hour (or set `credentials.expires_at` in the past) and call Gmail again → **200**, and `credentials.expires_at` moved forward: the refresh worked against Google.
5. `select action, status from audit_log order by created_at` shows one row per call.

## Gotchas

- Path parameters inside action paths are not supported. IDs go in the query or the body.
- `timeMin` must be UTC (`…Z`). An offset such as `+01:00` gets 400, because `z.iso.datetime()` defaults to UTC only. A repeated query key becomes an array and also gets 400.
- A connection's granted upstream scopes aren't checked before a call: a Google account that granted only some scopes gets the upstream's 403 as **403** `upstream_error`.
- `updateEvent` can't switch an event between all-day (`date`) and timed (`dateTime`): `events.patch` merges, so the old field stays and Google answers 400.
- A Todoist connection authorised before #13 lacks `project:delete`, so `deleteProject` gets **403** `upstream_error` until it is reconnected.
- Disconnecting a connection deletes its `audit_log` rows (the composite foreign key cascades, like every table that hangs off a connection).
