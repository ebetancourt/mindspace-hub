# Connector catalogue

`GET /v1/connectors` is the public list of connection types this server supports. The web app builds its connect buttons and forms from it.

## Sub-features

- One entry per connector in `packages/connectors/src/registry.ts`: `id`, `name`, `auth`, `scopes[]` and `surfaces[]`.
- `auth` is a discriminated union: `{kind:'oauth2'}`, `{kind:'api_key', fields: <JSON Schema>}`, and `{kind:'session', fields?: <JSON Schema>}` (browser sign-in, [ADR 0005](../../../../docs/adr/0005-browser-sessions.md)).
- `scopes[]` holds `{id, description}`, such as `gmail:read`.
- `surfaces[]` is a subset of `actions`, `streams`, `proxy` and `mcp`.
- The server refuses to start if any connector fails `validateConnector`.

## How to get to it (user POV)

`curl http://localhost:3060/v1/connectors`, or through the web origin at `/v1/connectors`. No auth is required. The typed client calls it as `api.query.useQuery('get', '/v1/connectors')`.

## Driving it with verify.sh

```sh
.claude/skills/verify-mindspace-hub/verify.sh bru connectors
```

`bruno/connectors/list-connectors.bru` asserts that the response is 200 JSON, that google and todoist are `oauth2`, that Google's scopes include gmail, calendar and drive reads with descriptions, and that surfaces stay within the allowed set. Today there are 2 connectors, both `oauth2`, both with surfaces `["actions"]`.

When you add a connector, extend this request's tests to cover it, and its `fields` schema if it uses API-key or session auth.

## Gotchas

- An invalid connector doesn't produce a bad entry: the API fails to boot. Check `api.log` when `up` times out on `/health`.
- `session` connectors appear here before their runtime exists (build-plan slice 12).
