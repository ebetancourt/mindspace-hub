# Adding a connector

A connector is a declaration in `packages/connectors/src/<id>/index.ts`. Adding one needs no migration, no hand-written route and no web code.

## Steps

1. Copy `packages/connectors/src/_template/` to `packages/connectors/src/<id>/`.
2. Fill in `defineConnector({...})`: auth, `identify`, scopes, and any of actions, streams, proxy or mcp.
3. Add it to `connectors` in `packages/connectors/src/registry.ts`.
4. For static OAuth, register an app with the provider (redirect URI: `<PUBLIC_URL>/v1/oauth/callback`) and set `MINDSPACE_<ID>_CLIENT_ID` and `MINDSPACE_<ID>_CLIENT_SECRET`.
5. Run `pnpm test`. The registry test checks the connector against the contract.
6. Run `pnpm gen` and commit the regenerated client. Your actions are now typed routes.

## The contract

```ts
defineConnector({
  id: 'todoist',              // lowercase slug: URL segment and scope namespace
  name: 'Todoist',
  auth: oauth2({ ... }),      // or apiKey({ ... }), see below
  baseUrl: 'https://api.todoist.com/api/v1',   // or instance: { … } for self-hosted services, below
  identify: async (ctx) => ({ externalId, name }),  // required
  scopes: { 'todoist:read': 'Read tasks', ... },    // every scope you use, declared
  actions: { ... },           // optional: typed routes
  streams: { ... },           // optional: background sync into `records`
  proxy: { allow: ['GET /files/*'] },  // optional: raw GET passthrough, * = one segment (needs '<id>:proxy')
  mcp: { url },               // optional: MCP upstream (needs '<id>:mcp')
})
```

**`identify` is how multiple accounts work.** It returns the upstream account's stable ID. Reconnecting the same account updates its connection; another account creates a new one. If the provider exposes no account ID, return a fingerprint of the credential.

**`ctx` is all you get.** `ctx.fetch` and `ctx.json` are already signed with the connection's credential and refreshed when needed. Relative URLs resolve against `baseUrl`. Connector code never reads a secret.

**Scopes** are Mindspace token scopes, `area:read|write|delete|proxy|mcp`. One connector may declare several areas (Google declares `gmail:*`, `calendar:*`, `drive:*` and `google:proxy`). The token UI is built from these.

## Auth strategies

```ts
// Static OAuth app
auth: oauth2({
  authorizeUrl: 'https://example.com/oauth/authorize',
  tokenUrl: 'https://example.com/oauth/token',
  scopes: ['read', 'write'],
  scopeSeparator: ',',          // default ' '
  pkce: true,                   // default true
  authorizeParams: { access_type: 'offline' },
})

// API key: the connect form is rendered from `fields` (zod → JSON Schema)
auth: apiKey({
  fields: z.object({ key: z.string().min(1).describe('API key') }),
  header: 'Authorization',
  format: 'Bearer {key}',
})
// …or, with any of these instead (or as well), each value a template filled from `fields`:
//   headers: { 'X-Api-Key': '{key}', 'X-Api-User': '{user}' }    several headers
//   query: { key: '{key}', token: '{token}' }                   query parameters (Trello)
//   basic: { user: '{email}/token', pass: '{token}' }            HTTP Basic (Jira Cloud, Twilio, Zendesk)
// A query-string key replaces a same-named parameter in the URL, and the Response that ctx.fetch
// returns has a blank `url`, so the hub never hands the key to connector code, its errors or the logs
// (an upstream that echoes its request URL in a body, e.g. a `next` link, still can).

// MCP server with OAuth: discovery + dynamic client registration + PKCE (needs `mcp`)
auth: oauth2({ discover: 'mcp' })

// No API at all: the user signs in to a browser on the server, which keeps the cookies
auth: session({ loginUrl, domains, signedIn: { cookie: 'sid' } })
```

A new kind of auth, such as a service account, is added once: a constructor in `packages/sdk` and a strategy in `apps/server/src/auth-strategies/`. It isn't added per connector.

## Actions

```ts
actions: {
  listTasks: action({
    method: 'GET',
    path: '/tasks',             // mounted at /v1/todoist/{connectionId}/tasks
    scope: 'todoist:read',
    summary: 'List active tasks',
    input: z.object({ cursor: z.string().optional() }),   // query for GET, body otherwise
    output: z.object({ ... }),  // optional, but gives the client a typed response
    run: (ctx, input) => ctx.json(`/tasks?${new URLSearchParams(...)}`),
  }),
  deleteTask: action({ method: 'DELETE', path: '/tasks', scope: 'todoist:delete', confirm: true, input: z.object({ id: z.string() }), ... }),
}
```

Path parameters (`/tasks/:id`) aren't supported yet; pass IDs in `input`. Non-GET actions require an `Idempotency-Key` header. DELETE actions must set `confirm: true`, and callers must confirm.

**Revisions.** Reads return each item's `revision` where the provider has one (an etag, or a last-modified time; where it keeps neither, a hash of the item, as Todoist's labels, comments and reminders do). A write to an existing item sets `revision: true` and honours `ctx.ifMatch`, the caller's `If-Match`: when it is set and the item's current revision differs, throw `RevisionMismatch(current)` and write nothing. Use the provider's own conditional write where it has one (Google: send `If-Match`, map its 412); otherwise read the item first and compare, and mark that window with a `ponytail:` comment.

## Streams

