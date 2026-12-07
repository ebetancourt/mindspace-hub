# Local stack

A developer gets Postgres, Redis and the browser service from Docker, migrates the schema, and runs the API, worker and web app with reload.

## Sub-features

- `docker compose up -d --wait`: Postgres 18, Redis 8 and the browser service (see [browser-sessions.md](browser-sessions.md)), project name `mindspace-hub` (pinned in `docker-compose.yml`), ports from `POSTGRES_PORT`, `REDIS_PORT` and `BROWSER_PORT`, bound to loopback.
- `pnpm db:migrate`: drizzle-kit applies `packages/db/migrations` as the owner role (`MIGRATION_DATABASE_URL`). `docker/postgres/init.sql` creates the app role `mindspace_app` on first start.
- `pnpm dev`: API and worker run under `node --env-file-if-exists=../../.env --watch`. The API listens on :`PORT` (3060); the worker uses BullMQ queue `sync`. Vite runs on :5173, proxying `/v1` (with WebSockets, for the live sign-in) and `/health` to the API.
- Both API and worker check their env with zod at startup and throw a `ZodError` whose `path` names the variable, while Vite keeps running. The messages:
  - `SECRETS_KEY` empty (as copied from `.env.example`) or not 32 bytes: `32 bytes, base64`. Unset: `Invalid input: expected string, received undefined`. Not base64: `Invalid base64-encoded string`.
  - `SECRETS_KEY_VERSION=0`: `Too small: expected number to be >=1`.
  - `SECRETS_KEYS_PREVIOUS` (optional, `version:base64,…`): `entry N is bad: want version:base64 with a unique version and a 32-byte key`, which never echoes the entry, or `must not repeat SECRETS_KEY_VERSION`.
  - `BROWSER_WS_URL` (optional; `.env.example` sets the compose browser service) that isn't a URL: `Invalid URL`. Empty counts as unset. Unset, connecting a session connector answers 404 `not_configured`.
  - `PUBLIC_URL` unset: `Invalid input: expected string, received undefined`. An `https` `PUBLIC_URL` also makes the auth cookies `Secure` with the `__Host-` prefix, so it breaks sign-in on plain-http localhost.
