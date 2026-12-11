# Architecture

## Runtime

```
              browser ──► apps/web (Vite SPA) ──┐ same origin (/v1 proxied in dev)
                                                ▼
 apps and agents ── Bearer token ──► apps/server  server.ts  (Fastify REST + OpenAPI)
                                         │   ▲
                         enqueue jobs    │   │ read/write under RLS
                                         ▼   │
                    Redis (BullMQ) ◄──► apps/server  worker.ts  (sync streams)
                                             │
                                   Postgres ◄┘  (source of truth, RLS per workspace)
                                             │
                                upstream APIs: Google, Todoist, … (signed by the server)
                                             │
                          browser (Chromium, playwright run-server) ──► cookie-only sites
                          used by server + worker over BROWSER_WS_URL; internet-only network
```

The API and the worker never call each other. They meet only in Postgres and the queue, so either can be scaled or restarted alone.

## Workspaces

| Workspace | Owns |
| --- | --- |
| `apps/web` | Routes. Each route fetches with the generated hooks and renders a template from `packages/ui`. No markup of its own. |
| `apps/server` | HTTP routes, the gateway that mounts connector actions, auth strategies, credential handling, jobs. |
| `packages/db` | The models: `src/schema.ts` (tables, constraints, RLS policies), `migrations/`, `withTenant()`. |
| `packages/sdk` | The connector contract. Connectors import only this, so they cannot reach server internals. |
| `packages/connectors` | One folder per connector, plus `registry.ts`. |
| `packages/client` | Generated from the server's spec. Also publishable as the public JavaScript SDK. |
| `packages/ui` | shadcn/ui primitives, atoms, blocks, page templates and Storybook. See [its README](../packages/ui/README.md). |

Drizzle has no model classes. A model is a table in `schema.ts` plus the types Drizzle infers from it, and services query through `withTenant` directly, with no repository layer.

## Tenancy

The workspace is the tenant. Tables in two groups:

- **Not tenant-scoped:** `users`, `workspaces`, `memberships`, `sessions`. They are read before a workspace is chosen. Queries on them must filter by the signed-in user.
- **Tenant-scoped:** `connections`, `credentials`, `api_tokens`, `sync_state`, `sync_runs`, `records`, `audit_log`, `oauth_clients`. Each has `workspace_id` and the policy `workspace_id = current_setting('app.workspace_id')`.

The app connects as `mindspace_app` (`docker/postgres/init.sql`), which is not a superuser, does not own the tables and lacks `BYPASSRLS`. Migrations run as the owner. `withTenant(db, workspaceId, fn)` opens a transaction and sets `app.workspace_id` locally, so the setting cannot leak to the next request that reuses the connection. With no workspace set, tenant tables return no rows.

Child tables reference a connection by the composite key `(connection_id, workspace_id)`, so the database rejects a row that points at another workspace's connection even if RLS were bypassed.

## Sign-in and web sessions

The web app signs in with an email and password or with Google, and holds a session cookie (`HttpOnly`, `SameSite=Lax`, `Secure` over https). The session row stores the SHA-256 of the cookie and the active workspace, which is checked against `memberships` on every request. State-changing cookie requests carry a double-submit CSRF token, and the auth routes are rate-limited in Redis. API clients never use the cookie; they send `Authorization: Bearer` with an API token made on the API tokens page. See [ADR 0006](adr/0006-auth.md), `apps/server/src/routes/auth.ts` and `apps/server/src/routes/tokens.ts`.

## Connections and multiple accounts

A **connector** is code: a declaration in `packages/connectors`. A **connection** is a row: one workspace's authenticated link to one upstream account.

