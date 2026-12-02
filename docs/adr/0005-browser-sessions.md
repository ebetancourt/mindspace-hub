# 0005. Browser sessions for cookie-based services

Status: accepted, 2026-12-01. The contract is in `packages/sdk`; the runtime is #16 and #17 ([build plan](../build-plan.md)).

## Context

Some services a person wants to connect have no API they can use: no OAuth, no API key and no MCP server. Examples are a school portal (PRONOTE), a booking site (Booksy) and a paywalled publication (Every). The only way in is to sign in on the website, which leaves a cookie.

The local JARVIS Connector Hub handles these by copying cookies from the owner's desktop browser into a Hub-owned Chrome profile (agentcookie), or by having the owner sign in once in a visible Chrome window on the Mac. Neither fits Mindspace Hub, which is multi-tenant and runs on a server. There is no desktop browser to copy from, and other tenants' sessions must never share a profile.

## Decision

Add a fourth auth strategy, `session()`. The person signs in inside a real Chromium browser that runs on the server. They see and drive it from the web app. When sign-in succeeds, the server saves the browser's cookies and storage as the connection's credential. Later requests replay that session.

```ts
auth: session({
  loginUrl: 'https://booksy.com/en-us/login',
  domains: ['booksy.com'],                 // cookies kept, and navigation allowed, only here
  signedIn: { cookie: 'session_id' },      // or { url: 'https://booksy.com/en-us/account' }
  form: { fields, selectors, submit },     // optional unattended re-sign-in (no MFA)
})
```

### Connecting

1. For a session connector, `POST /v1/connections {connectorId}` returns a sign-in state instead of an authorize URL. The state goes into Redis with a 10-minute TTL, the same as the OAuth state.
2. The web app opens a WebSocket to `/v1/connections/sign-in/{state}`. The API instance that accepts it creates a fresh, empty Playwright context for this sign-in only, so no sticky routing is needed, and opens `loginUrl`. The server streams the page as frames (CDP `Page.startScreencast`) and replays the person's pointer, keyboard and paste events (`Input.dispatch*`, `Input.insertText`). It is a view of one tab, not a remote desktop.
3. When `signedIn` matches, the server captures `context.storageState()`, closes the context and encrypts the state into `credentials` as a normal credential. It then runs `identify(ctx)` and upserts the connection on `(workspace, connector, external_account_id)`. Multiple accounts work the same way as for OAuth.
4. If the connector declares `form`, the connect dialog offers "Sign in for me". The person types the fields into Mindspace Hub instead, and the server fills the form headlessly. If an MFA prompt or a captcha appears, it falls back to the live view. Saving the fields for re-sign-in is opt-in. They are encrypted with the session.

### Using the session

- **`ctx.fetch`** sends the session's cookies, only to hosts on `domains`, and stores any cookies the response sets. Most cookie sites work this way, with no browser running.
- **`ctx.browser(fn)`** loads the saved state into a fresh context and gives `fn` a narrow `BrowserPage`: goto, click, fill, text, and `json(urlPrefix, trigger)` for single-page apps whose data arrives over XHR. When `fn` returns, the server saves the updated state back and closes the context.
- Before each use the server checks `signedIn`. A dead session tries `form` re-sign-in if the person saved the fields. Otherwise the connection becomes `needs_reconnect` and the UI offers "Sign in again".
- Writing the updated state takes `SELECT … FOR UPDATE` on the credential row, as a token refresh does. Browser work for one connection runs one job at a time.

### Where the browser runs

The server and the worker connect to Chromium over a WebSocket (`BROWSER_WS_URL`, Playwright `connect`). Locally and in production that is a `browser` container running `playwright run-server`. A hosted CDP provider such as Browserless, Browserbase or Steel can replace it without code changes.

## Rules

- **Connector code never sees a cookie.** `BrowserPage` has no cookie, storage, `evaluate` or CDP access. The person's typed password goes from the WebSocket straight into the page and is never logged.
- **One context per connection, per use.** Nothing is shared between connections or workspaces, and there is no persistent profile directory.
- **Allowlisted navigation.** Top-level navigations and `ctx.browser` URLs must be on `domains`. Subresources such as CDNs and fonts may load from anywhere public.
- **Network isolation is the SSRF guard.** The browser container's network reaches the internet only. It cannot reach Postgres, Redis, the API or the cloud metadata address.
- **Not for Google.** Google binds its session cookies to the device (DBSC), so a captured Google session stops working. Use OAuth there. The same applies to any provider that offers OAuth or an API key: a session connector is the last resort.
- **The UI says "Sign in", never "cookies".** (Design system voice.)

## Transport order

For each provider, choose the first option that works:

1. An API with OAuth or an API key: `oauth2` or `apiKey`
2. An MCP server: `mcp` with `oauth2({ discover: 'mcp' })` or `apiKey`
3. A cookie session over plain HTTP: `session` plus `ctx.fetch`
4. A cookie session driving the page: `session` plus `ctx.browser`

Agentic, vision-driven browsing is out of scope. It needs its own decision.

## Consequences

- No migration is needed. The session is a credential like any other, and the sign-in state lives in Redis.
- It adds one infrastructure piece, the browser container, plus a WebSocket route and a sign-in view in the web app.
- The session is created from the server's IP, so sites that bind a session to its IP keep working. That is an advantage over copying cookies from a laptop.
- Sites can break selectors or block automation. Session connectors need a health check and should expect more maintenance than API connectors. Before writing one, check that the site's terms allow this kind of personal automated access.
- Importing cookies from a person's own browser (an agentcookie-style extension or file) could fill the same credential later without a new strategy. It is left out until someone needs it.
