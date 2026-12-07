# Connections page and API

This is the web app's home page, behind sign-in ([sign-in.md](sign-in.md)). It shows the accounts the workspace has connected, and buttons to connect more. A person can label (rename) and disconnect each one. Behind it is the Connections API (#7):

- `GET /v1/connections`: `{connections: [{id, connectorId, displayName, label, status, lastSyncAt, lastError, createdAt}]}`, oldest first. No credential fields.
- `PATCH /v1/connections/{id}` `{label}`: sets the label, trimmed, at most 100 characters; `null` or blank clears it. Returns the connection.
- `DELETE /v1/connections/{id}` with the header `Confirm: true`: 204. It deletes the credential, sync state, sync runs, records and its `audit_log` rows with it (`ON DELETE CASCADE`). Without the header: 400 `confirmation_required`, checked before the lookup, so any id gets it. Any other `Confirm` value is a schema 400.
- All three need a session cookie and run under `withTenant` with the session's workspace. Another workspace's id is 404 `not_found`, never 403. PATCH and DELETE first pass the double-submit CSRF check (`X-CSRF-Token` equal to the `msh_csrf` cookie, `__Host-msh_csrf` over https), so a signed-out write without it gets 403 `csrf`; with it, 401 `unauthenticated`. A request with any `Authorization` header gets 401, even with a valid API token: the cookie is ignored then, and these routes take the web session only, like token management ([api-tokens.md](api-tokens.md)).

## Sub-features

- **AppShell sidebar** (`nav[aria-label=Main]`):
  - the "Mindspace Hub" brand
  - links: Connections `/`, Sync activity `/activity`, API tokens `/tokens`, Account `/account`
  - the current page has `aria-current="page"`
  - `/account` is the Account page ([account-page.md](account-page.md)) and `/tokens` is the API tokens page ([api-tokens.md](api-tokens.md)). `/activity` is the Sync activity page ([sync.md](sync.md)); any unknown path renders this page, with Connections current
  - at the bottom: the workspace name, the signed-in email and a **Sign out** button
  - the sonner `Toaster` (bottom right, `section[aria-label^=Notifications]`) for connect results ([connect-oauth.md](connect-oauth.md), [connect-api-key.md](connect-api-key.md))
- **Page header:**
  - an `h1` reading "Connections"
  - the description "Accounts Mindspace Hub syncs for you. Connect as many accounts of each type as you need."
  - one **Connect {name}** button per catalogue entry from `GET /v1/connectors`, in registry order: Google, Todoist, Karakeep, MCP server, and Test site and Test API key on the verify instance (`MINDSPACE_TEST_SITE=1`)
