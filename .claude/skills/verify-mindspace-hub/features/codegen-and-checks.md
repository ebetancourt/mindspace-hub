# Codegen and checks

These are the commands every PR must pass. CI runs the same ones (`.github/workflows/ci.yml`).

## Sub-features

- `pnpm gen`: `apps/server/src/openapi.ts` writes `packages/client/openapi.json`, then `openapi-typescript` writes `packages/client/src/schema.ts`. A stale committed client fails CI.
- `pnpm typecheck`: `tsc --noEmit` in every workspace (TypeScript 7; `packages/client` pins 5).
- `pnpm test`: the `unit` project (`*.test.ts`, including the connector-contract test and the RLS isolation test) and the `storybook` project (every story in headless Chromium with axe, where a violation fails).
- `pnpm storybook`: Storybook on :6006, with tiers Primitives → Atoms → Blocks → Templates and a theme toolbar.

## How to get to it (user POV)

Run them from the repo root. `pnpm test` needs the database up (for RLS) and Playwright's Chromium.

## Driving it with verify.sh

```sh
V=.claude/skills/verify-mindspace-hub/verify.sh
$V cli typecheck pnpm typecheck
$V cli test pnpm test
$V cli gen-check bash -c 'pnpm gen >/dev/null && git diff --exit-code --stat -- packages/client'
```

The proof is `cli.tsv` showing exit 0 for each command, plus:

- `cli-test.log` has `Test Files  N passed` and no `skipped` for `row-level security`.
- The RLS test really ran against the verify database: `select n_tup_ins, n_tup_del from pg_stat_user_tables where relname='workspaces'` shows non-zero counts that match.
- `gen-check` printed no diff.

For Storybook, run `tmux new-window -t mshub-verify -n storybook 'pnpm storybook --ci --port 6106'`, then `verify.sh browse` → `goto_url("http://127.0.0.1:6106")` and check the sidebar. Kill that window afterwards.

## Gotchas

- `pnpm gen` rewrites files. Run `gen-check` on a clean tree, or you'll diff your own edits.
- The axe check runs only in the light theme. Dark-theme contrast needs a manual or `color_scheme('dark')` screenshot review.
- With no `DATABASE_URL` and `MIGRATION_DATABASE_URL`, the RLS suite **skips** instead of failing. A green run with skips is not a proof.