- Everything downstream keys on `connection_id`, never on `connector_id`: credentials, jobs, records, sync runs, API paths and token restrictions.
- `connections` is unique on `(workspace_id, connector_id, external_account_id)`. Reconnecting an account updates its row; a different account creates a new one. `external_account_id` comes from the connector's required `identify()`.
- Each connection has an editable `label` ("Work", "Personal") beside the upstream account name.
- An API token can be limited to a list of `connection_ids`.
- Google's authorize request sends `prompt=consent select_account`, so connecting a second time offers the account chooser.
- Connecting is an OAuth authorization-code flow: `POST /v1/connections` returns the authorize URL and parks the state and PKCE verifier in Redis for 10 minutes; `GET /v1/oauth/callback` checks the state against the session that started it, exchanges the code, runs `identify()` and upserts. Reconnect is the same flow. See `apps/server/src/routes/connections.ts`.

See [adding-a-connector.md](adding-a-connector.md) for the contract.

## The gateway

Each surface a connector declares becomes routes:

| Surface | Route | Status |
| --- | --- | --- |
| Actions | `{METHOD} /v1/{connectorId}/{connectionId}{path}` | Built: every step below (`apps/server/src/routes/gateway.ts`) |
| Streams | Worker jobs, one scheduler per connection and stream, into `records` | Built (#14); see Sync below |
| Raw proxy | `/v1/{connectorId}/{connectionId}/proxy/*`, allowlisted, `<id>:proxy` scope | Built: GET only, `mountProxy` in `gateway.ts` |
| MCP proxy | `/mcp/{connectionId}`, streamable HTTP passthrough, `<id>:mcp` scope | Built: `mcpProxy` in `gateway.ts` |
| Hub MCP server | `POST /mcp`: every action as a tool `<connectorId>.<action>` | Built (#23): `apps/server/src/routes/mcp.ts` |

A request through the gateway goes through these steps:
1. Read the workspace from the token (`msh_<workspace>_<secret>`), then find the token's SHA-256 under `withTenant` (ADR 0006). Failed lookups are limited per IP.
2. Check that the token isn't revoked or expired, that it holds the action's scope, and that its connection allowlist includes this connection.
3. Run `withTenant(workspace)` and load the connection, which RLS confirms belongs to the workspace.
4. Load the credential, refreshing it under `FOR UPDATE` if it has expired.
5. Build `ctx` with a signed `fetch`.
6. Validate the input with the action's zod schema.
7. Enforce the idempotency key for writes and the confirmation for deletes.
8. Run `action.run(ctx, input)`.
9. Write the audit entry.

The connector code never sees the credential.

In practice the checks run in this order: bearer token and scope, input validation, the connection (404 if it isn't in the token's allowlist, this workspace or this connector), an `If-Match` the action doesn't take (400), `Confirm: true` (400), the connection's status (409 for `needs_reconnect` or `disabled`), then the `Idempotency-Key`. A write's key is stored in Redis per workspace for 24 hours with a fingerprint of the method, URL and body: a replay gets the stored response with `Idempotent-Replayed: true`, a different request with the same key gets 422, and one still running gets 409. Only a call that reached `action.run` is stored, whatever its outcome, except an upstream 401 or 429, which refused the write outright and frees the key. An action that declares `revision: true` takes an optional `If-Match: <revision>` (the `revision` its reads return), handed to `run` as `ctx.ifMatch`; a stale one is 412 `revision_mismatch` with the current revision, and nothing is written. `If-Match` on any other action is 400 `revision_not_supported`, and it is part of the idempotency fingerprint. Every error is `{error, message?, upstreamStatus?, retried?, revision?, retryAfter?}`. An upstream failure keeps its status class (a 4xx stays that 4xx, except a 401, which becomes 403 so it can't be mistaken for a bad Mindspace token, and a 429, which becomes 503 `upstream_rate_limited` with `Retry-After`, the upstream's (at most an hour) or 60 seconds, since the upstream is limiting the connection and not this client; a 5xx becomes 502; a timeout 504). A read is retried once on a transient failure (a 5xx, a timeout, the network) and a write never is; a 429 is never retried. The audit entry (`audit_log`) records the token, connection, action, status and latency, never the payload, for every call that reached its connection.

The raw proxy reuses the bearer, connection, status and ctx steps, but has no input schema, idempotency or retry. It allows only `GET` to paths that match the connector's `proxy.allow` (`*` is one segment), and checks the path exactly as it will be sent: no `#`, dot segments, encoded dots or slashes, or backslashes. It forwards a short allowlist of request headers, so the client's `Authorization` and `Cookie` never go upstream, streams the body back with a short allowlist of response headers (never `Set-Cookie`) plus `nosniff`, a sandbox CSP and `no-store`, and passes the upstream's status through, except a 401, which becomes 403. Proxied writes wait for idempotency over a streamed response.

The MCP proxy forwards bytes and the `Mcp-Session-Id` header without parsing MCP, swapping the client's Mindspace token for the upstream credential. It reuses the bearer, connection, status and ctx steps; the scope (`<connectorId>:mcp`) is checked after the connection lookup, since the URL doesn't name the connector. Responses stream back, server-sent events included, with an allowlist of headers (never `Set-Cookie` or `WWW-Authenticate`), `sandbox` and `no-store`, and an upstream 401 becomes 403. It has no idempotency or confirmation: MCP clients don't send them, and telling a destructive tool call apart needs parsing. Filtering which tools a client may use needs parsing too and comes later. A connector whose MCP URL the user types in (`instance`) goes through the same SSRF guard as every `ctx.fetch` (`services/ssrf.ts`): resolve the host, refuse private and link-local addresses, and connect to the checked IP.

`oauth2({ discover: 'mcp' })` connects with MCP authorization (`services/mcp-auth.ts`): the protected resource metadata (RFC 9728) from the MCP server's 401 or well-known URI, the authorization server's metadata (RFC 8414, its issuer checked, PKCE S256 required), then a client from `oauth_clients` or dynamic registration (RFC 7591), and the usual authorization-code flow with PKCE and `resource` (RFC 8707). Every one of those URLs comes from the upstream, so each request goes through the SSRF guard (`guardedFetch`), and the authorize and token endpoints must be https. The credential keeps the discovered token endpoint and client, so refresh works the same way.

The hub's own MCP server, `/mcp`, is one endpoint for all of a token's connections: stateless streamable HTTP with JSON responses (no SSE, no session id, no batches). `tools/list` holds an action when the token has its scope and may use at least one connection of its connector, and the tool's `connectionId` argument is an enum of exactly those connections. Its other arguments are `input` (the action's zod schema as JSON Schema), `idempotencyKey` for writes, `confirm` for confirm actions and `expectedRevision` for revision actions. A `tools/call` doesn't reimplement the gateway: it injects the action's own route (`app.inject`) with the caller's `Authorization`, the `connectionId` (a UUID, or it is refused) in the path, `idempotencyKey` as `Idempotency-Key`, `confirm: true` as `Confirm: true` and `expectedRevision` as `If-Match`. So scope, the allowlist, validation, confirmation, idempotency and the audit row are the REST action's, and a 4xx or 5xx comes back as an `isError` result holding the gateway's error envelope.

## Sync

Connecting an account upserts one BullMQ job scheduler per stream (`<connectionId>:<stream>`, every `stream.every`); disconnecting removes them, and "Sync now" (`POST /v1/connections/{id}/sync`) queues a one-off job per stream. Each job carries `workspaceId` and `connectionId`. The worker opens `withTenant(workspaceId)` and loads the connection first, so a job whose workspace doesn't own the connection finds nothing and is refused. It then writes a `sync_runs` row and calls `stream.run(ctx, cursor)` until `done`, with a fresh `buildCtx` per page so a refreshed token is used. Each page's records (deletes as tombstones in `deleted_at`) and its cursor in `sync_state` commit in one transaction, so a crash resumes from the last page. The run ends `ok` or `failed`. A failure sets the connection's `last_error` and status `error`; an ok run sets `last_sync_at` and clears them only when no stream's latest run failed, since health is per connection and runs are per stream. Concurrency is global (5 jobs per worker). The code is `apps/server/src/jobs/sync.ts`; the Sync activity page reads `GET /v1/connections/{id}/sync-runs`.

Apps and agents read what was synced with `GET /v1/connections/{id}/records/{stream}` and a bearer token holding the stream's scope (each stream declares one, e.g. `gmail:read`). Records come in the order they last changed, tombstones included, with a keyset cursor on `(updated_at, external_id)` that a client keeps to fetch only later changes. A sync page upserts its cursor in `sync_state` first, whose row lock serialises the pages of one stream, and stamps `updated_at` with `clock_timestamp()` while holding it, so stamps follow commit order and a client resuming from its cursor never misses a change that committed late. The code is `apps/server/src/routes/records.ts`.

## Browser sessions

Services without an API use the `session()` auth strategy. The person signs in inside a Chromium browser on the server, which they see and drive from the web app over a WebSocket: `POST /v1/connections` returns a single-use state (Redis, 10 minutes), and `/v1/connections/sign-in/{state}` streams screencast frames out and pointer, key and paste input in, only for the session, workspace and origin that started it (`services/sign-in.ts`). "Sign in for me" fills the connector's `form` instead and falls back to the view when MFA appears. When `signedIn` matches, its cookies and storage become the connection's encrypted credential, and `identify()` and the upsert run as for OAuth. `ctx.fetch` replays the cookies, and `ctx.browser(fn)` loads them into a fresh, per-use browser context. Connector code never sees the cookies: `Set-Cookie` is stripped from what `ctx.fetch` returns, and changes merge back into the credential under `SELECT … FOR UPDATE`. A dead session (`signedIn` fails before use) signs in again with the form fields if the person kept them, and otherwise marks the connection `needs_reconnect`. The code is `apps/server/src/services/session.ts`. See [ADR 0005](adr/0005-browser-sessions.md) and [connectivity.md](connectivity.md) for the full list of how Mindspace Hub connects.

## API and client codegen

```
zod schemas on routes and connector actions
  └─► fastify-type-provider-zod + @fastify/swagger ─► packages/client/openapi.json   (pnpm gen)
        └─► openapi-typescript ─► packages/client/src/schema.ts
              └─► openapi-fetch + openapi-react-query ─► createApi(): typed fetch + useQuery hooks
```

Only types are generated; the runtime is two small libraries. Because connector actions are real routes, each new connector shows up in the spec and in the client with full types. CI regenerates the client and fails if the committed files differ.

## Secrets

Provider credentials are encrypted with AES-256-GCM under `SECRETS_KEY`. Each row stores `key_version`, so rotation is: make the new key current (`SECRETS_KEY`, `SECRETS_KEY_VERSION`) and move the old one to `SECRETS_KEYS_PREVIOUS` (`version:base64,…`), re-encrypt rows lazily or in a job, then retire the old key. The code is `apps/server/src/services/secrets.ts`. `buildCtx` (`services/ctx.ts`) decrypts a credential into the closure of a signed `ctx`, and refreshes an expired OAuth token under `SELECT … FOR UPDATE` so concurrent callers make one exchange; `invalid_grant` marks the connection `needs_reconnect`. OAuth clients come from `MINDSPACE_<CONNECTOR>_CLIENT_ID` and `_CLIENT_SECRET`. The key comes from the environment locally and from a KMS in production.

## Production

`deploy/compose.yaml` runs the images behind Caddy, the only public listener: it terminates TLS, serves the built web app and proxies `/v1`, `/mcp` and `/health` to the API. The API sets its own security headers and limits a client (an IPv4 address or an IPv6 /64) to 600 requests a minute and 1 MiB bodies, taking the client's address from `X-Forwarded-For` only from proxies listed in `TRUST_PROXY`. Outside development and test it refuses the development-only settings (the SSRF allowlist, the test-site connector, provider URL overrides). See [deploy.md](deploy.md) and [threat-model.md](threat-model.md).

## Local development

`docker-compose.yml` runs Postgres 18, Redis 8 and the `browser` service (Playwright `run-server`, built from `docker/browser/`); the apps run on the host. The browser has its own network and egress rules that refuse private and link-local addresses, and the host ports bind to loopback. Redis runs with `noeviction` because an evicted key is a lost job. Ports default to 5460 and 6390 to avoid clashing with other local stacks; override them with `POSTGRES_PORT` and `REDIS_PORT`.
