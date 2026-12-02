# Gateway action routes

Every connector action is mounted as a typed REST route, `{METHOD} /v1/{connectorId}/{connectionId}{path}`, and appears in OpenAPI and the generated client.

## Sub-features

- Google: `GET /gmail/messages` (`q`, `pageToken`), `GET /calendar/events` (`timeMin`, `pageToken`) and `GET /drive/files` (`q`, `pageToken`).
- Todoist: `GET /tasks` (`project_id`, `cursor`).
- `connectionId` must be a UUID (400 otherwise). Unknown connectors and paths return 404.
- Today every mounted action answers **501 `{"error":"not_implemented"}`**. Token auth, scopes, idempotency and the real upstream call arrive with #6, #9 and #12.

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

When #12 lands, replace the 501 expectation with the real contract. Add requests for these cases: a missing token (401), a missing scope (403), a connection outside the token's allowlist, `Idempotency-Key` on writes, and `confirm` on deletes. Check the `audit_log` rows as the side effect.

## Gotchas

- The routes accept requests without any token today. That is expected until #9 adds the bearer middleware, not a security finding to report.
- Path parameters inside action paths are not supported. IDs go in the query or the body.
- `timeMin` must be UTC (`…Z`). An offset such as `+01:00` gets 400, because `z.iso.datetime()` defaults to UTC only. A repeated query key becomes an array and also gets 400.
