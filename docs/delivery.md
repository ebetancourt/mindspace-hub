# Delivery protocol

This is how an issue becomes merged code. The order of issues lives in [build-plan.md](build-plan.md); the safety rules live in [AGENTS.md](../AGENTS.md).

## 1. Start the lane

- **One worktree per lane:** `git worktree add ../mindspace-hub-<lane> -b <issue>-<slug> origin/main`, then `pnpm install` in it. Use the lane's base layer, not `main`, when the lane continues an open stack.
- **Branch names:** `<issue-number>-<slug>`, e.g. `2-secrets`. Layer *n* of a stack branches from layer *n−1*'s branch.
- **Verify instance per lane:** every `verify.sh` call in that worktree sets `MSV_OFFSET` to the lane's offset from the build plan (`export MSV_OFFSET=40` in that shell). Every lane has its own offset, so lanes never share an instance. Never `down` an instance whose offset isn't yours.

## 2. Build

- **Smallest change that meets the acceptance criteria.** Follow AGENTS.md: tenancy, secrets, `connection_id`, idempotency and confirmation.
- **Generated client:** run `pnpm gen` after any route or connector change.
- **Tests and checks:** tests go beside the code. The gate is `pnpm typecheck` plus `verify.sh cli test pnpm test --reporter=verbose` against the lane's instance. A worktree has no `.env`, so a bare `pnpm test` there silently **skips** the RLS suite.

## 3. Verify, and keep the verification skill honest

Every PR runs the verification skill and ships its updates. This is not optional, and it is not a follow-up.

1. Run `verify.sh up`, then `doctor`. Drive every feature the change touches through all the surfaces it has:
   - terminal: `verify.sh cli`
   - HTTP: `verify.sh bru`, with new or changed Bruno requests
   - web: `verify.sh drive <feature>`, a full integration drive with browser-use, kept in `features/drives/<feature>.py` so CI runs it too
2. Run **`/maintain-verification-skill`** on the branch. It lives in `.claude/skills/maintain-verification-skill`, and agents run it themselves with the Skill tool. It reconciles `features/` with the source, re-drives every feature live, and fixes drift in the map, the Bruno collection or the harness. A new user-facing feature gets a new feature file and Bruno requests in this PR.
3. Run `verify.sh down`. Summarise the evidence in the PR:
   - the run directory name
   - Bruno pass counts
   - the drives run, with their screenshots
   - side effects checked
   - anything `verified-unreachable`, with its prerequisite
4. A product bug found during verification is fixed in this PR if it is in scope. Otherwise file an issue and link it. Never paper over a bug in the docs.

## 4. Open the PR

- **Base:** the previous layer's branch, or `main` for layer 1.
- **Title:** the issue's title.
- **Body:**
  - `Closes #<issue>`
  - a stack line, e.g. `Stack: #2 → **#6**`, with links
  - what changed, in plain words
  - the verification evidence summary
  - anything deferred
- Ask for no human review until step 5 is clean.

## 5. Review with Claude Fable 5.2

Every PR gets an independent review from a subagent on **Claude Fable 5.2** (`claude-fable-5-2`). In Claude Code, that is the Agent tool with `model: "fable"` and `subagent_type: "general-purpose"`, run in the foreground.

**Give the reviewer:**
- the issue number and its acceptance criteria
- the PR number, and `gh pr diff <n>` for this layer only
- AGENTS.md, plus the docs the change touches
- the verification evidence directory

**Do not give it** the implementer's reasoning or conclusions. The reviewer reads the code, not our opinion of it.

**Ask for:**
- correctness bugs, with a concrete failure scenario for each
- broken AGENTS.md rules: tenancy, secrets, multi-account, writes
- security issues at trust boundaries
- missing tests for acceptance criteria
- verification gaps: a changed surface with no drive or no Bruno request
- over-engineering

Each finding should have a file and line, a severity (`important`, `nit`), and the scenario.

**The reviewer may:** run `pnpm typecheck`, the step 2 test gate, and `verify.sh` with its own `MSV_OFFSET` (lane offset + 5). It must `down` its own instance before it finishes.

**The reviewer may not:** edit files, push, or comment on GitHub.

**Then:**
1. The implementer fixes the important findings, or replies in the PR with evidence for any it rejects.
2. Post the review and its outcomes on the PR, as one review comment written by the parent.
3. Re-review with a **fresh** Fable 5.2 agent, given the earlier findings and the fixes.
4. Stop when a round has no important findings. After 3 rounds with important findings still open, stop and escalate to the owner.

## 6. Merge

- **Merge gate:**
  - CI green
  - the Fable review clean
  - verification evidence in the PR
  - the owner's go-ahead (given per stack, or as a standing approval for a wave)
- **Bottom-up, with merge commits:** merge layer 1 into `main`. Head branches auto-delete on merge, so GitHub retargets layer 2 to `main`. Then merge layer 2, and so on.
- **When `main` moves under an open stack:** from the top branch, run `git rebase --update-refs origin/main`. Conflicts in `packages/client/*` are expected when parallel lanes change routes: take either side, then re-run `pnpm gen`. Re-run the step 2 gate, push each layer with `--force-with-lease`, and re-verify any layer whose behaviour could change.
- **When parallel lanes conflict with each other:** the parent rebases them into one linear stack (a merge train), regenerates the client per layer, re-runs the full gate on the top layer and on each lane's bottom layer, then merges bottom-up as CI passes.
- **After each merge:** tick the issue's box in the build plan (move it to Done when its wave completes). Start any wave whose dependencies have now all merged.

## 7. Close the lane

- Run `verify.sh down` with the lane's offset, then `git worktree remove ../mindspace-hub-<lane>`.
- `.verify-evidence/` stays local and is never committed. Copy anything the PR needs into the PR body, or attach it as screenshots.

## Who does what

| Role | Does |
| --- | --- |
| Owner (Elliot) | Prioritises, approves stacks for merge, runs the owner-only live checklists (real Google, Todoist and cookie-site accounts) |
| Implementer agent | One lane at a time, steps 1–4 and 6–7 |
| Reviewer agent (Fable 5.2) | Step 5, read-only, fresh each round |
