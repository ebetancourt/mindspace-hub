# Connections page

This is the web app's home page, behind sign-in ([sign-in.md](sign-in.md)). It shows the accounts the workspace has connected, and buttons to connect more.

## Sub-features

- **AppShell sidebar** (`nav[aria-label=Main]`):
  - the "Mindspace Hub" brand
  - links: Connections `/`, Sync activity `/activity`, API tokens `/tokens`, Account `/account`
  - the current page has `aria-current="page"`
  - `/account` is the Account page ([account-page.md](account-page.md)) and `/tokens` is the API tokens page ([api-tokens.md](api-tokens.md)). The Sync activity page isn't built yet, so `/activity` and any unknown path still render this page, with Connections current
  - at the bottom: the workspace name, the signed-in email and a **Sign out** button
- **Page header:**
  - an `h1` reading "Connections"
  - the description "Accounts Mindspace Hub syncs for you. Connect as many accounts of each type as you need."
  - one **Connect {name}** button per catalogue entry from `GET /v1/connectors`, in registry order
- **Empty state:** "No connections yet" (`[data-slot=empty-title]`) and "Connect an account to start syncing it."
- **With connections** (only in Storybook today; the route passes `connections={[]}` until #7):
  - one card per account: an `h2` title "Name · Label" (just "Name" without a label), the account, and a status badge (Healthy, Reconnect needed, Paused, Sync failed)
  - **Sync now** / **Reconnect {name}** / **Disconnect** buttons
  - a `role="status"` warning banner per connection that needs reconnecting: "… needs reconnecting" / "Sync is paused until you reconnect."
- **Theme** follows the OS: the `.dark` class on `<html>` tracks `prefers-color-scheme`, at load and on every change.
- Today every button in `main` runs `alert("<Handler>: not built yet (docs/build-plan.md)")`. The prefix is the handler's name, not the button label: Connect, Reconnect, Disconnect or Sync.

## How to get to it (user POV)

Open the web app's root URL and sign in. Signed out, it redirects to `/sign-in`.

## Driving it with verify.sh

```sh
.claude/skills/verify-mindspace-hub/verify.sh drive connections-page
```

The drive is [drives/connections-page.py](drives/connections-page.py). It signs up a fresh account, then checks the signed-in email in the sidebar (`span.truncate:last-of-type`; the first is the workspace name), the heading, description, sidebar links and current page, the Connect buttons from the catalogue, the empty state, both themes, the Connect button's alert, and that `/activity` still renders this page.

The proof is the PASS line, `connections-light.png`, `connections-dark.png`, and `web.log` showing no errors. The button list comes from the API, so the run also proves the Vite `/v1` proxy and the catalogue.

The card states can only be reached through Storybook until #7 wires `GET /v1/connections`. Prove them with `pnpm test` (story tests): Healthy, MultipleAccounts, NeedsReconnecting, SyncFailed, Paused and Empty, each in both themes.

## Gotchas

- Drive with `open_app()`, not `new_tab`/`goto_url` alone. A background tab never receives `matchMedia` change events, so the theme won't switch. browser-use's `fill_input` also sends the tab to the background (`document.visibilityState` becomes `hidden`). `click_button` brings it back before it measures and clicks. A hidden tab measures the wrong box, so the click lands on a `div` and the form never submits. If you click some other way after filling a form, call `activate_tab(current_tab())` first.
- `click_button` on any button in `main` today opens a native alert that freezes the page until `dismiss_dialog()` runs. If a drive dies mid-way, run `dismiss_dialog()` first.
- Headless Chromium starts with the host OS colour scheme. Set it explicitly with `color_scheme()` before taking screenshots.
- The page has no loading or error state. If `/v1/connectors` fails or is slow, it shows the empty state with **no Connect buttons** and no message, and the first `until(...)` times out. If the API itself is down or slow, `GET /v1/me` fails first: the page stays blank, then redirects to `/sign-in` on any error, not only a 401 (`apps/web/src/session.tsx`), so `sign_in()` times out instead. Either way, check `doctor` and `api.log`, not the page.
