# Connections page

This is the web app's home page (`/`). It shows the accounts the workspace has connected, and buttons to connect more.

## Sub-features

- The AppShell sidebar (`nav[aria-label=Main]`) with Connections, Sync activity, API tokens and Account. The current page has `aria-current="page"`.
- The page header: an `h1` reading "Connections", a description, and one **Connect {name}** button per catalogue entry (from `GET /v1/connectors`).
- With no connections, an empty state (`[data-slot=empty-title]` reads "No connections yet").
- With connections (only reachable in Storybook today), a card per account with a status badge and **Sync now** / **Reconnect {name}** / **Disconnect** buttons, plus a warning banner per connection that needs reconnecting.
- Theme follows the OS: the `.dark` class on `<html>` tracks `prefers-color-scheme`.
- Today every button runs `alert("<Action>: not built yet (docs/build-plan.md)")`.

## How to get to it (user POV)

Open the web app's root URL. There is no sign-in yet.

## Driving it with verify.sh

```sh
.claude/skills/verify-mindspace-hub/verify.sh browse <<'PY'
open_app("/")
until("document.querySelectorAll('main button').length", 2, 15)
assert js("document.querySelector('h1').textContent") == "Connections"
assert js("document.querySelector('nav[aria-label=Main] a[aria-current=page]').textContent") == "Connections"
assert js("[...document.querySelectorAll('main button')].map(b => b.textContent)") == ["Connect Google", "Connect Todoist"]
assert js("document.querySelector('[data-slot=empty-title]').textContent") == "No connections yet"
for scheme in ("light", "dark"):
    color_scheme(scheme); shot(f"connections-{scheme}")
click_button("Connect Google")
assert page_info()["dialog"]["message"] == "Connect: not built yet (docs/build-plan.md)"
dismiss_dialog()
print("connections page: PASS")
PY
```

The proof is the PASS line, `connections-light.png`, `connections-dark.png`, and `web.log` showing no errors. The button list comes from the API, so the run also proves the Vite `/v1` proxy and the catalogue.

The card states (healthy, multiple accounts, reconnect needed, sync failed) can only be reached through Storybook until `GET /v1/connections` exists (slice 3). Prove them with `pnpm test` (story tests).

## Gotchas

- Drive with `open_app()`, not `new_tab`/`goto_url` alone. A background tab never receives `matchMedia` change events, so the theme won't switch.
- `click_button` on any button today opens a native alert that freezes the page until `dismiss_dialog()` runs. If a drive dies mid-way, run `dismiss_dialog()` first.
- Headless Chromium starts with the host OS colour scheme. Set it explicitly with `color_scheme()` before taking screenshots.
