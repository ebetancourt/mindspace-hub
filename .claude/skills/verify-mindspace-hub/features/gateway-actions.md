# Gateway action routes

Every connector action is mounted as a typed REST route, `{METHOD} /v1/{connectorId}/{connectionId}{path}`, appears in OpenAPI and the generated client, and runs for real against the upstream (#12): `apps/server/src/routes/gateway.ts`.

## Sub-features

- Google: `GET /gmail/messages` (`q`, `pageToken`), `GET /calendar/events` (`timeMin`, `pageToken`) and `GET /drive/files` (`q`, `pageToken`). Every Google URL is relative to `https://www.googleapis.com`, so `MINDSPACE_GOOGLE_BASE_URL` points them all at the fake upstream.
- Todoist: `GET /tasks` (`project_id`, `cursor`).
- Karakeep: `GET /bookmarks` (`cursor`), at the connection's own address (`connections.settings.baseUrl`, passed to `buildCtx`).
- `connectionId` must be a UUID (400 otherwise). Validation errors use the envelope, `{error: 'invalid_request', message}`, and anything unexpected is **500** `internal` without its message. Unknown connectors and paths return 404, and so does `HEAD` (no HEAD routes: one would run the action).
- **Bearer auth (#9)** runs first, before validation: no token, a malformed, unknown, revoked or expired one gets **401** `unauthenticated` with `WWW-Authenticate: Bearer`; a token without the action's scope gets **403** `insufficient_scope`. After validation, the connection must be in the token's allowlist, in its workspace (RLS) and of this connector, or the answer is **404** `not_found`. Failed lookups are limited to 10 a minute per IP (**429**). See [api-tokens.md](api-tokens.md).
- **Running the action:** a connection in `needs_reconnect` or `disabled` gets **409** with that `error` and the reason, without calling the upstream. Otherwise `buildCtx` loads the credential, refreshing an expired OAuth token under `FOR UPDATE` (a rejected refresh is **409** `needs_reconnect`; a missing credential **503** `credential_unavailable`), and the action runs with the signed `ctx`. Its result is checked against the action's `output` schema when it has one (**502** `upstream_unexpected_response` if it doesn't match).
- **Upstream errors** use the one envelope `{error, message?, upstreamStatus?, retried?}` and keep their status class: a 4xx stays that 4xx (`upstream_error`), except a 401, which becomes **403** so it isn't read as a bad Mindspace token; a 5xx becomes **502**; a timeout **504** `upstream_timeout`; a refused or failed connection (or an address the SSRF guard refuses) **502** `upstream_unreachable`; a 2xx whose body isn't JSON **502** `upstream_unexpected_response` (`ctx.json` returns `null` for an empty body, such as a 204). A read (`GET`) is retried once on a 5xx, timeout or network failure (`retried: true`); a write never is.
- **Writes** (any non-GET action, unless it sets `idempotent: false`) need an `Idempotency-Key` header, 1-255 characters (**400** `idempotency_key_required`). The key is stored in Redis per workspace for 24 hours (`idempotency:<workspace>:<sha256 of key>`) with a fingerprint of method, URL and body. A replay gets the stored response and `Idempotent-Replayed: true` without calling the upstream; the same key with another request gets **422** `idempotency_key_reused`; one still running gets **409** `idempotency_in_progress` (a claim whose call never finished, e.g. after a crash, frees itself after 5 minutes). Only a call that reached `action.run` is stored, failures included (a 5xx write may have landed), except an upstream 401 or 429, which refused it outright: those free the key, so a retry reaches the upstream again.
- **Confirmation:** an action with `confirm: true` (every DELETE) needs `Confirm: true` (**400** `confirmation_required`).
- **Audit:** every call that reached its connection writes one `audit_log` row (tenant-scoped): `token_id`, `connection_id`, `action` (`<connector>.<action>`), the `status` the caller got and `latency_ms`. Never the input or output. Calls refused before the connection lookup (401, 403, 400 validation, 404) write none.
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

It should report 21 requests and 22 tests passing. Idempotency and confirmation need write actions, which arrive in #13; until then `gateway.test.ts` proves them against a test-only connector:

```sh
$V cli gateway pnpm exec vitest run --project unit apps/server/src/routes/gateway.test.ts --reporter=verbose
```

Expect 15 tests passed, none skipped: a read through the fake upstream with its audit row, a refresh on the way, Karakeep's own base URL, the upstream error mapping and read retry, a missing key (400, upstream not called), a replay (stored response, no second upstream call, 422 for another body, a 24-hour TTL), a failed write stored and not retried, an upstream 429 or 401 freeing the key, a 204 write answering `null` and a non-JSON 200 stored as 502, a concurrent request with the same key getting 409 (one upstream call), the validation envelope, confirmation, one audit row per call, 401 not `csrf` for a token-less write, and 409 for `needs_reconnect` and `disabled`.

The signed ctx and token refresh have their own unit proofs too:

```sh
$V cli ctx pnpm exec vitest run --project unit apps/server/src/services/ctx.test.ts --reporter=verbose
```

Expect 13 tests passed. The 7 in `buildCtx and refresh (database)` (one exchange for N concurrent refreshes, `invalid_grant` → `needs_reconnect`, no cross-workspace read) must show as passed, not skipped.

Every OAuth and API-key `ctx.fetch` goes through the SSRF guard (`apps/server/src/services/ssrf.ts`; proof `ssrf.test.ts`, see [connect-api-key.md](connect-api-key.md)); the tests allowlist loopback for the fake upstream. A session connector's `ctx.fetch` (#16) does not: it reaches only the connector's own `domains`, and `ctx.browser` is fenced by the browser service's egress rules ([browser-sessions.md](browser-sessions.md)). The gateway passes `BROWSER_WS_URL` to `buildCtx` for `ctx.browser`.

The fake upstream (`fake-upstream.ts`) serves the read actions with canned data, answers `?fail=<status>` (or `q=fail:<status>`) on any API call with that status, and counts Google and Todoist API calls at `GET /calls`.

## Owner-run live checklist (verified-unreachable here: needs real Google and Todoist accounts)

On a dev stack with real OAuth clients (`MINDSPACE_GOOGLE_CLIENT_ID`/`_SECRET`, `MINDSPACE_TODOIST_CLIENT_ID`/`_SECRET`, and no `_BASE_URL` overrides):
1. Connect a Google test account and a Todoist test account on Connections, and make a token with `gmail:read`, `calendar:read`, `drive:read` and `todoist:read` on API tokens.
2. `GET /v1/google/<id>/gmail/messages`, `/calendar/events` and `/drive/files`, and `GET /v1/todoist/<id>/tasks` with `Authorization: Bearer <token>` → **200** each. This also proves `www.googleapis.com/gmail/v1` serves Gmail.
3. Wait over an hour (or set `credentials.expires_at` in the past) and call Gmail again → **200**, and `credentials.expires_at` moved forward: the refresh worked against Google.
4. `select action, status from audit_log order by created_at` shows one row per call.

## Gotchas

- Path parameters inside action paths are not supported. IDs go in the query or the body.
- `timeMin` must be UTC (`…Z`). An offset such as `+01:00` gets 400, because `z.iso.datetime()` defaults to UTC only. A repeated query key becomes an array and also gets 400.
- A connection's granted upstream scopes aren't checked before a call: a Google account that granted only some scopes gets the upstream's 403 as **403** `upstream_error`.
- Disconnecting a connection deletes its `audit_log` rows (the composite foreign key cascades, like every table that hangs off a connection).
