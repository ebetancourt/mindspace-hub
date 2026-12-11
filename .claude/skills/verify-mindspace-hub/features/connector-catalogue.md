# Connector catalogue

`GET /v1/connectors` is the public list of connection types this server supports. The web app builds its connect buttons and forms from it, and the API tokens page builds its scope picker from it ([api-tokens.md](api-tokens.md)). `POST /v1/tokens` accepts only these scopes: its enum comes from the same registry.

## Sub-features

- One entry per connector in `packages/connectors/src/registry.ts`: `id`, `name`, `auth`, `scopes[]` and `surfaces[]`.
- `auth` is a discriminated union: `{kind:'oauth2'}`, `{kind:'api_key', fields: <JSON Schema>}`, and `{kind:'session', fields?: <JSON Schema>}` (browser sign-in, [ADR 0005](../../../../docs/adr/0005-browser-sessions.md)).
- `scopes[]` holds `{id, description}`, such as `gmail:read`.
- `surfaces[]` is a subset of `actions`, `streams`, `proxy` and `mcp`. The catalogue doesn't list streams or their scopes: each stream declares one of its connector's scopes (`validateConnector` refuses an undeclared one at boot), and the records API checks it ([sync.md](sync.md)).
- `instance` (optional): `{label, example, default?}` when the connect form must ask for the service's address ([connect-api-key.md](connect-api-key.md); for an MCP server, its MCP address, [mcp-proxy.md](mcp-proxy.md)).
- `buildApp` runs `validateConnector` on every connector. One failure stops the server from starting, and also stops `pnpm gen` (`openapi.ts` builds the same app).

## How to get to it (user POV)

`curl http://localhost:3060/v1/connectors` on the dev stack (`:3160` on the verify instance), or `/v1/connectors` on the web origin. No auth is required, even after sign-in shipped (#4): a session changes nothing here. Like every response to a request with no CSRF cookie and no `Authorization` header, it sets the `msh_csrf` cookie (`__Host-msh_csrf` over https). The typed client calls it as `api.query.useQuery('get', '/v1/connectors')`.

## Driving it with verify.sh

```sh
.claude/skills/verify-mindspace-hub/verify.sh bru connectors
```

`bruno/connectors/list-connectors.bru` pins today's catalogue exactly. It checks:
- 200 JSON
- the ids `google`, `todoist`, `karakeep`, `remote-mcp`, `test-site` and `test-key`, in registry order (the last two only because the verify instance sets `MINDSPACE_TEST_SITE=1`; production lists the first four)
- Google and Todoist are `oauth2`; Karakeep is `api_key` with `fields` JSON Schema (`apiKey`: string, title "API key", description "In Karakeep: Settings → API Keys", required; the source also sets `maxLength` 512, which Bruno doesn't check); Google has surfaces `["actions", "streams", "proxy"]`, Todoist `["actions", "streams"]` ([sync.md](sync.md)) and Karakeep `["actions"]`
- MCP server (`remote-mcp`) is `oauth2` (MCP discovery, [mcp-proxy.md](mcp-proxy.md)) with `instance` `{label: 'MCP server address', example: 'https://mcp.example.com/mcp'}`, surfaces `["mcp"]` and the one scope `remote-mcp:mcp`
- Test site is `session` with `fields` (`email`, `password`), `instance` `{label: 'Site address', example: 'https://site.example'}`, no scopes and no surfaces
- Test API key (#24) is `api_key` with `fields` (`user`, `token`), `instance` `{label: 'Echo address', example: 'https://echo.example'}`, scopes `test-key:read` and `test-key:proxy`, and surfaces `actions` and `proxy` ([connect-api-key.md](connect-api-key.md))
- Google's eight scopes (`google:proxy` among them), Todoist's three (`todoist:read`, `todoist:write`, `todoist:delete`: #67 grew its actions to 41 without new scopes; the catalogue lists scopes, not actions, which are in OpenAPI, [todoist.md](todoist.md)), Karakeep's one and MCP server's one, each with a description
- Karakeep's `instance`: `{label: 'Karakeep address', example: 'https://karakeep.example.com', default: 'https://cloud.karakeep.com'}`; Google has none (Bruno checks it; Todoist has none either)

The pinning is deliberate. **Adding or changing a connector fails this request until you update it**, which keeps this file and the collection honest.

## Gotchas

- An invalid connector doesn't produce a bad entry: the API fails to boot. Check `api.log` when `up` times out on `/health`.
- A `session` connector's `fields` are its optional "Sign in for me" form, not a connect form: the person signs in in the live view ([browser-sessions.md](browser-sessions.md)).
- A surface is listed when its property is truthy, so `actions: {}` would still advertise `actions`.
