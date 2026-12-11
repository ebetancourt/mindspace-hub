# Threat model

STRIDE over the parts of Mindspace Hub that face the internet or hold someone's access: the public listener and web sessions, the gateway (with the MCP proxy), the connect flows, the token store, browser sessions and the worker. It describes v0 as deployed by [deploy.md](deploy.md). Each row is a threat, what stops it, and what is left. Open items link to their issues.

## What we protect, and from whom

**Assets:** upstream credentials (OAuth tokens, API keys, browser-session cookies and saved sign-in fields), the data synced into `records`, API tokens, account passwords and sessions, and `SECRETS_KEY`.

**Adversaries:** anyone on the internet; a signed-in user of another workspace; an app or agent holding a token with fewer scopes or connections than it wants; a hostile upstream site (a cookie-site page, an instance URL someone types in, a provider's response, an MCP server's discovery metadata); a stolen API token or session cookie.

**Trusted:** the host and its operator, the Docker daemon, connector code (it is in this repo and reviewed; there are no third-party connectors at run time), and the upstream providers' TLS.

**Trust boundaries:** internet → Caddy; Caddy → API; API → Postgres and Redis; API and worker → upstream (`ctx.fetch`); API and worker → browser service; browser service → internet.

## Public listener and web sessions

| | Threat | Mitigation | Left |
| --- | --- | --- | --- |
| S | Sign in as someone else by guessing passwords | scrypt (N=2¹⁷), a dummy hash for unknown emails so timing doesn't reveal accounts, 10 attempts a minute per client and per email | No account lockout or MFA (v0 scope). Distributed guessing from many addresses is slowed only by the per-email limit. |
| S | Spoof the client address to dodge rate limits (`X-Forwarded-For`) | Caddy replaces the header; the API trusts it only from private addresses (`TRUST_PROXY`); IPv6 clients are counted per /64 | A deployment that publishes the API's port, or sets `TRUST_PROXY` too wide, lets clients claim any address. A Docker that doesn't preserve source addresses (Docker Desktop, rootless, IPv6 without `enable_ipv6`) makes every client one, so one abuser can lock everyone out of sign-in for a minute. [deploy.md](deploy.md) covers both. |
| T | Cross-site request forgery with the session cookie | `SameSite=Lax`, a double-submit CSRF token on every state-changing cookie request, the live sign-in WebSocket checks `Origin` | — |
| T | Downgrade or interception on the wire | TLS at Caddy, HSTS (one year), `Secure` and `__Host-` cookies over https | First visit before HSTS is cached (no preload, see deploy.md). |
| R | A user denies an action | Gateway calls are audited (below). Sign-in, connect, disconnect and token changes are not. | [#54](https://github.com/ebetancourt/mindspace-hub/issues/54) |
| I | Script injection steals data from the page | React escapes output; the web app's CSP allows only this origin's scripts (no inline, no eval) and `frame-ancestors 'none'`; the session cookie is `HttpOnly` | Inline styles are allowed (the toast and dialog libraries add `<style>`): CSS injection, not script. |
| I | The API's JSON rendered or sniffed as a page | API CSP `default-src 'none'`, `nosniff`; the raw proxy adds `sandbox` and `no-store` | — |
| I | Account enumeration | Sign-in answers the same for an unknown email and a wrong password, in the same time | Sign-up says an email is taken (needed to tell the person). |
| D | Floods, large bodies, slow clients | 600 requests a minute per client in Redis, 1 MiB bodies, Caddy's header/body/idle timeouts | Each scrypt hash takes 128 MiB, so many concurrent sign-ins from many addresses can exhaust memory before the per-client limits bite: [#55](https://github.com/ebetancourt/mindspace-hub/issues/55). No defence against a large botnet beyond these limits. |
| E | Act in another workspace | The session stores its active workspace, checked against `memberships` on every request; tenant data is read under RLS (`withTenant`) | — |

## Gateway (actions, raw proxy and the hub's MCP server)

| | Threat | Mitigation | Left |
| --- | --- | --- | --- |
| S | Call with a guessed or forged token | 256-bit secrets, only their SHA-256 stored; malformed tokens never reach the database; 10 failed lookups a minute per client | — |
| T | Replay or race a write | `Idempotency-Key` required on writes, fingerprinted by method, URL and body, stored per workspace for 24 h; a running duplicate gets 409 | — |
| T | Delete by accident or by a confused agent | DELETE needs `Confirm: true` | Agent approval gates are [#27](https://github.com/ebetancourt/mindspace-hub/issues/27). |
| T | Two writers overwrite each other's changes (lost update) | `If-Match: <revision>` on actions that declare `revision` (MCP: `expectedRevision`): a stale revision is 412 and nothing is written; `If-Match` is in the idempotency fingerprint, so a replay can't carry another revision. Google Calendar checks the etag itself, atomically | Todoist has no conditional write: the action reads the item and compares `updated_at`, then writes. A change landing between the two is overwritten (the `ponytail` note in `packages/connectors/src/todoist/index.ts`). `If-Match` is optional: a write without it is unconditional, and a `revision` field in a REST body is not a check (the input schema drops it; `/mcp` refuses it inside `input`). |
| R | An app denies a call | One `audit_log` row per call that reached its connection: token, connection, action, status, latency | The log has no payloads by design, so it shows that a write happened, not what it wrote. |
| I | A token reads beyond its grant | Scope per action, optional connection allowlist per token, connection must be in the token's workspace (RLS) and of the route's connector; anything else is 404, so ids don't leak | — |
| I | The raw proxy forwards the client's credentials or the upstream's cookies | Request and response header allowlists (never `Authorization`, `Cookie`, `Set-Cookie`), GET only, path allowlist checked exactly as sent | — |
| I | Upstream data or errors leak into logs | Audit rows hold no payloads; errors carry the upstream status class, not its body; an API key sent in the query string is added only to the outgoing request, so errors name the connector's own URL and `ctx.fetch` returns a Response with a blank `url` | An upstream that echoes its request URL in a body (a `next` link, an error text) hands a query-string key to connector code, synced records and raw-proxy callers, and a connector that fetches that URL puts it in its error message (`last_error`); prefer a header or Basic where the provider offers one. The API's request log includes URLs, so the OAuth callback's one-time `code` is logged. It is exchanged before anyone could reuse it. |
| E | An MCP tool call skips a gateway check | A `tools/call` on `/mcp` is the action's REST route, injected with the caller's own token: the same scope, allowlist, validation, `Confirm`, `Idempotency-Key` and audit row. `connectionId` must be a UUID, so it can't steer the injected path; tool names resolve only to the connector's own actions. | — |
| S | A web page drives `/mcp` from a person's browser (DNS rebinding) | `/mcp` accepts only a bearer token, never the session cookie, and sends no CORS headers | `Origin` isn't checked: without an ambient credential there is nothing for a rebound page to use. |
| D | One app exhausts an upstream quota or the hub | Per-client request budget; a read is retried once, a write never | No per-token budget yet (the `ponytail` note in `app.ts`). |
| E | Turn the hub into an SSRF proxy | `ctx.fetch` and typed-in instance addresses resolve and check every address (private, loopback, link-local, CGNAT, NAT64, 6to4 refused) and connect to the checked IP; no redirects; dev-only allowlist refused in production | — |

### MCP proxy (`/mcp/{connectionId}`)

| | Threat | Mitigation | Left |
| --- | --- | --- | --- |
| S | Use an MCP server with someone else's token | The same bearer check, then `<connectorId>:mcp`, the token's connection allowlist and RLS; a non-MCP or unknown connection is 404 | — |
| T | A confused agent runs a destructive tool | — | The proxy doesn't parse MCP, so it can't require `Idempotency-Key` or `Confirm` on tool calls or limit which tools a token may call: a token with `<id>:mcp` can call every tool the upstream account can. Tool filtering and approval gates: [#27](https://github.com/ebetancourt/mindspace-hub/issues/27). |
| R | An agent denies a tool call | One `audit_log` row per call that reached its connection (`<id>.mcp`, status, latency), including one whose client hung up first (499) | No payloads, so the row shows a call happened, not which tool. |
| I | The client's credentials reach the upstream, or the upstream's cookies or OAuth challenge reach the client | Request and response header allowlists: never `Authorization`, `Cookie`, `Set-Cookie` or `WWW-Authenticate`; `sandbox`, `nosniff`, `no-store` | — |
| D | Long-lived streams hold sockets | The upstream call ends when the client leaves; 30 s for the upstream to answer; the per-client request budget | No cap on a stream's length (the `ponytail` note in `gateway.ts`). |
| E | Reach inside through the MCP address | The connection's address (typed in) and every `ctx.fetch` go through the SSRF guard | — |

## Connect flows (OAuth and API key)

| | Threat | Mitigation | Left |
| --- | --- | --- | --- |
| S | Login CSRF: attach the attacker's account to the victim's workspace | The OAuth state is single-use, lives 10 minutes in Redis and is bound to the session that started it; PKCE | — |
| S | Steal the authorization code via the redirect | The redirect URI is fixed from `PUBLIC_URL` and registered with the provider; PKCE binds the code to the verifier | — |
| T | Swap accounts on reconnect | Connections are keyed by `(workspace, connector, external_account_id)` from `identify()`; a different account makes a new row | — |
| R | Who connected what | Not audited | [#54](https://github.com/ebetancourt/mindspace-hub/issues/54) |
| I | Credentials at rest | AES-256-GCM under `SECRETS_KEY` with a key version for rotation; connector code never sees them | `SECRETS_KEY` sits in `deploy/.env`: whoever controls the host can decrypt everything (KMS is the platform's job, deploy.md). |
| D | Hold the token row lock with a hanging token endpoint | 10 s timeout on refresh, 15 s lock timeout | Circuit breaker: [#49](https://github.com/ebetancourt/mindspace-hub/issues/49) |
| E | An instance URL pointing inside the network | The SSRF guard (above) | — |
| E | A hostile MCP server's discovery points the hub inside the network, or the person's browser at a script | Every discovered URL (resource metadata, authorization server metadata, registration and token endpoints) is fetched through the SSRF guard, with no redirects, 10 s and 64 KiB bodies (so are the token exchange, refresh and `identify()`'s `initialize`); the authorize and token endpoints must be https (no `javascript:` reaches `location.assign`); the metadata's `resource` must be the MCP server's, its `issuer` the one asked for, and it must offer PKCE S256 | — |
| S | A hostile MCP server's tokens used for another server | Each workspace registers its own client per authorization server, PKCE and `resource` bind the code and token to that server; the credential keeps its own token endpoint and client | `resource` binds only if the authorization server enforces RFC 8707: a hostile address that names a genuine authorization server ignoring it shows the person the real consent page, then gets the token. Inherent to MCP authorization. |
| I | A registered client's secret at rest | Encrypted like credentials, in `oauth_clients` (most MCP servers issue public clients with no secret) | — |
| D | A server that forgets a registered client at its authorize page strands connects | `invalid_client` at the token endpoint, at connect or refresh, drops the cached client (a refresh also sets `needs_reconnect`) | One refused at the authorize page isn't seen by the hub: its `oauth_clients` row must be deleted by hand. |

## Token store (API tokens)

| | Threat | Mitigation | Left |
| --- | --- | --- | --- |
| S | Use a leaked token | Expiry (default 90 days), revocation, last-used time shown, narrow scopes and connection allowlists | Tokens are bearer credentials: a leaked live token works until revoked or expired. |
| T | Widen a token's scopes | Scopes and allowlist are set at creation and cannot be changed; tokens are created only from a cookie session with CSRF | — |
| R | — | Creation and revocation times are stored on the row | Not in an audit trail: [#54](https://github.com/ebetancourt/mindspace-hub/issues/54) |
| I | Read secrets from the database or logs | Only SHA-256 stored, the secret shown once; the workspace prefix is not secret | — |
| D | Lookup floods | Failed lookups limited per client; malformed tokens rejected without a query | — |
| E | A token from one workspace used in another | The prefix names the workspace and the lookup runs under that workspace's RLS, so a mismatch finds nothing | — |

## Browser sessions

| | Threat | Mitigation | Left |
| --- | --- | --- | --- |
| S | Hijack someone's live sign-in view | Single-use state, 10 minutes; the WebSocket opens only for the session, workspace and origin that started it | — |
| S | Anyone on the network drives the browser service | Not published; only the API and worker share its network | `playwright run-server` has no authentication: [#56](https://github.com/ebetancourt/mindspace-hub/issues/56) before it runs anywhere else. |
| T | A hostile page steers the browser elsewhere | Top-level navigation and `ctx.browser` URLs only on the connector's `domains` | Subresources may load from anywhere public. |
| R | — | Connection rows record when a session was saved | — |
| I | Cookies or typed passwords leak to connector code or logs | Connector code gets a narrow page API with no cookie, storage, `evaluate` or CDP access; `Set-Cookie` stripped from `ctx.fetch`; typed input goes straight to the page and is never logged; sessions and saved fields encrypted at rest | — |
| I | One tenant's session in another's context | A fresh context per connection per use, no profile directory | — |
| D | Many sign-ins at once exhaust the browser | 20 connect starts a minute per user; live sign-ins capped at 2 per user and 20 per API process; each sign-in state lives 10 minutes | `ctx.browser` uses from sync jobs have no cap beyond the worker's concurrency. |
| E | A page exploits Chromium and reaches inside | Its own network with egress rules refusing private, loopback, link-local and CGNAT addresses (so not Postgres, Redis, the API or cloud metadata); runs as an unprivileged user with no capabilities | Chromium's own sandbox is off inside the container (Playwright's default), so the container is the only wall: [#56](https://github.com/ebetancourt/mindspace-hub/issues/56). |

## Worker

| | Threat | Mitigation | Left |
| --- | --- | --- | --- |
| S | A forged job syncs another workspace's connection | Each job carries `workspaceId` and `connectionId`; the worker loads the connection under that workspace's RLS and refuses a job whose workspace doesn't own it | — |
| T | Edit queued jobs or idempotency records in Redis | Redis is on a network with no route out and nothing public on it | No Redis password: anyone who can reach it already runs as the API or worker. |
| R | What a sync did | `sync_runs` per run (status, counts, error) | — |
| I | Records from one workspace in another | Writes under `withTenant`; the composite `(connection_id, workspace_id)` key rejects a row pointing across workspaces even without RLS | — |
| D | A noisy connection starves the rest | Global concurrency of 5 jobs per worker; a failing run marks its connection and stops | Per-tenant fairness is the `ponytail` note in `worker.ts`. |
| E | Upstream data used to reach inside | Same SSRF guard as the gateway; refreshed tokens taken under `FOR UPDATE` | — |
