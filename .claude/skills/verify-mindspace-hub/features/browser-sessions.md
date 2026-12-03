# Browser sessions: the browser service, cookie-jar fetch and `ctx.browser`

The runtime half of [ADR 0005](../../../../docs/adr/0005-browser-sessions.md) (#16). A `session` connector's credential is an encrypted Playwright `storageState`. `ctx.fetch` replays its cookies over plain HTTP, and `ctx.browser(fn)` loads it into a fresh Chromium context on the `browser` service. The code is `apps/server/src/services/session.ts`, called from `buildCtx` in `services/ctx.ts`.

## Sub-features

- **Browser service:** `browser` in `docker-compose.yml`, built from `docker/browser/` (the Playwright 1.65.0 image running `playwright run-server`). It must match `playwright-core` in `apps/server/package.json`. It listens at `BROWSER_WS_URL` (dev `ws://127.0.0.1:3470/`; verify instance :3570 plus the offset). `env.ts` parses the variable, and both the gateway (#12) and the worker (`worker.ts`, for sync jobs, [sync.md](sync.md)) pass it to `buildCtx`, so a session connector's actions and streams could use `ctx.browser`; none declares one yet. It sits on its own compose network, and `docker/browser/entrypoint.sh` refuses its egress to private, loopback (except Docker's DNS and the root-run healthcheck), link-local (cloud metadata), CGNAT and benchmarking addresses. It then drops to `pwuser` with no capabilities, under `no-new-privileges`, with IPv6 off. It reaches the internet, and never Postgres, Redis, the API, the Docker host or the Playwright server on its own loopback. `pull_policy: build` rebuilds the image (from cache) on every `up`, so an edited entrypoint is never stale.
- **`ctx.fetch` for sessions:** sends the stored cookies, only to URLs on `domains` (anything else throws `not on the session's domains`). It never follows a redirect: a 3xx comes back to the connector. `Set-Cookie` is stripped from the response the connector sees. A transport error (reset, timeout) reaches the connector as its first line only, because Playwright's call log lists the request's `Cookie` header. Any cookies set are merged back into the credential under `SELECT … FOR UPDATE`.
- **`ctx.browser(fn)`:** one fresh context per call, from the stored state, closed afterwards. `fn` gets a `BrowserPage` with only `goto`, `url`, `click`, `fill`, `text` and `json(urlPrefix, trigger)`; `json` only matches responses on `domains`. Top-level navigations off `domains` are aborted, including a popup's (`target=_blank`, `window.open`). When `fn` returns, the updated state is saved the same way. Calls for one connection run one at a time per process, and a call that runs over 2 minutes (from opening its context) fails and closes its browser, so it can't hold that queue. `BrowserPage` errors are cut to their first line too.
- **Saving:** a three-way merge (what this call changed, applied to the row as it is now), so concurrent calls keep each other's cookies and an identical change writes once. Cookies and localStorage off `domains` (CDNs, trackers) are never kept.
- **Liveness:** `buildCtx` checks `signedIn` first. `{cookie}` looks for an unexpired cookie of that name. `{url}` opens `loginUrl` over HTTP and expects a redirect chain, on `domains`, to that URL prefix. A 2xx (the login page) means dead. A 4xx or 5xx without a redirect (maintenance, rate limit, bot wall) fails the call with `the sign-in check got <status>` and leaves the connection alone. A dead session sets the connection to `needs_reconnect` (`last_error` `signed out: sign in again`) and throws `NeedsReconnect`.
- **Fake cookie site:** `../fake-cookie-site.ts` (`node fake-cookie-site.ts [port]`), served as `127.0.0.1`, with `localhost` on the same port as the off-domain host. Its routes are listed at the top of the file.

## How to get to it (user POV)

Not reachable from HTTP or the web app yet. A connector author gets it through `ctx` in a `session()` connector. Two pieces are missing before a person can use it:
- the live sign-in that creates the credential (#17)
- a session connector's action through the gateway: the gateway runs actions (#12, [gateway-actions.md](gateway-actions.md)), but no session connection exists until #17

Developers get the browser service with `docker compose up -d --wait`, which builds `mindspace-hub-browser:1.65.0` the first time (about two minutes).

## Driving it with verify.sh

`verify.sh up` starts the browser service with the instance, and `doctor` checks that its container is healthy. `cli` exports `BROWSER_WS_URL` for this instance.

```sh
V=.claude/skills/verify-mindspace-hub/verify.sh
$V cli browser-service pnpm exec vitest run --project unit apps/server/src/services/browser-service.test.ts --reporter=verbose
$V cli session pnpm exec vitest run --project unit apps/server/src/services/session.test.ts --reporter=verbose
```

- `browser-service.test.ts` connects to this instance's browser service the way the API does. It loads `https://github.com/` (200), then expects `127.0.0.1:3000` (its own run-server), `postgres:5432`, `redis:6379`, `host.docker.internal:<pg port>`, `169.254.169.254`, `10.0.0.1` and `192.168.65.254` all to be refused. A second test runs `sessionCtx` on the service with a `github.com` session: `alive()`, a `ctx.browser` page read, a saved state holding only `github.com` cookies, and an off-domain `goto` refused. That makes 2 passed. It is skipped without `BROWSER_WS_URL`, so a bare `pnpm test` and CI's `check` job skip it. CI's `verify` job runs it.
- `session.test.ts` expects 10 passed. It runs the fake cookie site in-process and drives a Chromium launched locally with `chromium.launchServer()`, because the browser service can't reach a loopback site by design. It covers the issue's acceptance:
  - off-domain navigation is refused
  - two connections never share cookies
  - concurrent calls write the state once
  - `BrowserPage` exposes no cookie, storage or evaluate access
  - liveness by cookie and by URL, and `needs_reconnect`
  - a site answering 503 fails the call without touching the connection
  - a transport error never carries the cookie
  - a popup to another host is aborted without crashing the process (a throwing route handler is an unhandled rejection)

**Negative control** (proves the egress rules, not just the separate network, do the blocking): run the image without its entrypoint and point the test at it. On Docker Desktop it must **fail** on `host.docker.internal` with `ERR_EMPTY_RESPONSE`, which means the browser reached the host's Postgres. On Linux that name doesn't resolve, so the control fails on `169.254.169.254` instead, but only on a cloud runner that has a metadata service:

```sh
docker run -d --rm --name msv-nofw -p 127.0.0.1:3699:3000 --init --user pwuser --entrypoint playwright mindspace-hub-browser:1.65.0 run-server --port 3000 --host 0.0.0.0
$V cli browser-service-negative-control env BROWSER_WS_URL=ws://127.0.0.1:3699/ pnpm exec vitest run --project unit apps/server/src/services/browser-service.test.ts
docker stop msv-nofw
```

**verified-unreachable:**
- A Bruno action on a session connector that reads through `ctx.fetch` and `ctx.browser`. It needs #17 (sign-in creates the credential); the gateway already runs actions (#12). Add it to `bruno/gateway/` when both land.
- `form` re-sign-in is not built: a dead session always goes to `needs_reconnect`.

## Gotchas

- **Redirect hops can't be stopped in flight.** Playwright doesn't route the hops of a server redirect, so an on-domain 302 to another host does reach that host, without the session's cookies. The page is then refused on arrival: `goto`, `click`, `fill`, `text` and `json` throw `the page left the session's domains` (`text` and `json` check after they wait, so content that arrives off-domain is never returned), and the state isn't saved. An off-domain `goto` throws `not on the session's domains` before Chromium sees it. Clicking a direct off-domain link is aborted before the request leaves, and the page shows Chromium's error page, so the next `text` throws `left the session's domains`.
- The session tests run with loopback `http://127.0.0.1`. Plain http is allowed only to loopback, and `validateConnector` rejects loopback domains, so a registered connector always gets https.
- `ctx.fetch` returns the decoded body, without `content-encoding` and `content-length`.
- The browser service downloads nothing at start, but the first `up` on a machine builds the image. `compose up --wait` blocks on it.
- `BrowserPage` has no `waitForNavigation`. A test that clicks a link and then reads must wait for `url()` to change first, or `text` waits 30s on the old page. That race failed CI's slower runner once.
- `playwright run-server` has no authentication, and listens on `/` on loopback. A deployment that exposes it needs a secret `--path`, carried in `BROWSER_WS_URL` (#18).
- Some ISPs block Cloudflare's addresses (`example.com` among them). That is why the internet probe uses GitHub.
