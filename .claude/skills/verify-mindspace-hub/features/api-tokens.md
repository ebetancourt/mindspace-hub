# API tokens and the bearer middleware

Apps and agents call Mindspace Hub with a scoped API token. A person creates, lists and revokes tokens on the **API tokens** page. Gateway routes and the records API ([sync.md](sync.md)) check the token on every call. Design: [ADR 0006](../../../../docs/adr/0006-auth.md), question 3. Code: `apps/server/src/routes/tokens.ts`.

## Sub-features

- **Token format:** `msh_<workspace id, 32 hex>_<secret, 43 base64url>`. `api_tokens.token_hash` stores the SHA-256 of the whole token; the token itself is never stored and is shown once, in the create response.
- **Routes** (web session only, tag `API tokens`; a request with an `Authorization` header gets **401**, so a token cannot manage tokens):
  - `GET /v1/tokens`: **200** `{tokens: [...]}`, newest first, revoked and expired ones included. Each has `id, name, scopes, connectionIds, createdAt, lastUsedAt, expiresAt, revokedAt`.
  - `POST /v1/tokens` `{name, scopes, connectionIds?, expiresAt?}`: **201** `{token, secret}`. `scopes` must come from the catalogue (an enum in the spec), at least one. `connectionIds` limits the token to those connections; omitted means every connection. An id that is not this workspace's connection gets **400** `unknown_connection`. `expiresAt` must be in the future. A blank name gets 400.
  - `DELETE /v1/tokens/{id}`: **204**; sets `revoked_at`. Revoking again is a no-op that keeps the first time. Another workspace's token gets **404**.
  - Like every cookie write, `POST` and `DELETE` need the CSRF header ([sign-in.md](sign-in.md)).
- **Bearer middleware** on every gateway route ([gateway-actions.md](gateway-actions.md)) and on the records API (`GET /v1/connections/{id}/records/{stream}`, [sync.md](sync.md)):
  1. `onRequest`, before validation: parse the token; open `withTenant` on its workspace and find the live (not revoked, not expired) token by hash, updating `last_used_at` in the same statement. Missing, malformed, unknown, revoked or expired: **401** `unauthenticated` with `WWW-Authenticate: Bearer`. Without the action's scope: **403** `insufficient_scope`. The records API calls `authenticate()` with no scope, since the scope depends on the stream: its handler checks the allowlist and RLS (404), then the stream's scope (403), so the order there is 401 → 429 → 400 → 404 → 403.
  2. `preHandler` (gateway routes), after validation: the route's connection must be in the token's allowlist, visible under RLS, and of the route's connector. Otherwise **404** `not_found`, the same answer for all three.
  - A prefix rewritten to another workspace finds no row (401).
  - Failed lookups (a well-formed token that finds no live row) count 10 a minute per client in Redis (`ratelimit:bearer:ip:<key>`: an IPv4 address or an IPv6 /64, [public-listener.md](public-listener.md)). Beyond that every well-formed token from that client gets **429** `rate_limited` with `Retry-After: 60`, a good one included. A missing or malformed token still gets 401: the format check comes first. Before all of this, the per-client budget of 600 requests a minute can answer 429 too ([public-listener.md](public-listener.md)).
