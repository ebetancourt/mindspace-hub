# Codegen and checks

These are the commands every PR must pass. CI (`.github/workflows/ci.yml`) runs `gen` plus the diff, `typecheck` and `test`, after installing, creating the app role, migrating and installing Playwright's Chromium. It does not run Storybook.

## Sub-features

- `pnpm gen`: `apps/server/src/openapi.ts` writes `packages/client/openapi.json`, then `openapi-typescript` writes `packages/client/src/schema.ts`. A stale committed client fails CI.
- `pnpm typecheck`: `tsc --noEmit` in every workspace. The root has TypeScript `^7`, and `packages/client` has `^5.9`, which `openapi-typescript` needs.
- `pnpm test`: the `unit` project (`*.test.ts`, including the connector-contract test and the RLS isolation test) and the `storybook` project (every story in headless Chromium with axe, where a violation fails).
- `pnpm storybook`: Storybook on :6006, with tiers Primitives → Atoms → Blocks → Templates and a theme toolbar.

## How to get to it (user POV)

Run them from the repo root. `pnpm test` needs the database up (for RLS) and Playwright's Chromium.

## Driving it with verify.sh

```sh
V=.claude/skills/verify-mindspace-hub/verify.sh
$V cli typecheck pnpm typecheck
$V cli test pnpm test --reporter=verbose
$V cli gen-check bash -c 'pnpm gen >/dev/null && git diff --exit-code --stat -- packages/client'
```

The proof is `cli.tsv` showing exit 0 for each command, plus:

- `cli-test.log` lists the `row-level security` tests as passed, not skipped. The verbose reporter prints test names; the default one doesn't.
- The RLS test really ran against the verify database: `select n_tup_ins, n_tup_del from pg_stat_user_tables where relname='workspaces'` (through `docker compose -p "${MSV_PROJECT:?}" exec -T postgres psql -U mindspace -d mindspace -tAc …`) rises by 2 and 2 per RLS run. The counters add up across the instance's life, so compare before and after.
- `gen-check` printed no diff.

Storybook, with a dark-theme screenshot of one story:

```sh
eval "$($V env)"
tmux new-window -d -t "=$MSV_NAME:" -n storybook -c "$(git rev-parse --show-toplevel)" "pnpm --filter @mindspace-hub/ui exec storybook dev --ci --exact-port -p $MSV_STORYBOOK_PORT"
for _ in $(seq 1 90); do curl -fs -o /dev/null "http://127.0.0.1:$MSV_STORYBOOK_PORT/iframe.html" && break; sleep 1; done
curl -fs -o /dev/null "http://127.0.0.1:$MSV_STORYBOOK_PORT/iframe.html" || echo "Storybook did not start: tmux capture-pane -p -t =$MSV_NAME:storybook" >&2
$V browse <<'PY'
goto_url(f"http://127.0.0.1:{os.environ['MSV_STORYBOOK_PORT']}/iframe.html?id=templates-connections-page--healthy&globals=theme:dark&viewMode=story")
wait_for_load(); activate_tab(current_tab())
until("document.documentElement.classList.contains('dark')", True, 30)
shot("storybook-connections-healthy-dark")
PY
tmux kill-window -t "=$MSV_NAME:storybook"
```

## Gotchas

- `pnpm gen` rewrites files. Run `gen-check` on a clean tree, or you'll diff your own edits.
- The axe check runs only in the light theme. Review dark-theme contrast from screenshots. In Storybook, `color_scheme()` does nothing: its theme comes from the toolbar global (`&globals=theme:dark`), not from the OS preference.
- If either `DATABASE_URL` or `MIGRATION_DATABASE_URL` is missing, the RLS suite **skips** instead of failing. A green run with skips is not a proof. A bare `pnpm test` reads them from `.env`, which is your dev database; through `verify.sh cli` it uses the verify one.
- The CI diff ignores untracked files. A brand-new generated file would slip past `gen-check`, so check `git status` too.