- The secrets service (#2) encrypts credentials when a connect finishes (and an MCP server's registered client secret, in `oauth_clients`) ([connect-oauth.md](connect-oauth.md), [connect-api-key.md](connect-api-key.md)); `SECRETS_KEY` is also checked at boot. The connector OAuth clients (`MINDSPACE_GOOGLE_CLIENT_*`, `MINDSPACE_TODOIST_CLIENT_*`) are not checked at boot: without one, starting that connector's connect answers 404 `not_configured`. `MINDSPACE_<ID>_{AUTHORIZE,TOKEN,BASE}_URL` (development only, read by `packages/connectors/src/registry.ts`; `AUTHORIZE` and `TOKEN` only for OAuth connectors, and `_BASE_URL` not for a connector with an `instance`: Karakeep is pointed at the fake by the address entered when connecting) point a connector at another provider; the verify instance uses them for `fake-upstream.ts`. `MINDSPACE_SSRF_ALLOW` (CIDRs, development only) lets the SSRF guard reach those ranges; unset, every private and loopback address is refused ([connect-api-key.md](connect-api-key.md)). `MINDSPACE_TEST_SITE=1` (development only) registers the "Test site" connector ([browser-sessions.md](browser-sessions.md)) and the "Test API key" connector ([connect-api-key.md](connect-api-key.md)).
- **Development-only settings are refused in production:** with `NODE_ENV` set to anything but `development` or `test` (`production` is the server image's default) a non-empty `MINDSPACE_SSRF_ALLOW`, `MINDSPACE_TEST_SITE` or `MINDSPACE_<ID>_{AUTHORIZE,TOKEN,BASE}_URL` fails boot with a ZodError naming it (`path`) and `is for development only: unset it (NODE_ENV=production)`. `TRUST_PROXY` (empty or `false` = no proxy) lists the proxies whose `X-Forwarded-For` the API believes ([public-listener.md](public-listener.md)).
- The API uses Postgres (as `mindspace_app`) and Redis (rate limits, OAuth connect and browser sign-in state, and the gateway's stored idempotent responses). `/health` does not check either, so a down Redis shows up as slow 500s on every route but `/health` (the per-client request budget is in Redis; after ioredis retries), not as a failed health check. Empty `MINDSPACE_GOOGLE_SIGNIN_CLIENT_*` values count as unset, which hides Google sign-in.
- `GET /health` → `{"ok":true}`.

## How to get to it (user POV)

You need Node 24+, pnpm 12 and Docker. Follow the README quick start: `cp .env.example .env`, set `SECRETS_KEY`, `docker compose up -d --wait`, `pnpm install`, `pnpm db:migrate`, `pnpm dev`, then open http://localhost:5173.

## Driving it with verify.sh

`verify.sh up` is this flow on isolated ports. Its logs are the proof:

```sh
V=.claude/skills/verify-mindspace-hub/verify.sh; eval "$($V env)"
grep -F 'migrations applied successfully' "$MSV_RUN/migrate.log"     # drizzle-kit spinner output, with ANSI codes
grep -F 'worker listening on queue "sync"' "$MSV_RUN/worker.log"
grep -F "Server listening at $MSV_API" "$MSV_RUN/api.log"             # inside pino's JSON "msg"
grep -F "fake upstream listening on $MSV_UPSTREAM" "$MSV_RUN/fake-upstream.log" # the fake Google, Todoist and Karakeep
grep -F 'fake cookie site on' "$MSV_RUN/fake-cookie-site.log"
grep -F 'sign-in browser on' "$MSV_RUN/signin-browser.log"
$V cli health curl -fsS "$MSV_WEB/health"                            # {"ok":true}, through the Vite proxy
```

`verify.sh doctor` exiting 0 proves the stack answers.

Boot errors: run each entrypoint with one bad variable over the instance's valid env. It must exit with a `ZodError` naming that variable. `perl -e 'alarm 30; exec @ARGV'` stands in for `timeout`, which macOS lacks, so a process that wrongly boots can't hang the run.

```sh
$V cli secrets-boot bash -c 'cd apps/server
  check() { var=$1 want=$2; shift 2; for e in src/server.ts src/worker.ts; do
    out=$(env "$@" perl -e "alarm 30; exec @ARGV" node "$e" 2>&1) && { echo "FAIL $e booted: $*"; exit 1; }
    grep -qF "\"$var\"" <<<"$out" && grep -qF "$want" <<<"$out" || { echo "FAIL $e [$*]"; echo "$out"; exit 1; }
    echo "ok $e $var: $want"; done; }
  check SECRETS_KEY "32 bytes, base64" SECRETS_KEY=
  check SECRETS_KEY "Invalid base64-encoded string" SECRETS_KEY=not-base64!
  check SECRETS_KEY_VERSION "Too small" SECRETS_KEY_VERSION=0
  check SECRETS_KEYS_PREVIOUS "entry 1 is bad" SECRETS_KEYS_PREVIOUS=hunter2
  check PUBLIC_URL "expected string, received undefined" -u PUBLIC_URL
  ! env SECRETS_KEYS_PREVIOUS=hunter2 node src/server.ts 2>&1 | grep -q hunter2'
```

The proof is exit 0 in `cli.tsv`. `apps/server/src/services/secrets.test.ts` proves encryption, rotation and tamper detection; at runtime, every connect encrypts its credential ([connect-oauth.md](connect-oauth.md), [connect-api-key.md](connect-api-key.md)).

Side effect to check: the app role cannot bypass RLS.

```sh
$V cli rls-role docker compose -p "${MSV_PROJECT:?run eval "$($V env)" first}" exec -T postgres \
  psql -U mindspace -d mindspace -tAc "select rolbypassrls, rolsuper from pg_roles where rolname='mindspace_app'"   # f|f
```

## Gotchas

- Existing env vars beat `.env`, both for `--env-file-if-exists` and for `process.loadEnvFile` in `drizzle.config.ts` and `vitest.config.ts`. That is how `verify.sh cli` sends migrations and tests to the verify database (the harness's own API and worker read `.verify/<instance>/env`, except that the API's `BROWSER_WS_URL` is set on its command line to the host sign-in browser). It is also why a stray exported `DATABASE_URL` in your shell would win.
- A database created before the Friday → Mindspace rename still has the `friday` roles, and `init.sql` never runs again on a volume that has data. The volume name doesn't tell you which you have: before `name:` was pinned, the volume took its name from the checkout folder. Check with `docker compose exec postgres psql -U mindspace -d mindspace -c '\du'`. If role `mindspace` doesn't exist or `mindspace_app` is missing, run `docker compose down -v` and start again.
- `pnpm dev` is a parallel run: one crashing process doesn't stop the others. Read each one's output.
