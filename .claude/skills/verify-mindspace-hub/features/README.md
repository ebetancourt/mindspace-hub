# Mindspace Hub feature map

One file per user-facing feature. Each file covers what the feature is, how a user reaches it, how to drive it with `verify.sh`, and what end state proves it. Users here are both people (the web app) and developers or agents (the CLI and HTTP API).

| Feature | Surface | Harness | File |
| --- | --- | --- | --- |
| Local stack: install, database, migrate, run, env and secrets checks | Terminal | `cli`, tmux | [local-stack.md](local-stack.md) |
| Codegen and checks: `pnpm gen`, typecheck, tests, Storybook | Terminal, Storybook | `cli`, `drive` | [codegen-and-checks.md](codegen-and-checks.md) |
| Connector catalogue `GET /v1/connectors` | HTTP | `bru` | [connector-catalogue.md](connector-catalogue.md) |
| Gateway action routes `/v1/{connector}/{connection}/…`: Google and Todoist reads and writes, Karakeep, against the fake upstream; idempotency, confirmation, `If-Match` revisions, upstream errors, `audit_log` | HTTP | `bru`, `cli` | [gateway-actions.md](gateway-actions.md) |
| Todoist's surface (#67): 41 actions over tasks (inbox, filter, completed, move, reopen), projects (archived, archive), sections, labels, comments, reminders and the activity log; hash revisions; a Todoist 429 as 503 | HTTP | `bru`, `cli` | [todoist.md](todoist.md) |
| Hub MCP server `POST /mcp`: one tool per action the token may call, scope and allowlist filtering, confirm, idempotency and `expectedRevision` as arguments, a real MCP client (the Inspector CLI) | HTTP, Terminal | `bru`, `cli` | [hub-mcp.md](hub-mcp.md) |
| Raw proxy `/v1/{connector}/{connection}/proxy/*`: allowlisted reads (Google), header stripping, binary passthrough, against the fake upstream | HTTP | `bru`, `cli` | [raw-proxy.md](raw-proxy.md) |
| Sign-up, sign-in and web sessions `/v1/auth/*`, `/v1/me`, `/sign-in` | HTTP, Web | `bru`, `drive` | [sign-in.md](sign-in.md) |
| Connections page and API `/v1/connections`: list, rename, disconnect | HTTP, Web | `bru`, `drive` | [connections-page.md](connections-page.md) |
| Account page and account routes `PATCH`/`DELETE /v1/me`, `/account` | HTTP, Web | `bru`, `drive` | [account-page.md](account-page.md) |
| API tokens `/v1/tokens`, the bearer middleware, `/tokens` | HTTP, Web | `bru`, `drive` | [api-tokens.md](api-tokens.md) |
| Browser sessions: live sign-in `POST /v1/connections` (202) and its WebSocket, "Sign in for me", the browser service, cookie-jar `ctx.fetch`, `ctx.browser` | HTTP, Web, Terminal | `bru`, `drive`, `cli` | [browser-sessions.md](browser-sessions.md) |
| OAuth connect and reconnect `POST /v1/connections`, `/v1/oauth/callback`, against the fake upstream | HTTP, Web | `bru`, `drive` | [connect-oauth.md](connect-oauth.md) |
| API-key connect `POST /v1/connections {fields, instance}` (Karakeep), the instance address and the SSRF guard; key shapes (query, header map, HTTP Basic) through the Test API key connector, its action and raw proxy; against the fake upstream | HTTP, Web | `bru`, `drive` | [connect-api-key.md](connect-api-key.md) |
| MCP proxy `/mcp/{connection}` and MCP authorization (discovery, dynamic client registration, PKCE) for `remote-mcp`, against the fake upstream's MCP server | HTTP, Web | `bru`, `drive`, `cli` | [mcp-proxy.md](mcp-proxy.md) |
| Public listener: TLS (Caddy), security headers, body and request limits, trusted proxy, the production guard, the images and `deploy/compose.yaml` (`prod-up`) | HTTP, Terminal | `bru`, `bru --prod`, `cli` | [public-listener.md](public-listener.md) |
| End-to-end journey: sign up → connect Google → token → call, on a verify instance and over https against the images | Web, HTTP | `drive`, `drive --prod` | [e2e-journey.md](e2e-journey.md) |
| Background sync (the worker, streams, schedulers), `GET /v1/connections/{id}/sync-runs`, `POST /v1/connections/{id}/sync`, `/activity`, the records API `GET /v1/connections/{id}/records/{stream}` | HTTP, Web, Postgres, Redis | `bru`, `drive` | [sync.md](sync.md) |

A feature with a web surface keeps its browse recipe in `drives/<feature>.py`, linked from its file, so `verify.sh drive --all` and CI run it. Every web route except `/sign-in` and `/sign-up` needs a session, so drives start with `sign_in()`.

Secrets encryption (#2) and the signed ctx (#6) are reached through connecting ([connect-oauth.md](connect-oauth.md), [connect-api-key.md](connect-api-key.md)), which encrypts the credential and runs `identify()` with a signed ctx, through the gateway ([gateway-actions.md](gateway-actions.md)), which decrypts it, refreshes an expired token and runs actions, and through sync ([sync.md](sync.md)), which refreshes it too. Their boot-time env checks are in [local-stack.md](local-stack.md), and their unit-test proofs are in [local-stack.md](local-stack.md) and [gateway-actions.md](gateway-actions.md). The SSRF guard every OAuth and API-key `ctx.fetch` goes through is in [connect-api-key.md](connect-api-key.md). Add a file here in the same PR that ships each one ([docs/build-plan.md](../../../../docs/build-plan.md)).
