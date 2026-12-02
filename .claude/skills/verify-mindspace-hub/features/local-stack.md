# Local stack

A developer gets Postgres and Redis from Docker, migrates the schema, and runs the API, worker and web app with reload.

## Sub-features

- `docker compose up -d --wait`: Postgres 18 and Redis 8, project name `mindspace-hub` (pinned in `docker-compose.yml`), ports from `POSTGRES_PORT` and `REDIS_PORT`.
- `pnpm db:migrate`: drizzle-kit applies `packages/db/migrations` as the owner role (`MIGRATION_DATABASE_URL`). `docker/postgres/init.sql` creates the app role `mindspace_app` on first start.
- `pnpm dev`: API and worker run under `node --env-file-if-exists=../../.env --watch`. The API listens on :`PORT` (3060); the worker uses BullMQ queue `sync`. Vite runs on :5173, proxying `/v1` and `/health` to the API.
- Both API and worker check their env with zod at startup. A missing or short `SECRETS_KEY` (32 bytes, base64), a malformed `SECRETS_KEYS_PREVIOUS` (optional, `version:base64,…`, no repeat of `SECRETS_KEY_VERSION`) or a missing `PUBLIC_URL` makes both throw a ZodError naming the variable, while Vite keeps running.
- The API uses Postgres (as `mindspace_app`) and Redis (the auth rate limits). `/health` does not check either, so a down Redis shows up as slow 500s on the auth routes (after ioredis retries), not as a failed health check. Empty `MINDSPACE_GOOGLE_SIGNIN_CLIENT_*` values count as unset, which hides Google sign-in.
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
$V cli health curl -fsS "$MSV_WEB/health"                            # {"ok":true}, through the Vite proxy
```

`verify.sh doctor` exiting 0 proves the stack answers.

Side effect to check: the app role cannot bypass RLS.

```sh
$V cli rls-role docker compose -p "${MSV_PROJECT:?run eval "$($V env)" first}" exec -T postgres \
  psql -U mindspace -d mindspace -tAc "select rolbypassrls, rolsuper from pg_roles where rolname='mindspace_app'"   # f|f
```

## Gotchas

- Existing env vars beat `.env`, both for `--env-file-if-exists` and for `process.loadEnvFile` in `drizzle.config.ts` and `vitest.config.ts`. That is how `verify.sh cli` sends migrations and tests to the verify database (the harness's own API and worker read only `.verify/<instance>/env`). It is also why a stray exported `DATABASE_URL` in your shell would win.
- A database created before the Friday → Mindspace rename still has the `friday` roles, and `init.sql` never runs again on a volume that has data. The volume name doesn't tell you which you have: before `name:` was pinned, the volume took its name from the checkout folder. Check with `docker compose exec postgres psql -U mindspace -d mindspace -c '\du'`. If role `mindspace` doesn't exist or `mindspace_app` is missing, run `docker compose down -v` and start again.
- `pnpm dev` is a parallel run: one crashing process doesn't stop the others. Read each one's output.
