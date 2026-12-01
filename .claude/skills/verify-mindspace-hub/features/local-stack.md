# Local stack

A developer gets Postgres and Redis from Docker, migrates the schema, and runs the API, worker and web app with reload.

## Sub-features

- `docker compose up -d --wait`: Postgres 18 and Redis 8, project name `mindspace-hub` (pinned in `docker-compose.yml`), ports from `POSTGRES_PORT` and `REDIS_PORT`.
- `pnpm db:migrate`: drizzle-kit applies `packages/db/migrations` as the owner role (`MIGRATION_DATABASE_URL`). `docker/postgres/init.sql` creates the app role `mindspace_app` on first start.
- `pnpm dev`: API (`node --watch src/server.ts`, :`PORT`), worker (BullMQ queue `sync`) and Vite (:5173, proxying `/v1` and `/health`).
- `GET /health` → `{"ok":true}`.

## How to get to it (user POV)

Follow the README quick start: `cp .env.example .env`, set `SECRETS_KEY`, `docker compose up -d --wait`, `pnpm install`, `pnpm db:migrate`, `pnpm dev`, then open http://localhost:5173.

## Driving it with verify.sh

`verify.sh up` is this flow, run against isolated ports, and its logs are the proof: `migrate.log` ends with `migrations applied successfully`, `worker.log` has `worker listening on queue "sync"`, and `api.log` has Fastify's `Server listening at http://127.0.0.1:3160`. `verify.sh doctor` exiting 0 proves the stack answers.

Side effect to check: the app role cannot bypass RLS. Run `psql -U mindspace -d mindspace -c "select rolbypassrls, rolsuper from pg_roles where rolname='mindspace_app'"` in the verify Postgres and expect `f | f`.

## Gotchas

- Existing env vars beat `.env` (Node's `--env-file` and `process.loadEnvFile`). That is how the harness redirects everything to the verify database. It is also why a stray exported `DATABASE_URL` in your shell would win.
- A database created before the Friday → Mindspace rename still has the `friday` roles. Its volume is `friday-hub_pgdata`; use a fresh `mindspace-hub` volume instead.
- `pnpm dev` is a parallel run: one crashing process doesn't stop the others. Read each one's output.
