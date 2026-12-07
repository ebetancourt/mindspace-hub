# MCP proxy and MCP authorization

MCP clients (Claude, Cursor, agents) use an upstream MCP server through a Mindspace token (#22). Two parts:
- **Connect** an MCP server that signs in with OAuth: `oauth2({ discover: 'mcp' })`. The server discovers the MCP server's authorization server, registers a client there and runs PKCE. The code is `apps/server/src/services/mcp-auth.ts` and the MCP branches in `routes/connections.ts`.
- **Use** it at `/mcp/{connectionId}`: a streamable-HTTP passthrough that swaps the client's Mindspace token for the connection's credential. The code is `mcpProxy` in `apps/server/src/routes/gateway.ts`. The route is not in OpenAPI (`hide: true`): it speaks MCP, not REST.

The one connector today is **MCP server** (`remote-mcp`, `packages/connectors/src/remote-mcp`): any remote MCP server with OAuth, at the address the person enters. A connector for a specific server would declare `mcp: { url }` instead of an `instance`.

## Sub-features

- **Connect: `POST /v1/connections {connectorId: 'remote-mcp', instance: <MCP address>}`** (session cookie + CSRF), then the same `GET /v1/oauth/callback` as [connect-oauth.md](connect-oauth.md).
  - The address follows the instance rules ([connect-api-key.md](connect-api-key.md)): https (http to loopback only on a dev allowlist), no user name or password, trailing slashes and any query dropped, and its host checked by the SSRF guard first. A private or unresolvable address: **400** `invalid_fields` with `fields.instance` "Mindspace Hub can't reach that address. Use the service's public https address."
  - **Discovery**, every request through the SSRF guard (`guardedFetch`: https or dev loopback, the checked address, no redirects, 10 s; bodies over 64 KiB refused):
    1. An `initialize` POST to the address without a token. A 401's `WWW-Authenticate` names `resource_metadata` and maybe `scope`.
    2. The protected resource metadata (RFC 9728): that URL, or else `/.well-known/oauth-protected-resource<path>`, then `/.well-known/oauth-protected-resource`. Its `resource` must be on the same origin, with the address's path or a parent of it (`/mcp` for `/mcp`, `/` for anything).
    3. The first `authorization_servers` entry's metadata (RFC 8414): `/.well-known/oauth-authorization-server<path>`, `/.well-known/openid-configuration<path>`, then `<path>/.well-known/openid-configuration`. Its `issuer` must be the one asked for, it must list `S256` in `code_challenge_methods_supported`, and its `authorization_endpoint` and `token_endpoint` must be https (so a `javascript:` URL never reaches the browser).
    4. **The client.** The workspace's row in `oauth_clients` for that issuer and redirect URI, or else dynamic client registration (RFC 7591) at `registration_endpoint`: a public client (`token_endpoint_auth_method: none`) named "Mindspace Hub" with the callback as its one redirect URI. A client secret, if the server sends one, is stored encrypted. Two connects at once may both register; the first row wins.
  - Any discovery or registration failure: **400** `invalid_fields` with `fields.instance` "Mindspace Hub couldn't sign in to an MCP server at that address. Check it's the server's MCP address, which supports sign-in." (one message, so what an upstream said stays in `api.log` as `MCP discovery failed`). A connector with a fixed `mcp.url` gets **400** `discovery_failed` instead.
  - **The authorize URL** carries `client_id`, `redirect_uri`, `state`, PKCE `S256`, `resource` (the metadata's) and `scope` (the 401's, else the metadata's `scopes_supported`, else none). The pending state in Redis holds, beside the usual state and PKCE verifier, the issuer, token endpoint, resource, scope, client id and address; never a client secret or token.
  - **The callback** exchanges the code at the discovered token endpoint through the SSRF guard, with the PKCE verifier and `resource`. An `invalid_client` answer deletes the cached client, so the next connect registers again; the person gets `connect_error=exchange` (as when the cached client changed since the connect started). A token that expires with no refresh token is `connect_error=no_refresh_token`. The credential (encrypted) holds the tokens plus what refreshing needs: token endpoint, client id and secret, resource. `identify()` sends `initialize` and keys the account on `serverInfo.name` and the address (MCP has no "who am I"), so connecting the same server again updates its one connection. It then ends the session it opened (`DELETE`).
  - **Refresh** (`services/ctx.ts`) uses the credential's token endpoint, client and `resource`, through the SSRF guard, under the usual `FOR UPDATE`.
- **Web:** Connections → **Connect MCP server** opens a dialog with one field, **MCP server address** (placeholder `https://mcp.example.com/mcp`). Connect sends the browser to the server's consent page; back on `/`, the toast "MCP server connected." and a card "MCP server / <server title>". Errors land on the address field. The card says "Not synced yet." like any connector without streams.
- **The proxy: `GET`, `POST` and `DELETE /mcp/{connectionId}`** with `Authorization: Bearer <token>`.
  - **Checks, in order:** the bearer token (401 with `WWW-Authenticate: Bearer`, 429 after 10 failed lookups a minute), a `connectionId` that isn't a UUID (400 `invalid_request`), the connection (404 if it isn't in the token's allowlist or this workspace, or its connector has no `mcp`), the scope `<connectorId>:mcp` (**403** `insufficient_scope`), the connection's status (409), the signed ctx (503 `credential_unavailable`; an expired token is refreshed on the way).
  - **Request:** the body is forwarded as bytes (not parsed; 1 MiB limit), with only `accept`, `content-type`, `mcp-session-id`, `mcp-protocol-version` and `last-event-id`, plus `accept-encoding: identity`. The client's `Authorization` and `Cookie` never go upstream; `ctx.fetch` signs it with the connection's token and sends it through the SSRF guard to the connection's address (or the connector's `mcp.url`).
  - **Response:** the upstream's status and body stream back (server-sent events included) with only `content-type`, `content-length`, `mcp-session-id` and `retry-after`, plus `nosniff`, `content-security-policy: sandbox` and `cache-control: no-store`. Never `Set-Cookie` or `WWW-Authenticate` (an upstream challenge would send the client's OAuth to the upstream's server). A **401 becomes 403**; every other status passes, so a 404 for an ended session tells the client to initialize again.
  - **Time:** 30 s for the upstream to answer; after that a stream lasts until either side closes (the upstream call is aborted when the client goes away). Unreachable is 502 `upstream_unreachable`, no answer in time 504 `upstream_timeout`. No retry.
  - **Not enforced here:** `Idempotency-Key` and `Confirm` (MCP clients don't send them, and telling a destructive tool call apart needs parsing MCP), and which tools a token may call. A token with `<id>:mcp` can call every tool the upstream account can.
  - **Audit:** one `audit_log` row, `<connectorId>.mcp` with the status, per call that reached its connection. The 404 and 403 refusals above write none.
- **Production:** Caddy routes `/mcp/*` to the API beside `/v1` (`docker/web/Caddyfile`). In dev, Vite proxies only `/v1` and `/health`, so an MCP client uses the API's port (`$MSV_API/mcp/<id>`).

## How to get to it (user POV)

Sign in, **Connect MCP server**, enter the server's MCP address, approve at the server. Then on **API tokens** create a token with "Use the MCP server’s tools (remote-mcp:mcp)", and give an MCP client `https://<hub>/mcp/<connection id>` with the header `Authorization: Bearer <token>` (Claude Code: `claude mcp add --transport http hub https://<hub>/mcp/<id> --header "Authorization: Bearer msh_…"`). The connection id is in `GET /v1/connections`.

## Driving it with verify.sh

`fake-upstream.ts` is also an MCP server with OAuth at `$MSV_UPSTREAM/mcp`: discovery at its well-known URIs, registration at `/mcp-as/register`, a consent page at `/mcp-as/authorize` (the same **Account** field, **Allow** and **Deny**, and `#scopes` showing `tools`), and tokens that need PKCE and `resource=$MSV_UPSTREAM/mcp`. Its MCP endpoint answers `initialize` with a session id (bound to the account) and `serverInfo` `fake-mcp` / "Fake MCP", `tools/list` (`whoami`, `echo`, `slow`) as JSON, `tools/call` as one server-sent event (`slow`: a progress event at once, the result a second later), a notification with 202, GET with 405, and DELETE ends the session; without a session 400, an unknown one 404. `GET /mcp-as/stats` counts registrations and open sessions, and `/mcp-as/forget` drops every client.

```sh
.claude/skills/verify-mindspace-hub/verify.sh bru mcp-proxy
.claude/skills/verify-mindspace-hub/verify.sh drive mcp-proxy
.claude/skills/verify-mindspace-hub/verify.sh cli mcp-test pnpm --filter @mindspace-hub/server exec vitest run src/routes/mcp-proxy.test.ts
```

`bruno/mcp-proxy/` signs up, connects the fake MCP server (the authorize URL's client, PKCE, resource and scope; then the connection, its address, its encrypted credential and the `oauth_clients` row in Postgres), makes a token with `remote-mcp:mcp` and one without, then speaks JSON-RPC through the proxy: initialize (session id back, sandbox headers, no `WWW-Authenticate`), the initialized notification (202), `tools/list`, a `tools/call` answered as server-sent events carrying the connection's account, the upstream's 400 without a session and 405 for GET, DELETE (then 404 in that session and no session open at the fake), 403 without the scope, 401 without a token, a private address refused at connect, and the audit rows. It runs with `--prod` too, through Caddy.

The drive is [drives/mcp-proxy.py](drives/mcp-proxy.py): the dialog's one field, a private address and a non-MCP address refused on the field, the fake's consent page (scope `tools`, `resource`, S256, a `dcr-` client), the toast and the card, the rows in Postgres (no token in the ciphertext), a token made on the API tokens page, then initialize, `tools/list`, a `tools/call` answered as server-sent events, and `slow` read as it streams (its progress event in under 0.8 s, the result after) through `/mcp/<id>` with it, and four audit rows. Screenshots: `mcp-not-an-mcp-server.png`, `mcp-consent.png`, `mcp-connected.png`, `mcp-token.png`.

`apps/server/src/routes/mcp-proxy.test.ts` runs the fake in-process: discovery, registration and PKCE with the resource; the credential and client rows; connecting again reuses the client and the connection; tools through the proxy with the session round trip, sandbox headers, a streamed tool call, the upstream's 400, 405 and 404; over a real socket, `slow`'s progress event arriving before its result exists (the proxy doesn't buffer); 403 without the scope, 401, 404 for another or an unknown connection, none audited; an expired token refreshed at the discovered endpoint; `invalid_client` dropping the cached client; and a hostile server's metadata refused (a `javascript:` authorize URL, a registration endpoint on cloud metadata, a private authorization server, another resource, another issuer, no S256), registering nothing. `packages/connectors/src/registry.test.ts` covers the contract rules for `mcp` and `discover: 'mcp'`.

## Real servers (owner-run checklist)

Not reachable from a verify instance: a real MCP server needs a public address and an account.

1. Connect Linear's MCP server (`https://mcp.linear.app/mcp`) or Notion's (`https://mcp.notion.com/mcp`); approve; see the card.
2. Make a token with `remote-mcp:mcp`; add `https://<hub>/mcp/<id>` to Claude Code with the bearer header; `/mcp` lists the server's tools, and a read-only tool works.
3. Wait past the access token's lifetime (or set `credentials.expires_at` in the past) and call a tool again: it refreshes.

## Gotchas

- One connection per server address in a workspace: `identify()` can't tell accounts apart, so connecting the same server as another account replaces the first sign-in (`ponytail` in the connector).
- A server that forgets a registered client and refuses it at its authorize page (not at the token endpoint) strands connects for that workspace: the person never returns to the callback, so the cached client is never dropped. Delete its `oauth_clients` row.
- Servers without protected resource metadata (the 2025-03-26 spec's fallback to the server's origin), without dynamic registration, or with Client ID Metadata Documents only, are refused at connect.
- Inject and Bruno collect a streamed body to the end, so they see a server-sent event response only once the upstream closes it. To see events arrive one by one, read the body as it comes: the test's `slow` case does, and through Caddy `curl -N` on `slow` prints the progress event a second before the result.
