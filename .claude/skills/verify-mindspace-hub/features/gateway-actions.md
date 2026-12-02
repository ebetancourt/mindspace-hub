# Gateway action routes

Every connector action is mounted as a typed REST route, `{METHOD} /v1/{connectorId}/{connectionId}{path}`, and appears in OpenAPI and the generated client.

## Sub-features

- Google: `GET /gmail/messages` (`q`, `pageToken`), `GET /calendar/events` (`timeMin`, `pageToken`) and `GET /drive/files` (`q`, `pageToken`).
- Todoist: `GET /tasks` (`project_id`, `cursor`).
- `connectionId` must be a UUID (400 otherwise). Unknown connectors and paths return 404.
- Today every mounted action answers **501 `{"error":"not_implemented"}`**. Bearer auth and scopes arrive with #9; idempotency and the real upstream call with #12. #6 (signed ctx and serialized token refresh) has merged, but nothing calls it yet. It has no HTTP or web surface, so `apps/server/src/services/ctx.test.ts` is its proof (see below).

## How to get to it (user POV)

An app or agent calls the route with a bearer token. Once tokens exist, that is `Authorization: Bearer <token>`. The OpenAPI spec is `packages/client/openapi.json`.

## Driving it with verify.sh

```sh
.claude/skills/verify-mindspace-hub/verify.sh bru gateway
```

The folder holds:
- `action-not-implemented.bru`: Gmail, expects 501 and `not_implemented`
- `calendar-not-implemented.bru` and `drive-not-implemented.bru`: valid input, expect 501, which proves both routes are mounted
- `todoist-not-implemented.bru`: expects 501
- `invalid-connection-id.bru`: expects 400
- `invalid-query.bru`: a non-ISO `timeMin`, expects 400 from zod before the handler runs
- `unknown-route.bru`: expects 404

The `verify` environment provides a fixed UUID, `googleConnectionId`.

Signed ctx and token refresh, until #12 wires them into these routes:

```sh
$V cli ctx pnpm exec vitest run --project unit apps/server/src/services/ctx.test.ts --reporter=verbose
```

Expect 13 tests passed. The 7 in `buildCtx and refresh (database)` (one exchange for N concurrent refreshes, `invalid_grant` → `needs_reconnect`, no cross-workspace read) must show as passed, not skipped.

When #12 lands, replace the 501 expectation with the real contract. Add requests for these cases: a missing token (401), a missing scope (403), a connection outside the token's allowlist, `Idempotency-Key` on writes, and `confirm` on deletes. Check the `audit_log` rows as the side effect.

## Gotchas

- The routes accept requests without any token today. That is expected until #9 adds the bearer middleware, not a security finding to report.
- Writes go through the CSRF check: a `POST`, `PUT`, `PATCH` or `DELETE` with no `Authorization` header and no `X-CSRF-Token` matching the `msh_csrf` cookie gets **403** `csrf` before it reaches the route. Every gateway action is a `GET` today, so no gateway request hits this yet. Any `Authorization` header skips CSRF, and nothing validates it until #9.
- Path parameters inside action paths are not supported. IDs go in the query or the body.
- `timeMin` must be UTC (`…Z`). An offset such as `+01:00` gets 400, because `z.iso.datetime()` defaults to UTC only. A repeated query key becomes an array and also gets 400.
