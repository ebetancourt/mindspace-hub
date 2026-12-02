# Gateway action routes

Every connector action is mounted as a typed REST route, `{METHOD} /v1/{connectorId}/{connectionId}{path}`, and appears in OpenAPI and the generated client.

## Sub-features

- Google: `GET /gmail/messages` (`q`, `pageToken`), `GET /calendar/events` (`timeMin`, `pageToken`) and `GET /drive/files` (`q`, `pageToken`).
- Todoist: `GET /tasks` (`project_id`, `cursor`).
- Karakeep: `GET /bookmarks` (`cursor`).
- `connectionId` must be a UUID (400 otherwise). Unknown connectors and paths return 404.
- **Bearer auth (#9)** runs first, before validation: no token, a malformed, unknown, revoked or expired one gets **401** `unauthenticated` with `WWW-Authenticate: Bearer`; a token without the action's scope gets **403** `insufficient_scope`. After validation, the connection must be in the token's allowlist, in its workspace (RLS) and of this connector, or the answer is **404** `not_found`. Failed lookups are limited to 10 a minute per IP (**429**). See [api-tokens.md](api-tokens.md).
- Past all that, every mounted action answers **501 `{"error":"not_implemented"}`**. Idempotency and the real upstream call arrive with #12. #6 (signed ctx and serialized token refresh) has merged; only connecting uses it so far (`buildCtxFromToken` for `identify()` in OAuth and API-key connect, [connect-oauth.md](connect-oauth.md), [connect-api-key.md](connect-api-key.md)). Refresh has no HTTP or web surface, so `apps/server/src/services/ctx.test.ts` is its proof (see below). `buildCtx`'s branch for `session` connectors (#16) is proved by `session.test.ts` instead: see [browser-sessions.md](browser-sessions.md).

## How to get to it (user POV)

An app or agent calls the route with `Authorization: Bearer <token>`, a token made on the API tokens page or with `POST /v1/tokens`. The OpenAPI spec is `packages/client/openapi.json`.

## Driving it with verify.sh

```sh
.claude/skills/verify-mindspace-hub/verify.sh bru gateway
```

The folder is self-contained. `01`–`03` sign up a fresh account and create a token with `gmail:read`, `calendar:read`, `drive:read` and `karakeep:read` (no Todoist) into the `token` var. Every request after that sends `Authorization: Bearer {{token}}`, except `missing-token.bru`:
- `gmail-authenticated.bru`, `calendar-authenticated.bru` and `drive-authenticated.bru`: valid input, expect **404** `not_found`. That proves the route is mounted, the token authenticated and holds the scope, and the lookup ran: no connection exists on the verify instance.
- `todoist-missing-scope.bru`: expects **403** `insufficient_scope`
- `karakeep-authenticated.bru`: the token also holds `karakeep:read`, expects **404** `not_found`
- `invalid-connection-id.bru`: expects 400
- `invalid-query.bru`: a non-ISO `timeMin`, expects 400 from zod before the handler runs
- `unknown-route.bru`: expects 404
- `missing-token.bru`: no token and a bad connection id, expects **401** (auth runs before validation)

It should report 12 requests and 12 tests passing. The `verify` environment provides a fixed UUID, `googleConnectionId`.

The **501** past the connection lookup, and the allowlist's 404, need a real connection, which no route creates yet (#7, #8). `apps/server/src/routes/tokens.test.ts` seeds connections as the owner and proves both (see [api-tokens.md](api-tokens.md)).

Signed ctx and token refresh, until #12 wires them into these routes:

```sh
$V cli ctx pnpm exec vitest run --project unit apps/server/src/services/ctx.test.ts --reporter=verbose
```

Expect 13 tests passed. The 7 in `buildCtx and refresh (database)` (one exchange for N concurrent refreshes, `invalid_grant` → `needs_reconnect`, no cross-workspace read) must show as passed, not skipped.

Every OAuth and API-key `ctx.fetch` goes through the SSRF guard (`apps/server/src/services/ssrf.ts`; proof `ssrf.test.ts`, see [connect-api-key.md](connect-api-key.md)); `ctx.test.ts` allowlists loopback for its fake upstream. A session connector's `ctx.fetch` (#16) does not: it reaches only the connector's own `domains`, and `ctx.browser` is fenced by the browser service's egress rules ([browser-sessions.md](browser-sessions.md)).

When #12 lands, replace the 404 expectations with the real contract against a connection, and pass `connections.settings.baseUrl` as `ConnectionRef.baseUrl` to `buildCtx`, or Karakeep's actions have no base URL. Add requests for a connection outside the token's allowlist, `Idempotency-Key` on writes, and `confirm` on deletes. Check the `audit_log` rows as the side effect.

## Gotchas

- Writes go through the CSRF check: a `POST`, `PUT`, `PATCH` or `DELETE` with no `Authorization` header and no `X-CSRF-Token` matching the `msh_csrf` cookie gets **403** `csrf` before it reaches the route. Any `Authorization` header skips CSRF; on these routes the bearer middleware then validates it.
- Path parameters inside action paths are not supported. IDs go in the query or the body.
- `timeMin` must be UTC (`…Z`). An offset such as `+01:00` gets 400, because `z.iso.datetime()` defaults to UTC only. A repeated query key becomes an array and also gets 400.