```ts
streams: {
  tasks: stream({
    scope: 'todoist:read',
    every: '15m',
    run: async (ctx, cursor) => ({ records: [{ externalId, data }], cursor: next, done: true }),
  }),
}
```

The worker calls `run` with the saved cursor until `done`, upserts `records` and writes a `sync_runs` row. If a connector needs real queries over its data, give it its own tables in `packages/db` rather than querying jsonb.

- The first call gets `null`: do a full sync. Each page's records and cursor are saved together, so a crash resumes from the last page.
- Return `{ externalId, data, deleted: true }` for something deleted upstream: it becomes a tombstone that keeps its last data.
- When the provider says the cursor has expired (Gmail's 404, Calendar's 410), return `{ records: [], cursor: null, done: false }` to start over.
- Throw on any other upstream error. The run is marked failed with the message, which the Sync activity page shows, so never put a secret in it.
- Use relative URLs, so `MINDSPACE_<ID>_BASE_URL` can point the stream at the verify skill's fake upstream, and add the feed to `fake-upstream.ts`.
- `every` is a number and `s`, `m`, `h` or `d`, at least a minute. Stream names are lowercase slugs.
- `scope` is the declared `<area>:read` scope a token needs to read the stream's records (`GET /v1/connections/{id}/records/{stream}`).

## MCP proxy connectors

```ts
defineConnector({
  id: 'acme-mcp',
  name: 'Acme',
  auth: apiKey({ fields: z.object({ key: z.string() }), header: 'Authorization', format: 'Bearer {key}' }),
  identify: async (ctx) => ({ externalId: '…', name: '…' }),
  scopes: { 'acme-mcp:mcp': 'Use Acme tools' },
  mcp: { url: 'https://mcp.acme.example/mcp' },
})
```

Clients call `/mcp/{connectionId}` with a Mindspace token holding `acme-mcp:mcp`. The server forwards each streamable-HTTP request as it is, with the session headers, and swaps in the upstream credential.

For a server that signs in with OAuth, use `oauth2({ discover: 'mcp' })`: the server finds the authorization server from `mcp.url`, registers a client there per workspace and runs PKCE with the `resource` parameter, so there is no OAuth app to configure. `mcp.url` must be https. With an `instance` instead, drop `url`: the address the person enters is the MCP endpoint, as in `packages/connectors/src/remote-mcp`, which connects any such server. MCP has no "who am I", so `identify()` there keys the account on the address alone (one per server) and names it after the server's `serverInfo`.

## Self-hosted and per-tenant services

When each person's service lives at their own address, declare `instance` instead of `baseUrl`:

```ts
instance: { label: 'Karakeep address', example: 'https://karakeep.example.com', default: 'https://cloud.karakeep.com', path: '/api/v1' },
```

The connect form asks for the address first. The server takes https only, refuses private and reserved addresses, and the connection's base URL becomes the address plus `path`, so relative `ctx.fetch` URLs go there. The account is keyed by that base URL too, so the same account id on two servers is two connections. API-key auth only so far.

## Session connectors (sites with only a web sign-in)

Use these only when the service has no OAuth, API key or MCP server. See [ADR 0005](adr/0005-browser-sessions.md).

```ts
defineConnector({
  id: 'booksy',
  name: 'Booksy',
  auth: session({
    loginUrl: 'https://booksy.com/en-us/login',
    domains: ['booksy.com'],             // cookies are kept, and navigation is allowed, only here
    signedIn: { cookie: 'session_id' },  // or { url: 'https://booksy.com/en-us/account' }
    // Optional: "Sign in for me" types these into the site's form, and, if the person keeps
    // them, the server signs in again by itself when the session dies (sites without MFA).
    form: {
      fields: z.object({ email: z.string(), password: z.string() }),
      selectors: { email: '#email', password: '#password' },
      submit: 'button[type=submit]',
    },
  }),
  baseUrl: 'https://booksy.com',
  identify: async (ctx) => { /* ctx.json(...) or ctx.browser((page) => page.text(...)) */ },
  ...
})
```

- **Prefer `ctx.fetch`.** It already carries the session's cookies. Many sites serve the JSON their own front end uses, so call that directly.
- **Use `ctx.browser(fn)` when the page needs JavaScript.** `fn` gets a `BrowserPage` with `goto`, `click`, `fill`, `text` and `json(urlPrefix, trigger)`, which captures the XHR response a single-page app loads. It has no cookie, storage or script access, and URLs off `domains` are refused.
- List every host that sign-in passes through in `domains`, including an SSO provider.
- **Per-site addresses** (a school's own portal): declare `instance` instead of `baseUrl`. The address's host joins `domains`, and `loginUrl` and `signedIn.url` may be paths on it, e.g. `loginUrl: '/login'`. Its `ctx.fetch` goes through the SSRF guard.
- The person signs in in a live view of the site in the web app (#17). `packages/connectors/src/test-site` is a small example, used by the verify skill against its fake cookie site.
- Never use this for Google. Its sessions are bound to the device, so use OAuth.

## Checklist

- [ ] `identify` returns a stable upstream account ID
- [ ] Every action's scope is declared, and writes use `write` or `delete` scopes
- [ ] DELETE actions set `confirm: true`
- [ ] Endpoint URLs checked against the provider's current docs
- [ ] Session connectors only: no API, OAuth or MCP option exists; `domains` covers every sign-in hop; the site's terms allow it
- [ ] `pnpm test` and `pnpm gen` pass, and the regenerated client is committed
