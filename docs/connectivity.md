# Connectivity

This page lists every way Mindspace Hub connects: how people, apps and agents reach it, how it signs in to upstream services, and what it can't connect to yet. Statuses are as of 2026-12-03.

- **Contract**: declared in `packages/sdk` and checked by `validateConnector`. The runtime is not built yet.
- **Built**: works today.
- **Planned**: in [build-plan.md](build-plan.md), with its issue number.

## 1. Inbound: who talks to Mindspace Hub

| Caller | Endpoint | Auth | Status |
| --- | --- | --- | --- |
| A person in the web app | Same-origin SPA calling `/v1/*` | Session cookie and CSRF token | Built (#4) |
| Apps and agents: typed actions | `{METHOD} /v1/{connectorId}/{connectionId}{path}`, one route per connector action, in OpenAPI | Bearer API token with `area:read\|write\|delete` scopes, optionally limited to some connections. Writes need `Idempotency-Key`; deletes need confirmation. | Built (#12) |
| TypeScript apps | `packages/client`: typed fetch client and React Query hooks generated from OpenAPI | As above | Built |
| Other languages | `packages/client/openapi.json` (OpenAPI 3) | As above | Built |
| Apps that need an endpoint with no typed action | Raw proxy `/v1/{connectorId}/{connectionId}/proxy/*`, limited to the connector's `proxy.allow` | `<id>:proxy` scope. GET only. | Built (#20) |
| MCP clients such as Claude, Cursor and agents: every typed action | `POST /mcp`, one MCP server whose tools are `<connectorId>.<action>` with a `connectionId` argument | The same bearer token: its scopes and connection allowlist filter the tools. Writes need an `idempotencyKey` argument; deletes need `confirm: true`. | Built (#23) |
| MCP clients such as Claude, Cursor and agents | `/mcp/{connectionId}`, a streamable HTTP passthrough to the connector's MCP upstream | `<id>:mcp` scope | Built (#22) |
| Catalogue | `GET /v1/connectors`: connector types, auth kind, connect-form JSON Schema, scopes and surfaces | None | Built |

## 2. Outbound: how Mindspace Hub signs in to services

Each connection is one upstream account, and every type supports multiple accounts per workspace through `identify()`.

| Strategy | Mechanism | Fits | Status |
| --- | --- | --- | --- |
| `oauth2({ authorizeUrl, tokenUrl, scopes })` | Authorization code, PKCE on by default, refresh tokens refreshed under `FOR UPDATE`. One OAuth app per deployment (`MINDSPACE_<ID>_CLIENT_ID/SECRET`). | Google (Gmail, Calendar, Drive), Todoist, Synci, Trakt, YNAB, Microsoft 365, Notion, Slack, Dropbox | Built: connect and reconnect (#8), refresh (#6); used by sync (#14) and, from #12, actions |
| `oauth2({ discover: 'mcp' })` | MCP authorization: protected-resource and authorization-server discovery, dynamic client registration (one client per workspace and server, in `oauth_clients`), PKCE with `resource`. Every discovered URL goes through the SSRF guard. | Remote MCP servers with OAuth, such as Linear's and Notion's: the MCP server connector (`remote-mcp`) takes any one's address | Built (#22) |
| `apiKey({ fields, header, format })`, or `headers: {…}`, `query: {…}`, `basic: { user, pass }` | The user fills a form rendered from zod. Templates such as `Bearer {key}` fill one header, a map of headers, query parameters, or HTTP Basic. The hub never hands a query-string key to connector code, errors or logs (an upstream that echoes its request URL still can). | Readwise, Hardcover (GraphQL), Karakeep, YNAB personal tokens, OpenAI-style APIs, MCP servers that take a bearer key; Trello (query), Jira Cloud, Twilio and Zendesk (Basic) | Built (#10): connect form, `identify()`, encrypted fields; first connector Karakeep. Query, header map and Basic (#24) |
| `session({ loginUrl, domains, signedIn, form? })` | The user signs in inside Chromium on the server through a live view. Cookies and storage become the encrypted credential, replayed by `ctx.fetch` or used in `ctx.browser`. Optional saved-form re-sign-in. See [ADR 0005](adr/0005-browser-sessions.md). | Sites with only a web sign-in: Booksy-style booking, Every-style paywalled reading, PRONOTE-style school portals (with an instance address) | Built: `ctx.fetch`, `ctx.browser` and the browser service (#16); live sign-in, "Sign in for me" and re-sign-in with kept fields (#17). First real connector: #19 |

## 3. What a connector exposes

| Surface | What callers get | Upstream access inside it |
| --- | --- | --- |
| `actions` | Typed REST routes with zod input and output | `ctx.fetch` / `ctx.json` (signed; any HTTP method upstream) and, for sessions, `ctx.browser` |
| `streams` | Scheduled incremental sync into `records`, with a cursor in `sync_state` and history in `sync_runs`. Built (#14): Gmail, Calendar, Drive, Todoist tasks and projects. Apps read them with `GET /v1/connections/{id}/records/{stream}` and the stream's scope (#21) | As above |
| `proxy` | Allowlisted raw passthrough | Signed by the server |
| `mcp` | MCP upstream proxied byte for byte at `/mcp/{connectionId}` (#22) | Credential swapped in by the server |

**Per-connection instance URL** (built, #15): a connector declares `instance: { label, example, default?, path? }`, and the connect form asks for the service's address (self-hosted Karakeep, Home Assistant, Nextcloud, a Jira site, an MCP server's endpoint). The server takes https only (http just to loopback, which the guard still refuses in production), refuses an address that resolves to a private, loopback, link-local or reserved address, and stores `<address><path>` as the connection's base URL (`connections.settings.baseUrl`). API-key and session connectors (#17: the address's host becomes a session domain, and `loginUrl` may be a path on it).

**SSRF guard** (built, #15): every OAuth and API-key `ctx.fetch` resolves its host through a check that refuses private, loopback, link-local (cloud metadata), CGNAT, multicast and reserved ranges, IPv4 and IPv6, and connects to the address it checked, so a second DNS answer can't swap in a private one. Signed requests follow no redirect and time out after 30 seconds unless the connector passes its own signal. A dev or verify instance may allow ranges with `MINDSPACE_SSRF_ALLOW` (CIDRs); production leaves it unset. See `apps/server/src/services/ssrf.ts`. A session connector's `ctx.fetch` (#16) sends only to the connector's own `domains`; with an instance address it also checks the host through the guard before each request (#17), though Playwright connects itself, so it can't pin the checked address. `ctx.browser` and the live sign-in are fenced by the browser service's egress rules ([ADR 0005](adr/0005-browser-sessions.md)).

Anything that runs over HTTP(S) can be called from `ctx.fetch`: REST, GraphQL, form posts, XML and SOAP, file downloads, and WebDAV, CalDAV and CardDAV methods such as `PROPFIND` and `REPORT`.

## 4. Not supported yet

Each gap is listed with what it would take. Most are one new strategy in `packages/sdk` plus one in `apps/server/src/auth-strategies/`, with no migration.

| Gap | Examples | What it would take |
| --- | --- | --- |
| Per-connection instance URL with OAuth | Mastodon (an app registered per server) | Built for API keys (#15), sessions (#17) and MCP servers (#22: dynamic registration per server), see section 3. For other OAuth, per-instance app registration. |
| OAuth 2 device flow (RFC 8628) | TVs and CLIs; optional for Trakt | An `oauth2({ device: true })` variant: show the user code and poll (#26) |
| OAuth 2 client credentials and service accounts | Google service-account JWT, Microsoft app-only, B2B APIs | A strategy that mints tokens from a stored key, with no user redirect (#26) |
| OAuth 1.0a | Garmin, older Twitter/X and Etsy APIs | A strategy that signs each request in `ctx.fetch` (#26) |
| Request signing (AWS SigV4, HMAC) | AWS APIs, exchange and trading APIs | A strategy that signs in `ctx.fetch` (#26) |
| mTLS and client certificates | Open Banking and some enterprise APIs | A per-connection TLS dispatcher in `ctx.fetch` (#26) |
| Bring-your-own OAuth app per workspace | Teams with their own Google Cloud project | Listed under Later in the scope (#26) |
| Inbound webhooks and push from providers | Gmail Pub/Sub, Calendar and Drive watch channels, Todoist webhooks | A `webhooks` surface: a public route with per-connector signature checks that enqueues a sync. Listed under Later. (#25) |
| Outbound events to apps | "Tell my agent when a new email syncs" | Webhook subscriptions or SSE over changes to `records`. Not planned yet. (#27) |
| Local (stdio) MCP servers | Desktop MCP servers started with `npx` | A sandboxed container per connection. Only remote streamable-HTTP MCP is supported. |
| Protocols other than HTTP | IMAP and SMTP for generic email, SFTP, databases, gRPC, upstream WebSockets | `ctx` only offers `fetch`. Each protocol would be a new `ctx` capability. |
| Resources on the person's own devices | Apple Notes, iMessage, local files, a home server behind NAT | A relay agent on the device, for example over Tailscale. Out of scope for a hosted service. |
| Importing cookies from the person's browser | Copying a session from Chrome (agentcookie-style) | Fill the same `session` credential from an upload or extension. Deferred in ADR 0005. |
| Mindspace Hub as an OAuth provider | Third-party apps asking a person for access instead of the person pasting an API token | An authorization server for Mindspace tokens. Not planned. |
| Path parameters in actions | `/tasks/:id` | Pass IDs in `input` for now (contract rule) |

## 5. Choosing a transport for a new service

1. It has an OAuth API: use `oauth2`.
2. It has API keys or personal tokens: use `apiKey`.
3. It has a remote MCP server and you want its tools as they are: use `mcp`, with `oauth2({ discover: 'mcp' })` or `apiKey`.
4. It has only a web sign-in, and the site's own JSON endpoints work with cookies: use `session` and `ctx.fetch`.
5. It has only a web sign-in, and the pages need JavaScript: use `session` and `ctx.browser`.

Never use `session` for Google or any other provider that offers OAuth.
