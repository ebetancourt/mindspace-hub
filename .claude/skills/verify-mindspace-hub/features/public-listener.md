# Public listener: TLS, headers, limits and the production images

What stands between the internet and the hub (#18). Caddy (`docker/web`) terminates TLS, serves the built web app and proxies `/v1`, `/health`, `/mcp` (the hub's MCP server, [hub-mcp.md](hub-mcp.md)) and `/mcp/*` (the MCP proxy, [mcp-proxy.md](mcp-proxy.md)) to the API; the API sets its own security headers and per-client limits so they hold behind any proxy. The images and `deploy/compose.yaml` are the production deployment. Docs: [deploy.md](../../../../docs/deploy.md), [threat-model.md](../../../../docs/threat-model.md). Code: `apps/server/src/app.ts` (headers, request budget), `apps/server/src/env.ts` (`TRUST_PROXY`, the production guard), `docker/web/Caddyfile`, `docker/server/Dockerfile`, `deploy/compose.yaml`.

## Sub-features

- **API headers** (every API response, any proxy): `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` unless the route set its own (the raw proxy keeps `sandbox`, [raw-proxy.md](raw-proxy.md)), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
- **Caddy headers:** `Strict-Transport-Security: max-age=31536000` and `nosniff` on everything Caddy serves or proxies, no `Server` or `Via` (Caddy's own error pages, such as the 404 for a missing `/assets/*` file, get neither). The web app (any other non-API path, deep links fall back to `index.html`) adds a CSP allowing only this origin (no inline or eval'd script; inline styles allowed for sonner's and the dialogs' `<style>` elements), `Referrer-Policy: no-referrer`, a `Permissions-Policy` and `Cross-Origin-Opener-Policy: same-origin`.
- **Limits** (fixed one-minute windows): bodies over 1 MiB get **413** (Caddy over https; Fastify's `bodyLimit` direct). Every request but `/health` counts against the client's 600 a minute (`ratelimit:req:ip:<key>` in Redis), then **429** `rate_limited` with `Retry-After: 60`. A client key is an IPv4 address (or IPv4-mapped IPv6) or an IPv6 /64 (`ipKey()` in `routes/auth.ts`); the auth and bearer limits use the same key.
- **Trusted proxy:** `TRUST_PROXY` (default off) is Fastify's `trustProxy`: comma-separated IPs, CIDRs or presets. `deploy/compose.yaml` sets `uniquelocal`, so the address Caddy writes into `X-Forwarded-For` is the client's. A peer on a public address can't set it; any private-address peer can, which is why the API's port is never published. Fastify 5 treats a numeric hop count as trusting nothing (`getTrustProxyFn` in `fastify/lib/request.js`), so `TRUST_PROXY` takes addresses.
- **Production guard:** with `NODE_ENV` set to anything but `development` or `test` (`production` is the server image's default) the API and worker refuse to start if `MINDSPACE_SSRF_ALLOW`, `MINDSPACE_TEST_SITE` or a `MINDSPACE_<ID>_{AUTHORIZE,TOKEN,BASE}_URL` is set (non-empty): a ZodError with the variable as `path` and the message `is for development only: unset it (NODE_ENV=production)`.
- **Images:** `mindspace-hub-web` (Caddy + the SPA), `mindspace-hub-server` (API, worker via `node src/worker.ts`, migrations via `drizzle-kit migrate` in `/app/packages/db`), `mindspace-hub-browser` (unchanged). The app containers run as `node`, read-only, no capabilities.

## How to get to it (user POV)

An operator deploys with `docker compose -f deploy/compose.yaml --env-file deploy/.env up -d --build --wait` and opens `https://<SITE_ADDRESS>`. People and agents then use the hub over https only.

## Driving it with verify.sh

The containerised stack, beside a running instance (it shares the instance's Chromium and evidence directory):

```sh
V=.claude/skills/verify-mindspace-hub/verify.sh
$V prod-up                      # builds the three images, runs deploy/compose.yaml + compose.prod.yaml as <instance>-prod
$V bru --prod listener          # headers, HSTS, the web app's CSP, 413, 429 over https: 4 requests, 6 tests
$V bru --prod                   # the whole collection over https (cookies are __Host-msh_*: the production env's sessionCookie/csrfCookie)
$V drive --prod e2e-journey     # the journey in Chromium over https (e2e-journey.md)
$V prod-down                    # also done by down
```

`prod-up` serves `https://localhost:8443+offset` with Caddy's own CA (`tls internal`), copied to `.verify/<instance>/prod-ca.crt`; `bru --prod` passes it as `--cacert` and as `NODE_EXTRA_CA_CERTS` for scripts. The fake upstream runs inside the API container's network namespace (shared by the worker) on `127.0.0.1:7860+offset`, published to the host, so every party uses one URL. That needs the dev-only SSRF allowlist, so the overlay sets `NODE_ENV=development`. It also sets `MINDSPACE_TEST_SITE`, the fake providers' URLs and `PUBLIC_URL`, and publishes only https on loopback: port 80's redirect, HTTP/3 and ACME (it uses `tls internal`) are not exercised. The images, Caddyfile, networks and container settings are the deployed ones. Logs: `prod-up.log` (build) and `prod.log` (the containers, from tmux window `prod-logs`). Results: `bruno-prod-*.json`, `drive-prod-*.log`.

Against a verify instance (`bru listener`), 02 (the web app's headers) is skipped: there is no Caddy, and Vite serves the app.

The production guard, from the image:

```sh
$V cli prod-guard docker run --rm -e NODE_ENV=production -e MINDSPACE_SSRF_ALLOW=127.0.0.0/8 -e DATABASE_URL=postgres://x@h/d -e REDIS_URL=redis://h -e PUBLIC_URL=https://h -e SECRETS_KEY=$(openssl rand -base64 32) -e SECRETS_KEY_VERSION=1 mindspace-hub-server:verify
```

exits 1; the log's ZodError has `"MINDSPACE_SSRF_ALLOW"` as its path and `is for development only` in its message. Unit tests: `apps/server/src/app.test.ts` (headers, 413, the budget, /64 grouping, trusted proxy, the guard).

## Gotchas

- `listener/04` spends the client's 600 requests, then deletes `ratelimit:req:*` in that stack's Redis (`redisContainer`), so the rest of the collection runs.
- Behind Caddy the API sees the Docker gateway's address for every host client, so all of Bruno and the drive share one budget; `bru` resets the counters before each run.
- On Linux, `prod-up` returns only once no IPv6 address on the host is tentative (at most 10 s more). On Linux the new containers' veths get their link-local addresses about 1.5 s after starting, Chromium takes that as a network change and fails in-flight requests with `net::ERR_NETWORK_CHANGED`, and a drive started at once lost its sign-up about one run in three (#61: the page said "could not be reached", the API logged `client closed the connection before the response`). macOS doesn't see Docker Desktop's interfaces. The same can hit a drive while anything else on the host adds containers (another lane's `up` or `prod-up`, a container restarting).
- The drive's Chromium ignores certificate errors (`Security.setIgnoreCertificateErrors`, set by `browse_helpers.py` when `WEB` is https); Bruno and the drive's API call verify Caddy's CA.
- Browser sign-in can't complete against the containerised stack: its browser service refuses loopback, where the fake cookie site lives. Bruno's `browser-sign-in` folder still runs (it stops before the browser loads the site); the live view is driven on the verify instance ([browser-sessions.md](browser-sessions.md)).
