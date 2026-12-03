# Build plan

Each piece of work is a GitHub issue. The issue holds the scope, acceptance criteria and verification. This page holds the order: what runs in parallel, what is stacked, and when each wave starts. [delivery.md](delivery.md) says how each issue becomes a merged PR.

Milestones: [v0](https://github.com/ebetancourt/mindspace-hub/milestone/1), [v0.1](https://github.com/ebetancourt/mindspace-hub/milestone/2), [later](https://github.com/ebetancourt/mindspace-hub/milestone/3).

Labels:
- **p0**: on the critical path to v0
- **p1**: v0, but off the critical path
- **p2**: v0.1
- **p3**: later

Every issue lists the issues it is blocked by, using GitHub's issue dependencies.

## Done

- **Skeleton:** monorepo, Docker Compose, CI, schema with RLS, connector contract, typed API and client, design system, Connections page.
- **Rename to Mindspace Hub, stock shadcn/ui, browser-session contract** ([ADR 0005](adr/0005-browser-sessions.md), [connectivity.md](connectivity.md)): #1.
- **Verification skill, delivery protocol, this plan:** `.claude/skills/verify-mindspace-hub`.
- **Wave 1, foundations:**
  - #2 Secrets (#30) → #6 Signed ctx and refresh (#32)
  - #3 ADR 0006: auth library (#29) → #4 Sign-up, sign-in and sessions (#33)
  - #5 Verification skill in CI (#31)
  - `/maintain-verification-skill` vendored into the repo (#34)
- **Wave 2, connect and tokens:**
  - #7 Connections API (#37) → #8 OAuth connect (#42) → #10 API-key connect (#43) → #15 Instance URL and SSRF guard (#44)
  - #9 API tokens and bearer middleware (#39)
  - #11 Account page (#38) → #35 Auth form errors (#41)
  - #16 Browser service, cookie-jar fetch and `ctx.browser` (#40)

## Waves and lanes

A **lane** is a chain of issues delivered as one stack of PRs, where each layer is based on the previous layer's branch. Lanes run in parallel, in separate worktrees with separate verify instances. **Every lane has its own `MSV_OFFSET`**, unique across all waves, because a lane can still be open when the next wave starts. A wave starts when the issues it depends on have **merged**, not just when they are open.

Done waves used offsets 10, 20 and 30 (Wave 1) and 40, 50, 60 and 70 (Wave 2). L9 keeps 70 for part 2.

### Wave 3: run actions and sync (start now: #8, #9 and #15 have merged)

| Lane | Offset | Stack |
| --- | --- | --- |
| L7 gateway | 80 | #12 Gateway runs actions → #13 Write actions → #20 Raw proxy (v0.1, may trail) |
| L8 sync | 90 | #14 Sync and Sync activity → #21 Records API (v0.1, may trail) |
| L9 browser (part 2) | 70 | #17 Live sign-in view → #19 First session connector (v0.1). #19 starts only after #15 merges, because #15 sits at the top of L4's stack. |

### Wave 4: v0 exit

- L13 listener, offset 130: #18 Public listener: TLS, headers, limits, threat model, images. It needs #12, #13 and #14. **v0 ships when it merges.**

### Wave 5: v0.1

| Lane | Offset | Work |
| --- | --- | --- |
| L10 mcp | 100 | #22 MCP proxy with discovery and DCR (needs #12, #15) |
| L11 hub-mcp | 110 | #23 Mindspace Hub as one MCP server (needs #12) |
| L12 api-key shapes | 120 | #24 Query, header-map and Basic API keys (needs #10) |

Any v0.1 layers still trailing from L7 (#20) and L8 (#21) land here too.

### Later (pulled when needed)

- #25 Inbound webhooks
- #26 More auth strategies: device flow, client credentials, OAuth 1.0a, signing, mTLS, bring-your-own OAuth app
- #27 Teams, roles, approval gate, outbound events, per-tenant limits

## Critical path

#3 → #4 → #7 → #8 → #12 → #13 → #18. #2 → #6 and #9 join before #12, and #14 (sync, after #8) joins before #18. Everything else runs beside it.

## Not filed

Billing and plans, data residency, and the Google CASA assessment (a process, not code) are open questions in [scope-v0.md](scope-v0.md), not issues.

These [connectivity gaps](connectivity.md#4-not-supported-yet) are out of scope until someone needs them:
- local (stdio) MCP servers
- protocols other than HTTP
- resources on the person's own devices
- importing cookies from a personal browser
- Mindspace Hub as an OAuth provider
- path parameters in actions
