# Codegen and checks

These are the commands every PR must pass. CI (`.github/workflows/ci.yml`) has two jobs. `check` starts Postgres and Redis services, installs, creates the app role and migrates, then runs `typecheck`, `gen` plus the diff, Playwright's Chromium install and `test`. `verify` runs this skill: `up`, `doctor`, the browser service's egress test (`cli browser-service`), `drive --all` (which includes the Storybook drive below), the whole Bruno collection, then `prod-up` (building the production images), `drive --prod e2e-journey` and `bru --prod` ([public-listener.md](public-listener.md)), then `down`, and uploads `.verify-evidence/` as the `verify-evidence` artifact.

## Sub-features

- `pnpm gen`: `apps/server/src/openapi.ts` writes `packages/client/openapi.json`, then `openapi-typescript` writes `packages/client/src/schema.ts`. A stale committed client fails CI.
- `pnpm typecheck`: `tsc --noEmit` in every workspace. The root has TypeScript `^7`, and `packages/client` has `^5.9`, which `openapi-typescript` needs.
- `pnpm test`: the `unit` project (`*.test.ts`: the listener (headers, limits, trusted proxy, the production env guard: `apps/server/src/app.test.ts`), the connector contract, RLS isolation, secrets, signed ctx and token refresh, auth, API tokens, the connections API, OAuth and API-key connect, the live sign-in, the gateway running actions, the hub MCP server, the SSRF guard, browser-session ctx, the browser service's egress, background sync and its routes, the records API, and the sync streams against the fake upstream), the `storybook` project (every story in headless Chromium with axe, where a violation fails), and `storybook-dark` (the same in the dark theme).
- `pnpm storybook`: Storybook on :6006, with tiers Primitives → Atoms → Blocks → Templates and a theme toolbar.

## How to get to it (user POV)

Run them from the repo root. `pnpm test` needs Postgres (for RLS, the ctx refresh and the session tests), Redis (for the auth, API tokens, connections API, connect, live sign-in, gateway, sync and records API tests) and Playwright's Chromium (for the stories, and launched locally by the session and live sign-in tests). The browser-service test needs the verify instance's `browser` service (`BROWSER_WS_URL`).

## Driving it with verify.sh

```sh
V=.claude/skills/verify-mindspace-hub/verify.sh
$V cli typecheck pnpm typecheck
$V cli test pnpm test --reporter=verbose
$V cli gen-check bash -c 'pnpm gen >/dev/null && git diff --exit-code --stat -- packages/client'
```

The proof is `cli.tsv` showing exit 0 for each command, plus:

- `cli-test.log` lists as passed, not skipped, the `row-level security`, `buildCtx and refresh (database)`, `auth`, `API tokens`, `connections API`, `connect` (with its nested `API key (Karakeep)`), `gateway`, `mcp`, `MCP proxy`, `SSRF guard`, `live sign-in`, `sync`, `records API`, `session ctx against a fake cookie site (database, Chromium)` and `the browser service reaches the internet, and nothing private` tests, plus the connector files `packages/connectors/src/registry.test.ts` (`<id> satisfies the connector contract`), `google/index.test.ts` and `todoist/index.test.ts` (each action's upstream request). The verbose reporter prints test names; the default one doesn't. After #20, #14, #21, #17, #18, #61, #24, #23, #22, #66 and #67 the run is 79 files and 467 tests through `verify.sh cli` (two fewer bare: `cli` sets `MINDSPACE_TEST_SITE=1`, which puts Test site and Test API key in the registry too, so each gets a second contract case). Every story runs twice, once per theme (CI's `check` job skips 2, because it has no browser service).
- The RLS test really ran against the verify database: `select n_tup_ins, n_tup_del from pg_stat_user_tables where relname='workspaces'` (through `docker compose -p "${MSV_PROJECT:?}" exec -T postgres psql -U mindspace -d mindspace -tAc …`) rises by exactly 2 and 2 around an RLS-only run (`$V cli rls pnpm exec vitest run --project unit packages/db/src/rls.test.ts`). A full `pnpm test` moves it more, because the ctx, session, auth, API tokens, connections API, connect, live sign-in, gateway, sync and records API tests create workspaces too. The counters add up across the instance's life, so compare before and after.
- `gen-check` printed no diff.

Storybook, with a dark-theme screenshot of one story:

```sh
$V drive codegen-and-checks
```

The drive is [drives/codegen-and-checks.py](drives/codegen-and-checks.py). `open_storybook()` starts Storybook on :6106 plus the offset in a `storybook` tmux window if it isn't running (log `storybook.log`); it stays up until `down`. The proof is `storybook: PASS` and `storybook-connections-healthy-dark.png`.

## Gotchas

- `pnpm gen` rewrites files. Run `gen-check` on a clean tree, or you'll diff your own edits.
- The spec never includes the dev-only test connectors: `apps/server/src/openapi.ts` unsets `MINDSPACE_TEST_SITE` before loading the registry, so `gen-check` through `verify.sh cli` (which sets it) matches CI's bare `pnpm gen`.
- The axe check runs in both themes (`packages/ui/vitest.dark.config.ts` sets the toolbar global's initial value). In Storybook, `color_scheme()` does nothing: its theme comes from the toolbar global (`&globals=theme:dark`), not from the OS preference.
- Suites **skip** instead of failing when their env is missing: RLS and the ctx `(database)` block need `DATABASE_URL` and `MIGRATION_DATABASE_URL`, `auth` needs `DATABASE_URL` and `REDIS_URL`, `the listener` needs `REDIS_URL`, `API tokens`, `connections API`, `connect`, `live sign-in`, `gateway`, `mcp`, `MCP proxy`, `sync` and `records API` need all three, the session `(database, Chromium)` block needs the two database URLs, and the browser-service test needs `BROWSER_WS_URL`. A green run with skips is not a proof. A bare `pnpm test` reads them from `.env`, which is your dev database; through `verify.sh cli` it uses the verify one.
- The CI diff ignores untracked files. A brand-new generated file would slip past `gen-check`, so check `git status` too.
