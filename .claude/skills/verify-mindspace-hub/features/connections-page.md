# Connections page

This is the web app's home page. It shows the accounts the workspace has connected, and buttons to connect more.

## Sub-features

- **AppShell sidebar** (`nav[aria-label=Main]`):
  - the "Mindspace Hub" brand
  - links: Connections `/`, Sync activity `/activity`, API tokens `/tokens`, Account `/account`
  - the current page has `aria-current="page"`
  - there is **no router yet** (#4 adds one), so every path renders this page, with Connections still current
- **Page header:**
  - an `h1` reading "Connections"
  - the description "Accounts Mindspace Hub syncs for you. Connect as many accounts of each type as you need."
  - one **Connect {name}** button per catalogue entry from `GET /v1/connectors`, in registry order
- **Empty state:** "No connections yet" (`[data-slot=empty-title]`) and "Connect an account to start syncing it."
- **With connections** (only in Storybook today; the route passes `connections={[]}` until #7):
  - one card per account: an `h2` title "Name · Label", the account, and a status badge (Healthy, Reconnect needed, Paused, Sync failed)
  - **Sync now** / **Reconnect {name}** / **Disconnect** buttons
  - a `role="status"` warning banner per connection that needs reconnecting: "… needs reconnecting" / "Sync is paused until you reconnect."
- **Theme** follows the OS: the `.dark` class on `<html>` tracks `prefers-color-scheme`, at load and on every change.
- Today every button runs `alert("<Handler>: not built yet (docs/build-plan.md)")`. The prefix is the handler's name, not the button label: Connect, Reconnect, Disconnect or Sync.

## How to get to it (user POV)

Open the web app's root URL. There is no sign-in yet (#4).

## Driving it with verify.sh

```sh
.claude/skills/verify-mindspace-hub/verify.sh browse <<'PY'
open_app("/")
until("document.querySelectorAll('main button').length", 2, 15)
assert js("document.querySelector('h1').textContent") == "Connections"
assert js("document.querySelector('header p').textContent") == "Accounts Mindspace Hub syncs for you. Connect as many accounts of each type as you need."
assert js("[...document.querySelectorAll('nav[aria-label=Main] a')].map(a => [a.textContent, a.getAttribute('href')])") == [["Connections", "/"], ["Sync activity", "/activity"], ["API tokens", "/tokens"], ["Account", "/account"]]
assert js("document.querySelector('nav[aria-label=Main] a[aria-current=page]').textContent") == "Connections"
assert js("[...document.querySelectorAll('main button')].map(b => b.textContent)") == ["Connect Google", "Connect Todoist"]
assert js("document.querySelector('[data-slot=empty-title]').textContent") == "No connections yet"
assert js("document.querySelectorAll('[data-slot=card], [role=status]').length") == 0
for scheme in ("light", "dark"):
    color_scheme(scheme); shot(f"connections-{scheme}")
click_button("Connect Google")
assert dismiss_dialog() == "Connect: not built yet (docs/build-plan.md)"
open_app("/activity")   # no router yet: still this page
until("document.querySelectorAll('main button').length", 2, 15)
assert js("document.querySelector('nav[aria-label=Main] a[aria-current=page]').textContent") == "Connections"
print("connections page: PASS")
PY
```

The proof is the PASS line, `connections-light.png`, `connections-dark.png`, and `web.log` showing no errors. The button list comes from the API, so the run also proves the Vite `/v1` proxy and the catalogue.

The card states can only be reached through Storybook until #7 wires `GET /v1/connections`. Prove them with `pnpm test` (story tests). The **Paused** state has no story, so nothing proves it yet.

## Gotchas

- Drive with `open_app()`, not `new_tab`/`goto_url` alone. A background tab never receives `matchMedia` change events, so the theme won't switch.
- `click_button` on any button today opens a native alert that freezes the page until `dismiss_dialog()` runs. If a drive dies mid-way, run `dismiss_dialog()` first.
- Headless Chromium starts with the host OS colour scheme. Set it explicitly with `color_scheme()` before taking screenshots.
- The page has no loading or error state. If `/v1/connectors` fails or is slow, it shows the empty state with **no Connect buttons** and no message, and the first `until(...)` times out. Check `doctor` and `api.log`, not the page.