- **Loading:** "Loading connections…" (`role="status"`) until both `GET /v1/connectors` and `GET /v1/connections` answer.
- **Load error:** if either fails (after react-query's 3 retries, about 7 seconds), a `role="alert"` banner "Connections could not be loaded. Reload the page to try again." and no empty state.
- **Empty state:** "No connections yet" (`[data-slot=empty-title]`) and "Connect an account to start syncing it."
- **With connections**, from `GET /v1/connections`:
  - one card per account: an `h2` title "Name · Label" (just "Name" with no label), the account (`displayName`), a status badge (`active` Healthy, `needs_reconnect` Reconnect needed, `disabled` Paused, `error` Sync failed), and a detail line: `lastError`, else "Last synced <local date and time>.", else "Not synced yet."
  - **Sync now** (or **Reconnect {name}** when it needs reconnecting; none when it is paused or its connector has no streams, like Karakeep), **Rename** and **Disconnect** buttons. All three have accessible names that say which card: "Sync now Google · Personal (ada@example.com)", "Rename Google · Personal (ada@example.com)", "Disconnect Todoist (bob@todoist.example)".
  - a `role="status"` warning banner per connection that needs reconnecting: "… needs reconnecting" / "Sync is paused until you reconnect."
- **Rename** opens a dialog "Rename connection" with a **Label** input (`#connection-label`) prefilled with the current label, **Cancel** and **Save**. Saving an empty label clears it.
- **Disconnect** opens an alert dialog "Disconnect {title} ({account})?" with **Cancel** and **Disconnect**. Only the confirm sends the DELETE (with `Confirm: true`).
- Connecting (`POST /v1/connections`, the OAuth callback, the API-key dialog and the live sign-in) is in [connect-oauth.md](connect-oauth.md), [connect-api-key.md](connect-api-key.md) and [browser-sessions.md](browser-sessions.md), each with its own Bruno folder and drive. A connect started without a dialog that fails shows a page banner; errors from a dialog stay in it. A session connector's 202 replaces this page with the "Sign in to {name}" view until it connects, is cancelled or fails.
- A rename or disconnect that fails shows a `role="alert"` banner ("The label was not saved. Try again." / "The account was not disconnected. Try again."). The list refetches either way.
- **Theme** follows the OS: the `.dark` class on `<html>` tracks `prefers-color-scheme`, at load and on every change.
- **Connect {name}** and **Reconnect {name}** start the OAuth flow for an OAuth connector ([connect-oauth.md](connect-oauth.md)), and open the "Connect {name}" dialog for an API-key connector, starting with the address field when the connector has an instance ([connect-api-key.md](connect-api-key.md)). An OAuth connector with an instance (MCP server) opens the dialog with only the address, empty for **Reconnect** too, then the OAuth flow ([mcp-proxy.md](mcp-proxy.md)). A session connector with an instance (Test site) opens the same dialog with only the address, then the live sign-in ([browser-sessions.md](browser-sessions.md)); without an instance it goes straight to the sign-in. **Sync now** calls `POST /v1/connections/{id}/sync` and toasts "Sync started. Follow it on the Sync activity page.", or shows the banner "The sync did not start. Try again." ([sync.md](sync.md)).


## How to get to it (user POV)

Open the web app's root URL and sign in. Signed out, it redirects to `/sign-in`.

## Driving it with verify.sh

```sh
.claude/skills/verify-mindspace-hub/verify.sh drive connections-page
```

```sh
.claude/skills/verify-mindspace-hub/verify.sh bru connections
```

The drive is [drives/connections-page.py](drives/connections-page.py). It signs up a fresh account, then checks the signed-in email in the sidebar (`span.truncate:last-of-type`; the first is the workspace name), the heading, description, sidebar links and current page, the Connect buttons from the catalogue, the empty state and both themes. Then it **seeds one connection per status** into the workspace and reloads: the four cards, titles, badges, detail lines, the reconnect banner, which cards have Sync now, and its toast. It renames a card (and checks `connections.label`), clears the label, cancels a disconnect, confirms one (and checks the row is gone), blocks the item routes with CDP `Network.setBlockedURLs` to show a failed rename's banner, blocks `/v1/connections` to show the load error, and checks an unknown path still renders this page. The block lives in the shared Chromium; `sign_in()` clears it at the start of every drive, so a run that dies mid-block doesn't fail the next drive's requests.

**Seeding:** a connect flow can't make a row in every status, so the drive and `bruno/connections` insert them straight into the verify Postgres **as the owner role**, which bypasses RLS: `docker exec <project>-postgres-1 psql -U mindspace` (`psql()` in `browse_helpers.py`; in Bruno, a `child_process` call, which is why `verify.sh bru` runs the developer sandbox). Seeding is setup only. Every action under test goes through the real route as the signed-in user.

The proof is the PASS line, `connections-light.png`, `connections-dark.png`, `connections-rows-light.png`, `connections-rows-dark.png`, `rename-dialog.png`, `disconnect-dialog.png`, `after-disconnect.png`, `connections-load-failed.png`, and `web.log` showing no errors. The button list comes from the API, so the run also proves the Vite `/v1` proxy and the catalogue.

`bruno/connections/` signs up, seeds two connections (the second with a credential and sync rows) plus a connection in **another workspace**, then lists, renames, disconnects without and with `Confirm`, checks the cascade in the database, gets 404 for the other workspace's connection on PATCH and DELETE, and 401 signed out (07). `apps/server/src/routes/connections.test.ts` proves the same against the app role, plus label validation, CSRF and the cascade to `records` (Bruno doesn't seed records). The rename, disconnect and API-key connect dialogs have story tests with play functions (`Rename`, `Disconnect`, `ConnectApiKey`, `ConnectApiKeyRejected`, `ConnectInstance`; `pnpm test`); the `Loading` and `LoadFailed` stories only render.

## Gotchas

- Drive with `open_app()`, not `new_tab`/`goto_url` alone. A background tab never receives `matchMedia` change events, so the theme won't switch. browser-use's `fill_input` also sends the tab to the background (`document.visibilityState` becomes `hidden`). `click_button` brings it back before it measures and clicks. A hidden tab measures the wrong box, so the click lands on a `div` and the form never submits. If you click some other way after filling a form, call `activate_tab(current_tab())` first.
- The seeded connections have no credential, so the worker's run after Sync now fails (`no credential for connection …`); the drive clicks it on the card that is already failing.
- The dialogs fade in. Wait a moment before a screenshot, or it catches them half-drawn.
- `click_button` takes the first button with that exact name. Card buttons carry the card in their name, so use the full name ("Disconnect Todoist (bob@todoist.example)"); the dialog's own confirm is plain "Disconnect".
- Headless Chromium starts with the host OS colour scheme. Set it explicitly with `color_scheme()` before taking screenshots.
- If the API itself is down or slow, `GET /v1/me` fails first: the page stays blank, then redirects to `/sign-in` on any error, not only a 401 (`apps/web/src/session.tsx`), so `sign_in()` times out. Check `doctor` and `api.log`, not the page.
- Bruno's cookie jar would add cookies the requests never asked for (a stale `msh_csrf` makes a PATCH 403), so `verify.sh bru` passes `--disable-cookies`. Every request sends its cookies by hand.
