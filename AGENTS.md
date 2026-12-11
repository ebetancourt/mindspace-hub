# Working on Mindspace Hub

Read [docs/architecture.md](docs/architecture.md) before changing anything across packages.

## Rules that keep the system safe

- **Tenancy.** Every tenant-owned table has `workspace_id`, a `tenantPolicy(...)` and, if it hangs off a connection, the composite `connectionFk(...)`. The app only touches those tables inside `withTenant(db, workspaceId, fn)`. Never connect the app as the owner role.
- **Secrets.** Connector code never sees a credential, and that includes a browser session's cookies. It gets a `ctx` whose `fetch` is already signed. Secrets are encrypted at rest, and refreshes take `SELECT … FOR UPDATE` on the credential row.
- **Multiple accounts.** Everything downstream keys on `connection_id`, never on `connector_id`.
- **Writes.** Non-GET actions need an `Idempotency-Key`; DELETE actions need `confirm: true` and the caller's confirmation. The MCP proxy (`/mcp/:connectionId`) is the one exception, approved by the owner: it passes JSON-RPC through and can't tell a read from a delete, so it applies neither (see [docs/threat-model.md](docs/threat-model.md)).

## Conventions

- Node 24+ runs TypeScript directly; the server has no build step. Imports use `.ts` extensions, and only erasable syntax is allowed (no `enum`, `namespace` or parameter properties).
- `packages/client/openapi.json` and `src/schema.ts` are generated. After changing a route or a connector, run `pnpm gen` and commit the result. CI fails if they are stale.
- Typechecking uses TypeScript 7. `packages/client` pins TypeScript 5 because `openapi-typescript` needs the JavaScript compiler API.
- UI tiers: shadcn primitives (`components/ui`) → atoms → blocks → templates, and imports only point downward. Keep primitives stock; add them with the shadcn CLI. Templates take data through props and never fetch. Every component has stories, and the accessibility check must pass.
- Adding a connector: follow [docs/adding-a-connector.md](docs/adding-a-connector.md). It needs no migration and no web code.
- Prefer the smallest change that works. Add an abstraction when the second caller arrives, not before.

## How work ships

Work comes from the GitHub issues, in the order and lanes set by [docs/build-plan.md](docs/build-plan.md). Follow [docs/delivery.md](docs/delivery.md) for every issue:
- one stacked PR per issue
- verification with the `verify-mindspace-hub` skill: terminal, Bruno for HTTP, browser-use for the web
- **`/maintain-verification-skill` on every PR**, shipping its fixes in that PR
- an independent review by a Claude Fable 5.2 subagent before merge

## Before you push

```sh
pnpm typecheck && pnpm test
```

`pnpm test` needs `docker compose up -d` (Postgres and Redis, for the RLS and auth tests) and Chromium (for the story tests). In a worktree with no `.env`, it silently skips those suites, so run it as `verify.sh cli test pnpm test --reporter=verbose` there. Then verify the surfaces you changed with `.claude/skills/verify-mindspace-hub/verify.sh` (see its SKILL.md).
