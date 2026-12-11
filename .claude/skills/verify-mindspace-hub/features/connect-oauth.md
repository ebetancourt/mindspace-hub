# OAuth connect and reconnect

"Connect Google" and "Connect Todoist" on the Connections page ([connections-page.md](connections-page.md)) start an OAuth authorization-code flow (#8). Any number of accounts per service: the callback upserts on `(workspace, connector, external_account_id)`, so another account adds a row, and the same account again (Connect or **Reconnect**) updates its row: status back to `active`, `last_error` cleared, the label kept, a new encrypted credential.

## Sub-features

- **Start:** `POST /v1/connections {connectorId}` (session cookie + CSRF) → 200 `{authorizeUrl}`. It carries `response_type=code`, `client_id`, `redirect_uri=<PUBLIC_URL>/v1/oauth/callback`, the connector's OAuth `auth.scopes` (joined with its `scopeSeparator`; not its Mindspace token scopes, so `google:proxy` doesn't change the grant), `state`, and `code_challenge` + `S256` unless the connector sets `pkce: false` (Todoist). Then the connector's `authorizeParams`: Google adds `access_type=offline` and `prompt=consent select_account`.
  - The state, the PKCE verifier, the user and the workspace go into Redis as `oauth:<state>` for 600 seconds. Errors: 404 `unknown_connector`, 404 `not_configured` (no `MINDSPACE_<ID>_CLIENT_ID`), 400 `unsupported_auth` (not reached today; MCP discovery's `oauth2({ discover: 'mcp' })` is [mcp-proxy.md](mcp-proxy.md), API keys are [connect-api-key.md](connect-api-key.md), sessions [browser-sessions.md](browser-sessions.md)), 401, 403 `csrf`, and 429 `rate_limited` after 20 connects a minute per user (shared with API-key connects, MCP connects and browser sign-in starts). In that order: 403, 401, 404 `unknown_connector`, 400, 404 `not_configured`, 429, so a `not_configured` start spends no rate-limit slot.
- **Callback:** `GET /v1/oauth/callback?code&state` takes the state out of Redis (`GETDEL`: single use), and refuses it unless the request carries the session of the user and workspace that started it. Then it exchanges the code (client secret, PKCE verifier), runs the connector's `identify()` with the new token through a signed ctx, upserts the connection and stores the credential encrypted (`credentials.expires_at` from `expires_in`). After the commit it schedules the connector's sync streams, one BullMQ job scheduler each, whose first run starts at once ([sync.md](sync.md); a scheduling failure is logged as `scheduling sync failed` and the account stays connected). It always redirects: `/?connected=<connectorId>`, or `/?connect_error=<reason>`:
  - `state`: missing, forged, expired, replayed, or another session's
  - `denied`: the provider sent `error` (the person clicked Deny) or no code
  - `exchange`: the token endpoint failed, or answered with no `access_token`
  - `no_refresh_token`: the token expires but came with no refresh token, so it would die within the hour. Nothing is stored.
  - `identify`: `identify()` failed or returned no account id (logged in `api.log`)
  - `not_configured`
  - `server`: anything unexpected, such as a database error or a deadlock with a concurrent token refresh (logged as `oauth callback failed`). Connecting again retries.
- **Web:** For an OAuth connector, Connect and Reconnect POST and then send the browser to `authorizeUrl` (an API-key connector, or any connector with an instance, such as a session or MCP server, opens a dialog instead). Back on `/`, a toast (sonner, bottom right, `[data-sonner-toast]`) says "Google connected." or the error: "The connection was cancelled." (`denied`), "That connect link expired or was already used. Try again." (`state`), "The provider did not allow offline access. Try again and approve every permission." (`no_refresh_token`), else "The account could not be connected. Try again.". The query is then dropped from the URL. A start that fails shows a `role=alert` banner instead ("This server isn't set up to connect that service yet." for `not_configured`).
- **OAuth clients and endpoints** come from the env: `MINDSPACE_<ID>_CLIENT_ID` / `_CLIENT_SECRET`, plus `MINDSPACE_<ID>_AUTHORIZE_URL`, `_TOKEN_URL` and `_BASE_URL` overrides (`packages/connectors/src/registry.ts`; refused at boot outside development and test, [local-stack.md](local-stack.md)) that point a connector at another provider. The verify instance uses them for the fake upstream; production leaves them unset. Since #15 `identify()` goes through the SSRF guard, so a provider on loopback or a private address also needs `MINDSPACE_SSRF_ALLOW` (the verify instance sets `127.0.0.0/8,::1/128`); without it the callback ends in `connect_error=identify`. The token exchange is checked by `credentialSafe` only: its URL is configuration, not user input.

## How to get to it (user POV)

Sign in, then click **Connect Google** or **Connect Todoist**. On a card that needs reconnecting, click **Reconnect {name}**.

## Driving it with verify.sh

`verify.sh up` starts **`fake-upstream.ts`** (which also fakes Karakeep for [connect-api-key.md](connect-api-key.md)) (tmux window `fake-upstream`, log `fake-upstream.log`, port 7160 + offset, `$MSV_UPSTREAM`) and writes the instance env so both connectors use it: clients `fake-<id>-client` / `fake-<id>-secret`, and every URL at `$MSV_UPSTREAM/<id>/…`. Its consent page has an **Account** field (`#account`, default `ada@example.com`), **Allow** and **Deny**. The account name becomes the upstream identity (`sub`/`id` is a hash of it, the email is the name). Google tokens expire in an hour and come with a refresh token, except for an account whose name starts with `norefresh`; Todoist tokens never expire. `doctor` checks it.

```sh
.claude/skills/verify-mindspace-hub/verify.sh drive connect-oauth
.claude/skills/verify-mindspace-hub/verify.sh bru connect
```

The drive is [drives/connect-oauth.py](drives/connect-oauth.py). It signs up, connects Google as ada (the fake consent page shows the Gmail scope), sees the toast and the card, connects a second Google account (two cards), marks ada `needs_reconnect` with `psql()`, reconnects ada from her card's **Reconnect Google** button (still two cards, both active), denies a Todoist connect (toast, no card), connects Todoist, and checks in Postgres: three connections, one encrypted credential each (no token in the ciphertext), an expiry on Google's and none on Todoist's. It then opens `/?connect_error=state`, `no_refresh_token` and `server` to check their toasts. Screenshots: `fake-consent.png`, `connected-google.png`, `needs-reconnect.png`, `connect-denied.png`, `connected-three.png`.

`bruno/connect/` signs up, checks Google's and Todoist's authorize URLs (state, PKCE or not, scopes, prompt, offline access), gets `state` for a forged state, plays the consent page with axios and follows the provider back into the callback with the session cookie (302 `/?connected=google`, then the row and its encrypted credential in Postgres), gets `state` again on replay, and 404 for an unknown connector. The three callback requests (`04`–`06`) set `followRedirects: false`, so they see the callback's 302.

`apps/server/src/routes/connect.test.ts` runs the same fake upstream in-process: the authorize URLs and the state's TTL in Redis, unknown-connector and signed-out starts, a second account adds a row, reconnecting updates the row (label kept), a bad, replayed, expired or other session's state is refused, a missing refresh token is an error that stores nothing, an unexpected failure redirects to `server` and stores nothing, Deny comes back as `denied`, and Todoist's credential has no expiry.

## Real providers (owner-run checklist)

Verified-unreachable here: no real Google or Todoist OAuth client exists for this repo. With real clients in `.env` (`MINDSPACE_GOOGLE_CLIENT_ID/SECRET`, `MINDSPACE_TODOIST_CLIENT_ID/SECRET`, redirect URI `<PUBLIC_URL>/v1/oauth/callback` registered with each provider, no `_URL` overrides):

1. `pnpm dev`, sign in, **Connect Google**: Google shows the account chooser and the consent screen with Gmail, Calendar and Drive. Allow → "Google connected." and a card with the Google email.
2. **Connect Google** again with a second Google account → a second card.
3. Revoke Mindspace Hub at https://myaccount.google.com/permissions, then make a gateway call after the access token expires, so it refreshes → the card says "Reconnect needed"; **Reconnect Google** with the same account → the same card is healthy again.
4. **Connect Todoist** → Todoist's consent → "Todoist connected." and a card with the Todoist email.
5. In Postgres, `credentials` has one row per connection and no readable token.

## Gotchas

- The callback is a top-level navigation back from the provider, so it gets the session cookie (`SameSite=Lax`). Driving it with curl or Bruno, send the session cookie yourself or it answers `state`.
- A state is spent on the first callback, good or bad. Start a new connect for each try.
- `cli test pnpm test` runs with the instance env, so the registry there points at the fake upstream too. `connect.test.ts` starts its own fake and sets the env before importing the app.
