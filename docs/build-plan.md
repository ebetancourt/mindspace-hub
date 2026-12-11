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
- **Wave 3, run actions and sync** (one merge train):
  - #12 Gateway runs actions (#46) → #13 Write actions (#50) → #20 Raw proxy (#52)
  - #14 Sync and Sync activity (#47) → #21 Records API (#51)
  - #17 Live sign-in view (#48)
- **Wave 4, v0 exit:** #18 Public listener (#57). **v0 shipped.**

## Waves and lanes

A **lane** is a chain of issues delivered as one stack of PRs, where each layer is based on the previous layer's branch. Lanes run in parallel, in separate worktrees with separate verify instances. **Every lane has its own `MSV_OFFSET`**, unique across all waves, because a lane can still be open when the next wave starts. A wave starts when the issues it depends on have **merged**, not just when they are open.

Done waves used offsets 10, 20 and 30 (Wave 1), 40, 50, 60 and 70 (Wave 2), 80, 90 and 70 (Wave 3) and 130 (Wave 4). L9 keeps 70 for #19, which waits on the owner's choice of site.

### Wave 5: v0.1 (start now: #10, #12 and #15 have merged)

| Lane | Offset | Work |
| --- | --- | --- |
| L10 mcp | 100 | #22 MCP proxy with discovery and DCR (needs #12, #15) |
| L11 hub-mcp | 110 | #23 Mindspace Hub as one MCP server (needs #12) |
| L12 api-key shapes | 120 | #24 Query, header-map and Basic API keys (needs #10) |

#19 First session connector (L9, offset 70) lands here once the owner picks a site.

### Wave 6: v2 starts (the Mindspace suite, [ADR 0007](adr/0007-mindspace-suite.md))

Milestone [v2](https://github.com/ebetancourt/mindspace-hub/milestone/4). Wave 6 is what Compass needs to move off the JARVIS Connector Hub. Waves 7–10 are in the ADR and get filed as each one starts.

| Lane | Offset | Stack |
| --- | --- | --- |
| L14 revision | 170 | #66 `If-Match` revision checks (needs #23) → #67 Todoist: the full surface |
| L15 calendar | 180 | #68 Google Calendar: every calendar and the full event surface (starts when #66 merges) |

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
