# Deploying Mindspace Hub

`deploy/compose.yaml` runs the whole hub on one Docker host. It is the reference deployment: other platforms should keep the same shape (one public listener, everything else private). The threats it answers are in [threat-model.md](threat-model.md).

```
 internet ──443──► caddy (docker/web) ──edge──► server :3060 ──internal──► postgres, redis
   (80 → 443)        TLS, HSTS, the web app        │  ▲                       (no route out)
                                                   │  └── worker ──internal──┘
                                     browser network│        │
                                                   ▼        ▼
                                          browser (Playwright) ──► internet only
```

## Images

| Image | Dockerfile | Runs |
| --- | --- | --- |
| `mindspace-hub-web` | `docker/web/Dockerfile` | Caddy 2.11 with the built web app and `docker/web/Caddyfile` |
| `mindspace-hub-server` | `docker/server/Dockerfile` | The API (`node src/server.ts`), the worker (`node src/worker.ts`) and migrations (`drizzle-kit migrate` in `/app/packages/db`) |
| `mindspace-hub-browser` | `docker/browser/Dockerfile` | `playwright run-server` behind its egress rules (ADR 0005) |

CI builds all three on every PR (`verify.sh prod-up`) and runs the Bruno collection and the end-to-end journey against them over https.

## Run it

1. Point the domain's A record at the host, and open ports 80 and 443. Add an AAAA record only if Docker's IPv6 is on for the `edge` network (`enable_ipv6`): otherwise IPv6 clients reach Caddy through Docker's proxy as one address, and share one rate-limit budget. Caddy gets the certificate from Let's Encrypt (falling back to ZeroSSL) on first start and renews it; port 80 answers the HTTP challenge and redirects to https.
2. `cp deploy/.env.example deploy/.env` and fill it in: `SITE_ADDRESS`, `SECRETS_KEY`, `POSTGRES_PASSWORD`, `APP_DB_PASSWORD` and the OAuth clients. Register `https://<SITE_ADDRESS>/v1/oauth/callback` (and `/v1/auth/google/callback` for Google sign-in) with each provider.
3. `docker compose -f deploy/compose.yaml --env-file deploy/.env up -d --build --wait`. The `migrate` service applies migrations before the API and worker start.

Check that the limits see real clients: `docker compose -f deploy/compose.yaml logs server | grep remoteAddress` should show your own address after you load the site, not a Docker gateway (`172.x.0.1`). Docker Desktop and rootless Docker don't preserve client addresses, so there every client shares one budget; use them for trials only.

To update: pull, then the same command. Back up the `pgdata` volume (the data), `deploy/.env` (without `SECRETS_KEY` the credentials can't be decrypted) and `caddy_data` (the certificates and ACME account). `redisdata` holds queues, rate-limit counters and 24-hour idempotency records: losing it loses queued syncs, which the schedulers re-create on the next connect or Sync now.

`SECRETS_KEY` lives in `deploy/.env` here. On a platform with a KMS or secret manager, inject it from there instead; rotation is in [architecture.md](architecture.md#secrets).

## The listener

**TLS.** Caddy terminates TLS (HTTP/1.1, 2 and 3) with automatic certificates. `CADDY_TLS="tls internal"` switches to Caddy's own CA, for a local stack. Everything behind Caddy is plain HTTP on private Docker networks.

**Trusted proxy.** Caddy replaces the client's `X-Forwarded-For` with the address it sees, and the API takes the client address from it only when the request comes from a private address (`TRUST_PROXY=uniquelocal`). Never publish the API's port: a client that reached it directly could then claim any address. Behind another proxy or load balancer, set `TRUST_PROXY` to its addresses (comma-separated IPs or CIDRs); unset, the API trusts no proxy.

**Headers.**

| Where | Headers |
| --- | --- |
| Every response Caddy serves or proxies (not its own error pages: a 404 for a missing asset, a 413, a 502) | `Strict-Transport-Security: max-age=31536000`, `X-Content-Type-Options: nosniff`; `Server` and `Via` removed |
| The web app (Caddy) | `Content-Security-Policy` allowing only this origin (no inline or eval'd script; inline styles, which the toasts and dialogs add), `Referrer-Policy: no-referrer`, `Permissions-Policy` off for camera, microphone, geolocation, payment and USB, `Cross-Origin-Opener-Policy: same-origin` |
| The API (Fastify, behind any proxy; not Fastify's 400 for a malformed URL, which Caddy refuses first) | `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` unless the route sets its own (the raw proxy's `sandbox`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` |

HSTS has no `includeSubDomains` or `preload`: the hub may sit on a subdomain of a domain with plain-http hosts. Add them if the whole domain is https.

**Limits.**

| Limit | Value | Where |
| --- | --- | --- |
| Request body | 1 MiB, then 413 | Caddy `request_body`, and Fastify's `bodyLimit` behind any proxy |
| Requests per client | 600 a minute, then 429 with `Retry-After: 60` (`/health` exempt) | API, in Redis (`REQUESTS_PER_MINUTE`, `apps/server/src/app.ts`) |
| Auth POSTs (sign-up, sign-in, sign-out) and the Google callback | 10 a minute per client on each, plus 10 per email on sign-in | API (`routes/auth.ts`) |
| Failed bearer lookups | 10 a minute per client | API (`routes/tokens.ts`) |
| Connect starts | 20 a minute per user | API (`routes/connections.ts`) |
| Header read, body read, idle | 10 s, 30 s, 2 min | Caddy `servers.timeouts` |
| Live sign-in WebSocket message | 64 KiB | API (`@fastify/websocket`) |

A client is an IPv4 address or an IPv6 /64. Windows are fixed minutes, so a burst across a boundary can reach twice a limit. Rate-limit counters live in Redis, so several API instances share them.

## Inside

- **Networks.** `edge` holds Caddy and the API, and is the API's way out to upstream APIs. `internal` (no route out) holds Postgres, Redis, the API, the worker and `migrate`. `browser` holds the browser service, the API and the worker, and is the worker's way out. Nothing but Caddy publishes a port.
- **Containers.** The API, worker and `migrate` run as `node` with a read-only root filesystem, no capabilities and `no-new-privileges`. The browser service keeps `NET_ADMIN` only long enough to install its egress rules.
- **Database roles.** The API and worker connect as `mindspace_app` (RLS applies, password `APP_DB_PASSWORD`, set by `docker/postgres/app-password.sh` on first start); only `migrate` uses the owner role.
- **Development settings are refused.** With `NODE_ENV=production` (the image's default, and pinned in `deploy/compose.yaml`; any value but `development` or `test` counts) the API and worker refuse to start if `MINDSPACE_SSRF_ALLOW`, `MINDSPACE_TEST_SITE` or a `MINDSPACE_<ID>_{AUTHORIZE,TOKEN,BASE}_URL` override is set, so a copied development `.env` can't point the hub at loopback.

## Checking a deployment

`verify.sh prod-up` runs this file on loopback with Caddy's own CA (see `.claude/skills/verify-mindspace-hub/SKILL.md`). Against a real deployment, run the Bruno `listener` folder with a `production`-style environment whose `baseUrl` is the site, and check the certificate with `curl -vI https://<SITE_ADDRESS>/health`.
