# Hub MCP server

Mindspace Hub as one MCP server (#23): `POST /mcp`, whose tools are every typed action the token may call, so an agent needs one MCP config for all its accounts. Code: `apps/server/src/routes/mcp.ts`. Docs: [architecture.md](../../../../docs/architecture.md) (The gateway), [threat-model.md](../../../../docs/threat-model.md).

## Sub-features

- **Transport.** Streamable HTTP, stateless: one JSON-RPC message per `POST`, answered as `application/json`. No SSE, no `Mcp-Session-Id`, no batches. `GET` and `DELETE /mcp` get **405** with `Allow: POST`.
  - `initialize` echoes `2025-11-25` or `2025-06-18` if the client asked for one of them, and answers `2025-11-25` otherwise. Capabilities: `tools` only, plus `instructions` for the agent.
  - `ping` → `{}`. A notification (no `id`), or a response (no `method`) → **202** with no body. Any other method → JSON-RPC `-32601`. An `application/json` body that doesn't parse → **400** `-32700`; a content type Fastify doesn't parse (not JSON or text) → **415**, over 1 MiB → **413**, not JSON-RPC 2.0 or an array → **400**, all `-32600`.
- **Auth.** `Authorization: Bearer <API token>`, any live token (no scope of its own). None, unknown, revoked or expired → **401** `WWW-Authenticate: Bearer`; after 10 failed lookups a minute from one address, **429**. The session cookie is never used. `GET`/`DELETE` answer 405 before any token check.
- **`tools/list`.** One tool `<connectorId>.<action>` per action whose scope the token holds, for each connector with at least one connection the token may use (its allowlist, or every connection in the workspace), whatever the connection's status (a `needs_reconnect` or `disabled` one is listed, and calling it gets `409`).
  - `inputSchema`: `connectionId` (an enum of exactly those connections; the description names each one's label and account), `input` (the action's zod schema as JSON Schema), `idempotencyKey` (required, writes only, unless the action sets `idempotent: false`), `confirm` (boolean, confirm actions only) and `expectedRevision` (string, actions with `revision: true` only, #66).
  - `annotations`: `readOnlyHint` for GET actions, `destructiveHint` for confirm actions, `idempotentHint` and `openWorldHint`.
- **`tools/call`.** The action's own gateway route, run with `app.inject` and the caller's `Authorization`, so it can do nothing the token couldn't do over `/v1`:
  - `connectionId` must be a UUID, and no argument outside `connectionId`, `input`, `idempotencyKey`, `confirm` and `expectedRevision` is accepted (else an `invalid_request` error result); outside the allowlist or workspace → `not_found`; missing scope → `insufficient_scope`.
  - `idempotencyKey` → `Idempotency-Key` (missing → `idempotency_key_required`; a retry with it replays; another call with it → `idempotency_key_reused`).
  - `confirm: true` → `Confirm: true` (missing or false → `confirmation_required`, before the upstream).
  - `expectedRevision` → `If-Match` (#66, see [gateway-actions.md](gateway-actions.md)): a stale one → `revision_mismatch` with the item's current `revision`, and nothing written; on a tool without revision support → `revision_not_supported`; `expectedRevision` (or, on a revision tool, `revision`) put inside `input` → `invalid_request` (the action's schema would otherwise drop it and write unconditionally). The mismatch hint says a retry with the new revision needs a new `idempotencyKey`.
  - A 2xx is a text result holding the action's JSON; any 4xx or 5xx is `isError: true` holding the gateway's error envelope (the messages for `confirmation_required`, `idempotency_key_required`, `revision_not_supported` and `revision_mismatch` name the arguments instead of the headers; `upstream_rate_limited` says to wait `retryAfter` seconds, since a tool result has no `Retry-After` header).
  - An unknown tool name → JSON-RPC `-32602`.
  - Every call that reached its connection writes the gateway's `audit_log` row (`google.listMessages`, …).
- **Production.** Caddy proxies `/mcp` (this server) and `/mcp/*` (the MCP proxy, [mcp-proxy.md](mcp-proxy.md)) to the API.

## How to get to it (user POV)

Make an API token on the API tokens page with the scopes the agent needs, then point the MCP client at `https://<hub>/mcp` with the header `Authorization: Bearer <token>`.

## Driving it with verify.sh

```sh
verify.sh bru hub-mcp
verify.sh cli hub-mcp-inspector node .claude/skills/verify-mindspace-hub/features/hub-mcp-inspector.ts
```

**Bruno (`hub-mcp`, self-contained).** `01` seeds a signed-in person (no sign-up budget), `02`–`03` connect Google at the fake upstream and seed a Karakeep connection, `04` makes `token` (`gmail:read`, `calendar:delete`) and `kkToken` (`gmail:read`, `karakeep:read`, allowlisted to Karakeep).
- `05-initialize`: the version, `{tools: {}}`, instructions; a notification gets **202**.
- `06-tools-list`: exactly `google.listMessages` and `google.deleteEvent`, `connectionId` enum = the Google connection.
- `07-tools-list-allowlist`: `kkToken` sees only `karakeep.listBookmarks`.
- `08-call-read`: the fake's messages.
- `09-call-outside-allowlist`: `kkToken` on the Google connection → `not_found`.
- `10-delete-unconfirmed`: `confirmation_required`, and `GET /calls` shows the upstream wasn't called.
- `11-delete-confirmed`: `{id, deleted: true}`; the same call again returns the same result and the upstream was called once.
- `12-no-token`: **401** `Bearer`.
- `13-audit-log`: the Google connection's rows are `listMessages 200`, `deleteEvent 400`, `200`, `200`.
- `14-call-stale-revision`: `google.deleteEvent` with a stale `expectedRevision` → `revision_mismatch` with the fake's etag; `GET /last` shows the DELETE carried `If-Match` (Google refused it); `tools/list` has `expectedRevision` on `deleteEvent` only.

Expect 14 requests and 15 tests.

**A real MCP client (`hub-mcp-inspector.ts`).** Runs `@modelcontextprotocol/inspector@2.16.0 --cli` over HTTP: `tools/list --strict` (no schema portability problems), a read, an unconfirmed delete (the Inspector exits 5 on an error result; the script reads its JSON either way) and a confirmed one, then checks the fake's `/calls` and `audit_log`. Ends with `hub-mcp-inspector: PASS`. It seeds its own person, so it runs on any instance; `npx` fetches the Inspector on first use.

Unit proof: `apps/server/src/routes/mcp.test.ts` (7 tests): the protocol basics; the list follows scopes; the list follows the allowlist (enum and labels); a read runs and is audited; scope, allowlist, a non-UUID `connectionId` and unknown or prototype tool names (`google.constructor`) are refused on `tools/call`; a delete without `confirm` or without a key is refused before the upstream, and with both it runs once, replays, and the key on another call is `idempotency_key_reused`; `expectedRevision` is listed only on revision tools, a stale one is `revision_mismatch` (sent as `If-Match`), the current one deletes, and on a read it is `revision_not_supported`.

```sh
verify.sh cli mcp pnpm exec vitest run --project unit apps/server/src/routes/mcp.test.ts --reporter=verbose
```

## Gotchas

- A tool call is a second request inside the API, so it counts against the client's per-address budget twice (`ponytail` note in `mcp.ts`).
- GET inputs go into the query string as strings; every GET input today is flat strings.
- No `outputSchema` or `structuredContent`: results are text holding JSON.
