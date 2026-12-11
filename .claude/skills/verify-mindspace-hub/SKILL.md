---
name: verify-mindspace-hub
description: Launch, drive and prove Mindspace Hub the way a user does, across its three surfaces. Terminal commands (pnpm, docker, migrations, codegen, tests) run through a transcript helper. The HTTP API is exercised by a Bruno collection run with the Bruno CLI. The web app gets full integration drives with browser-use against a private headless Chromium. Use it before opening or approving a PR, after changing a route, connector, migration or UI, or whenever you need evidence that a feature works end to end.
---

# Verify Mindspace Hub

Everything goes through `verify.sh` in this directory (run it from anywhere). It starts an **isolated instance** that never touches your `pnpm dev` stack, `.env` database or everyday Chrome:

| Piece | Verify instance | Your dev stack |
| --- | --- | --- |
| Postgres / Redis | compose project `mindspace-hub-verify` on :5560 / :6490, fresh and migrated each `up` | `mindspace-hub` on :5460 / :6390 |
| API / worker | :3160, env in `.verify/mshub-verify/env` (random `SECRETS_KEY`; Google and Todoist pointed at the fake upstream with `MINDSPACE_<ID>_{CLIENT_ID,CLIENT_SECRET,AUTHORIZE_URL,TOKEN_URL,BASE_URL}`, and the dev-only SSRF allowlist `MINDSPACE_SSRF_ALLOW=127.0.0.0/8,::1/128` so ctx.fetch and Karakeep's instance address may reach the loopback fake) | :3060 from `.env` |
| Web (Vite) | :5273, proxying `/v1` to :3160 | :5173 |
| Fake upstream | `fake-upstream.ts` on :7160, standing in for Google and Todoist ([connect-oauth.md](features/connect-oauth.md)), their sync feeds ([sync.md](features/sync.md)), Karakeep ([connect-api-key.md](features/connect-api-key.md)) and a remote MCP server with OAuth ([mcp-proxy.md](features/mcp-proxy.md)) | real providers, from `.env` |
| Browser | headless Chromium (Playwright's build) on CDP :9333, at 1280×900, profile in `.verify/mshub-verify/chrome` | your Chrome is never attached |
| Browser service (the product's, for browser sessions) | compose service `browser` on :3570 (`BROWSER_WS_URL` for `cli`), image `mindspace-hub-browser:1.65.0` | `browser` on :3470 |
| Fake cookie site and sign-in browser | `fake-cookie-site.ts` on :7460 (the "Test site" connector's site, `MINDSPACE_TEST_SITE=1`), and a host Chromium on :7660 that the **API** signs in with, since the browser service refuses loopback ([browser-sessions.md](features/browser-sessions.md)) | none |

**Parallel instances:** set `MSV_OFFSET=<n>` on *every* `verify.sh` call. It moves all twelve ports (API, web, CDP, Postgres, Redis, Storybook, the browser service, the fake upstream, the fake cookie site, the sign-in browser, and `prod-up`'s https and fake upstream) by `n` and names the instance `mshub-verify-<n>` (tmux session, compose project `mindspace-hub-verify-<n>`, browser-use daemon). Give each parallel lane its own offset (10, 20, …; see [docs/delivery.md](../../../docs/delivery.md)). Two instances with the same offset can't run at once: `up` refuses if that tmux session exists.

**Prerequisites:** Docker running (Compose 2.24+ for `prod-up`'s `!override`), `pnpm install` done, `tmux`, `uv` (for `uvx`), `git`, `curl`, `lsof`, `openssl` and `shasum`, and Playwright's Chromium (`pnpm --filter @mindspace-hub/ui exec playwright install chromium`). The Bruno CLI and browser-use are fetched on demand at pinned versions (`@usebruno/cli@4.4.0`, `browser-use==1.0.9`). Bump them in `verify.sh`. It runs on macOS and Linux; on Linux it starts Chromium with `--no-sandbox`, as Playwright does, because Ubuntu's AppArmor blocks Chromium's sandbox.

## Launch

```sh
.claude/skills/verify-mindspace-hub/verify.sh up
```

This starts the compose project (Postgres, Redis and the browser service, whose image it builds on first use) and waits until it is healthy, runs `pnpm db:migrate` into the empty database, then opens tmux session `mshub-verify` with windows `api`, `fake-upstream`, `fake-cookie-site`, `signin-browser`, `worker`, `web` and `chrome`. It returns when `GET :3160/health`, `GET :5273/`, `GET :9333/json/version`, the fake upstream's `GET :7160/health` and the fake cookie site's `GET :7460/login` all answer and the sign-in browser holds :7660. It prints the evidence directory for this run.

The API and worker run with plain `node` and do not reload. **After changing app code: `down`, then `up`.** Vite does hot-reload the web app.

## The production images: `prod-up`, then `--prod`

```sh
.claude/skills/verify-mindspace-hub/verify.sh prod-up     # after up: builds and starts deploy/compose.yaml behind Caddy
.claude/skills/verify-mindspace-hub/verify.sh bru --prod  # the collection over https://localhost:8443 (+ offset)
.claude/skills/verify-mindspace-hub/verify.sh drive --prod e2e-journey
.claude/skills/verify-mindspace-hub/verify.sh prod-down   # down does this too
```

`prod-up` runs the production images (`deploy/compose.yaml`, layered with `compose.prod.yaml` here) as compose project `mindspace-hub-verify[-<n>]-prod`, beside the running instance. Caddy serves https on 127.0.0.1:8443 (plus the offset) with its own CA, copied to `.verify/<instance>/prod-ca.crt`. The fake upstream runs in the API container's network namespace on :7860 (plus the offset), so the API, the worker, Bruno and Chromium share one URL for it. `bru`, `browse`, `drive` and `env` take `--prod` (right after the verb; other verbs refuse it) to target it: `MSV_API` and `MSV_WEB` become the https origin, `MSV_PROJECT` the `-prod` project, `MSV_UPSTREAM` its fake upstream, and `MSV_CACERT` the CA. Bruno uses the `production` environment (cookies `__Host-msh_*`) with `--cacert`. `prod-up` refuses to run twice (its database passwords are set once): `prod-down` first. Details and gotchas: [public-listener.md](features/public-listener.md).

## Doctor

```sh
.claude/skills/verify-mindspace-hub/verify.sh doctor     # exit 0 = worth driving
```

The doctor is read-only. It checks that the tmux session exists, the Postgres, Redis and browser containers are healthy, the API, web, CDP, fake upstream, fake cookie site and sign-in browser ports (:3160, :5273, :9333, :7160, :7460 and :7660 plus the offset) are held by processes inside this instance's tmux panes (not someone else's), `/health` is `{"ok":true}` (and the fake upstream's), the web app serves `<title>Mindspace Hub</title>`, Vite proxies `/v1` to this API, and the worker's window is alive and it logged `worker listening`. It also warns when app code has changed since launch.

Run it before the first drive, after any failed drive, and whenever something looks off. If it fails and you can't see why, `down` and `up` rather than driving a suspect instance.

## Drive

There are three harnesses, one per surface. Each writes into the run's evidence directory (`verify.sh run-dir` prints it).

**Address the instance through variables, never literal ports.** Unset, `docker compose -p "$MSV_PROJECT"` falls back to the **dev** project, so write `${MSV_PROJECT:?}`. Run `eval "$(verify.sh env)"` (with the same `MSV_OFFSET`) to export:
- `MSV_API`, `MSV_WEB`, `MSV_CDP` and `MSV_UPSTREAM` (the fake upstream)
- `MSV_PG_PORT`, `MSV_REDIS_PORT` and `MSV_STORYBOOK_PORT`
- `MSV_BROWSER_WS` (the browser service; `cli` also exports it as `BROWSER_WS_URL`)
- `MSV_COOKIE_SITE` (the fake cookie site) and `MSV_SIGNIN_BROWSER_WS` (the API's sign-in browser)
- `MSV_NAME` (the tmux session) and `MSV_PROJECT` (the compose project)
- `MSV_RUN` (the evidence directory)

`cli` exports the same variables inside the command, and browse scripts get `WEB`, `API` and `EVIDENCE` as constants, plus every `MSV_*` variable in `os.environ` (e.g. `os.environ["MSV_UPSTREAM"]`). The literal ports in this skill are the offset-0 defaults.

### Terminal: `verify.sh cli <name> <command…>`

```sh
V=.claude/skills/verify-mindspace-hub/verify.sh
$V cli test pnpm test
$V cli gen-check bash -c 'pnpm gen >/dev/null && git diff --exit-code --stat -- packages/client'
```

This runs the command at the repo root with this instance's env exported. Existing env vars beat `.env` everywhere (`vitest.config.ts`, `drizzle.config.ts`), so tests and migrations hit the **verify** database. It tees the transcript to `cli-<name>.log`, appends `name<TAB>exit<TAB>command` to `cli.tsv`, and exits with the command's own code.

For long-running or interactive commands, use a window in the instance's tmux session instead: `tmux new-window -d -t "=$MSV_NAME:" -n <name> "<cmd> 2>&1 | tee $MSV_RUN/<name>.log"`, then `tmux capture-pane -p -t "=$MSV_NAME:<name>"`. Always use the `=` prefix: a bare name prefix-matches another lane's session.

### HTTP API: `verify.sh bru [path]`

The Bruno collection lives in `bruno/` here. Open that folder in the Bruno app to run the same requests by hand.

```sh
$V bru                      # whole collection
$V bru connectors           # one folder
$V bru gateway/unknown-route.bru
```

The harness passes this instance's `baseUrl`, `pgContainer`, `redisContainer`, `upstream` (the fake upstream's URL) and `cookieSite` over the `verify` environment, runs Bruno's **developer sandbox** (so a script may `require('child_process')`, whitelisted in `bruno.json`, to seed rows with `docker exec … psql` as the owner role) and **disables Bruno's cookie jar**: every request sends its cookies in a `Cookie` header, as a browser would. Results go to `bruno-<path>.json`, `bruno-<path>.xml` (JUnit) and `bruno-<path>.log` (`bruno-all.*` for the whole collection), so separate runs don't overwrite each other. A failing `tests {}` block exits 1, and a mistyped path exits non-zero (5).

Cookie names come from the environment (`sessionCookie`, `csrfCookie`): `msh_*` on a verify instance, `__Host-msh_*` over https. To check a real deployment, copy `bruno/environments/production.bru` with its `baseUrl` and run `cd bruno && pnpm dlx @usebruno/cli@4.4.0 run listener -r --env <name>` (`--cacert` for a private CA). Most other folders seed rows with `docker exec` into `pgContainer` or use the fake upstream, so they run only against a verify instance or `prod-up`.

Write a new request for every new route: `meta`, the request block, and a `tests {}` block that asserts status and body shape with `res.getStatus()` and `res.getBody()`.

### Web app: `verify.sh browse` with Python on stdin

```sh
$V browse <<'PY'
sign_in()                      # every page but /sign-in and /sign-up needs a session
until("document.querySelector('h1')?.textContent", "Connections", 15)
click_button("Connect Google")
print(page_info())
shot("after-connect")
PY
```

browser-use runs the script against this instance's Chromium (`BU_CDP_URL`, daemon named after the instance). Its helpers are pre-imported (`js`, `cdp`, `goto_url`, `new_tab`, `click_at_xy`, `type_text`, `fill_input`, `press_key`, `wait_for_element`, `page_info`, `capture_screenshot`, …).

`browse_helpers.py` is prepended and adds:

- `open_app(path)`: navigates to the route and brings the tab to the foreground. Background tabs get no rendering frames, so `matchMedia` change events never fire.
- `until(js_expr, want, timeout)`
- `click_button(accessible_name, role="button")`: brings the tab to the foreground and waits for two rendering frames (a click before the first is dropped), then clicks through the accessibility tree, skipping nodes a modal made inert, and scrolls the element into view first (as a user would in a tall dialog). Pass `role="link"` or `role="checkbox"` for those. It survives a native `alert()`.
- `color_scheme('light'|'dark')`
- `shot(name)`: saves `<name>.png` to the evidence directory.
- `open_storybook(story_id, theme)`: opens one story in this instance's Storybook (:6106 plus the offset), first starting it in a `storybook` tmux window (log `storybook.log`) if it isn't up. Its theme comes from the toolbar global, not `color_scheme()`.
- `dismiss_dialog()`
- `psql(sql)`: runs SQL in this instance's Postgres as the owner role (it bypasses RLS) and returns the rows as lines, columns separated by `|`. Use it to seed fixtures and check side effects, never in place of a user action.
- `sign_in(email=None, password=PASSWORD)`: signs up a fresh account through the form and waits for Connections. If the first click sends nothing, it submits once more; a refused or failed sign-up (an error banner) fails at once. Every route except `/sign-in` and `/sign-up` needs a session, so drives start with it. It returns the email.
- the constants `WEB`, `API`, `EVIDENCE` and `PASSWORD` (what `sign_in()` signs up with).

The daemon keeps the tab between calls. A script that raises exits non-zero.

Prefer stable handles: accessible names (`click_button`), `aria-current`, headings, and shadcn's `data-slot` attributes (`[data-slot=card]`, `[data-slot=empty-title]`, `[data-slot=badge]`). Never use coordinates you typed by hand.

### Feature drives: `verify.sh drive <feature>` and `drive --all`

Each feature's browse recipe is a file, `features/drives/<feature>.py`, which its feature file links to. `drive <feature>` runs one through `browse`, and `drive --all` runs every one, carries on past a failure and exits 1 if any failed. Each transcript goes to `drive-<feature>.log`. A drive asserts as it goes and ends by printing a `…: PASS` line.

## Evidence

Each `up` creates `.verify-evidence/<YYYYmmdd-HHMMSS>-<instance>/`. It is gitignored and **never deleted by `down`**. It holds:

- `api.log`, `worker.log`, `web.log`, `chrome.log`, `fake-upstream.log`, `fake-cookie-site.log`, `signin-browser.log` and `migrate.log`
- `cli-*.log` and `cli.tsv`
- `bruno-<path>.json`, `.xml` (JUnit) and `.log` (`bruno-prod-<path>.*` with `--prod`)
- `prod-up.log` and `prod.log` (the containerised stack's build and container logs), `drive-prod-<feature>.log`
- `drive-<feature>.log`, and `storybook.log` if a drive started Storybook
- screenshots from `shot()`

A proof must meet these standards:

- **Exercise the real user path.** HTTP through the real routes, UI through clicks on accessible elements. Never use test-only endpoints or poke component state.
- **Capture the action and the resulting state.** For example, a screenshot before and after, or the request plus the response body. A final screen alone is not proof.
- **Check side effects alongside what is visible.** Rows in the verify database (`docker compose -p "${MSV_PROJECT:?}" exec -T postgres psql -U mindspace -d mindspace -c '…'`), jobs in Redis, files written.
- **Use mocks only at a production boundary.** The upstream provider is that boundary: `fake-upstream.ts` stands in for Google, Todoist, Karakeep and an MCP server. Anything that needs a real provider account is `verified-unreachable` with that prerequisite, not faked further.

## Cleanup

```sh
.claude/skills/verify-mindspace-hub/verify.sh down
```

This kills only this instance's tmux session (API, worker, Vite, Chromium, the fake upstream, the fake cookie site and the sign-in browser are all inside it) and stops only its browser-use daemon. It runs `docker compose -p mindspace-hub-verify[-<n>] down -v` and removes its `.verify/<instance>/` state, then prints the evidence path it kept. Run it after the last drive, and after every failed iteration before retrying `up`. It never kills by process name, and it never touches the `mindspace-hub` dev project.

## CI

The `verify` job in `.github/workflows/ci.yml` runs this skill on every PR and every push to `main`: `up`, `doctor`, the browser service's egress test (`cli browser-service`, see [browser-sessions.md](features/browser-sessions.md)), `drive --all`, `bru` (the whole collection), then `prod-up` (which builds the three production images), `drive --prod e2e-journey` and `bru --prod`, then `down`. The drives go first because `bruno/auth` spends the sign-in rate limit for 60 seconds. The collection signs up 12 times, more than the per-IP limit of 10 a minute (a fixed window): `mcp-proxy/02` waits out the window first when it can't also fit the sign-ups of `me`, `proxy` and `sync` after it, and the last folder, `tokens/02`, waits out a 429 (`Retry-After`) and signs up again. It uploads `.verify-evidence/` as the artifact `verify-evidence` even when a step fails. Bruno and the drives still run after a failed `doctor`, so one run shows every failure. It installs tmux, lsof, uv and Playwright's Chromium itself. A new drive or Bruno request is in CI as soon as it is in this directory.

## Feature map

`features/README.md` indexes one file per user-facing feature: what it is, how a user reaches it, how to drive it here, and its gotchas. A proof that drives one entry point is incomplete when the map lists others.

**Keeping it honest is part of the PR protocol** ([docs/delivery.md](../../../docs/delivery.md)). Every PR that changes a user-facing surface runs `/maintain-verification-skill` and ships the map, collection or harness fixes in the same PR.