- **Web** (`/tokens`, the `ApiTokensPage` template):
  - `h1` "API tokens", the sidebar's API tokens link current. Empty state "No API tokens yet".
  - A table: Name, Scopes, Created, Last used ("Never" until used), Expires ("Never" for none), Status (Active, Revoked, Expired).
  - **Create token** opens a dialog: Name, one checkbox per scope grouped by connector (from `GET /v1/connectors`; a connector with no scopes, like the verify instance's Test site, shows an empty group), Expires (In 30 days, **In 90 days** (default), In 1 year, Never). Its Create token button stays disabled until a scope is ticked.
  - After creating, the dialog shows the token once in a read-only field (`#token-secret`) with **Copy token** (writes the clipboard, then "Copied.") and **Done**. Closing the dialog forgets it.
  - Each active row has **Revoke token** (accessible name "Revoke token <name>"), which asks in an alert dialog ("Revoke <name>?") before revoking.
  - The connection allowlist is API-only for now: the page has no picker for it and sends no `connectionIds`.
  - A failed create shows "Mindspace Hub could not be reached. Try again." (even for a 400); a failed revoke, an `alert` "The token was not revoked. Try again."

## How to get to it (user POV)

Sign in, then **API tokens** in the sidebar. Apps and agents send the token as `Authorization: Bearer <token>` to the gateway routes, or to read synced records.

## Driving it with verify.sh

HTTP: `verify.sh bru tokens` runs `bruno/tokens/` in order: get the csrf cookie, sign up, create a token (`gmail:read`, its secret into the `token` var), list it, use it on Gmail (**404** `not_found`: authenticated, no such connection here), use it on Todoist (**403**), revoke it, use it again (**401**), list it with `revokedAt` and `lastUsedAt` set. Expect 9 requests and 9 tests passing. `bru gateway` makes its own token the same way.

Web: the full drive signs up, creates a token through the dialog, copies the secret (it checks the clipboard), calls the gateway with it from Python (404, not 401), reloads to see Last used, revokes it through the confirmation, and sees the same call get 401. Screenshots: `tokens-empty`, `tokens-create-{light,dark}`, `tokens-secret`, `tokens-used`, `tokens-revoke-confirm`, `tokens-revoked`.

```sh
.claude/skills/verify-mindspace-hub/verify.sh drive api-tokens
```

The drive is [drives/api-tokens.py](drives/api-tokens.py).

Side effects: the drive's token has a hash, `last_used_at` and `revoked_at`, and the secret appears nowhere in the table.

```sh
eval "$(verify.sh env)"
docker compose -p "${MSV_PROJECT:?}" exec -T postgres psql -U mindspace -d mindspace -c \
  "select t.name, t.scopes, length(t.token_hash), t.last_used_at is not null used, t.revoked_at is not null revoked from api_tokens t join memberships m on m.workspace_id=t.workspace_id join users u on u.id=m.user_id where u.email='<EMAIL>'"
```

Expect one row: `Drive bot`, `{gmail:read}`, 43, `t`, `t`.

The contract past the connection lookup needs a connection; no request in `bruno/tokens` makes one (`bruno/gateway` connects Google and Karakeep, and `bruno/sync` connects Todoist and reads its records with a token). `apps/server/src/routes/tokens.test.ts` seeds connections (without credentials) as the owner role and proves: a valid token gets past the connection lookup (503 `credential_unavailable`, as the seeded connection has no credential) and sets `last_used_at`; revoked and expired tokens get 401; a missing scope gets 403; a connection outside the allowlist, of another connector or of another workspace gets 404; a rewritten prefix gets 401; one workspace cannot list, revoke or allowlist another's tokens and connections; tokens cannot manage tokens; the failed-lookup limit.

```sh
$V cli tokens pnpm exec vitest run --project unit apps/server/src/routes/tokens.test.ts --reporter=verbose
```

Expect 13 tests passed, none skipped.

## Gotchas

- Every Bruno request and drive shares 127.0.0.1, so they share the failed-lookup budget: 10 bad tokens a minute. The drive spends 2 (a forged token and the revoked one), `bru tokens` 1. A debug loop that sends bad tokens will start getting 429 on good ones for a minute.
- Bruno signs up 12 times: `auth` twice, and once each in `connect`, `connect-api-key`, `connections`, `gateway`, `gateway-writes`, `mcp-proxy`, `me`, `proxy`, `sync` and `tokens` (`hub-mcp` and `todoist` seed their session instead). Each drive signs up once. The sign-up budget is 10 a minute per IP ([sign-in.md](sign-in.md)), so `mcp-proxy/02` and `tokens/02` sign up in their pre-request scripts and wait out the window when it is full ([mcp-proxy.md](mcp-proxy.md)).
- The create dialog scrolls when its scope list is taller than the window (fifteen scopes on the verify instance no longer fit a short one).
- While the create dialog is open, the page behind it is out of the accessibility tree, so `click_button("Create token")` finds only the dialog's button. Tick a scope with `click_button("<description> (<scope>)", role="checkbox")`.
- The clipboard needs `cdp("Browser.grantPermissions", permissions=["clipboardReadWrite", "clipboardSanitizedWrite"])` in headless Chromium.
