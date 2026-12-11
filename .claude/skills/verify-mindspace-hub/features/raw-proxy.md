# Raw proxy

A connector with `proxy` also gets `/v1/{connectorId}/{connectionId}/proxy/<upstream path>` (#20): a passthrough to the connection's upstream for an endpoint with no typed action. The code is `mountProxy` in `apps/server/src/routes/gateway.ts`. The route is not in OpenAPI (`hide: true`): it is a wildcard, so the generated client has no typed call for it.

## Sub-features

- **The allowlist.** A connector's `proxy.allow` lists patterns such as `GET /drive/v3/files/*`, where `*` matches one path segment. `validateConnector` accepts only `GET` and URL-safe segments that don't start with a dot. The query string passes through unchecked, except that a connector with an API key in the query (#24) replaces the client's parameter of that name with the connection's own.
  - **Google has a proxy** (and, on the verify instance only, the dev Test API key connector: `GET /received`, driven in `bruno/connect-api-key/12-shapes-proxy.bru`, see [connect-api-key.md](connect-api-key.md)): `GET /gmail/v1/users/me/messages/*`, `GET /gmail/v1/users/me/messages/*/attachments/*` and `GET /drive/v3/files/*`. These are a whole message (`?format=raw` too), an attachment, and a file's metadata or content (`?alt=media`, binary included).
  - **403 `proxy_path_not_allowed`** without calling the upstream for any of these:
    - another path, or another method (the proxy is read-only)
    - a raw URL that doesn't start with the route's literal `/v1/<id>/<connectionId>/proxy/` (an encoded `%70roxy`, say)
    - `%2e`, `%2f` or `%5c`, or `//`, anywhere in the path
    - a path that `new URL` would send differently: a raw `#` (everything after it would be dropped), `.` or `..` segments, a backslash, or characters it escapes. Inject and Bruno normalise these before sending, so only the unit test (`proxiedPath` directly) and a raw socket reach them.
- **Scope:** `<id>:proxy` (`google:proxy`). A token without it gets **403** `insufficient_scope`, and no token gets **401**. The checks run in this order:
  1. bearer token and scope
  2. the allowlist
  3. a `connectionId` that isn't a UUID (400 `invalid_request`), then the connection (404 if it isn't in the token's allowlist, this workspace or this connector)
  4. the connection's status (409 for `needs_reconnect` or `disabled`)
  5. the signed ctx, which refreshes the token on the way (409 `needs_reconnect` if the refresh is refused, 503 `credential_unavailable` if the credential can't be loaded)
- **Headers in.** Only `accept`, `accept-language`, `if-match`, `if-none-match`, `if-modified-since`, `if-unmodified-since` and `range` go upstream, plus `accept-encoding: identity`, so bytes, `content-length` and `content-range` arrive as the upstream sent them. The client's `Authorization`, `Cookie`, `X-Forwarded-*` and everything else are dropped, and `ctx.fetch` signs the request with the connection's credential.
- **Headers and body out.**
  - The body streams back byte for byte.
  - These headers pass: `content-type`, `content-length`, `content-disposition`, `content-language`, `content-range`, `accept-ranges`, `etag`, `last-modified` and `retry-after`. If the upstream compressed anyway, fetch decodes the body and `content-length` is dropped.
  - Added: `x-content-type-options: nosniff`, `content-security-policy: sandbox` and `cache-control: no-store`, because the content is served from Mindspace's origin, plus the API-wide `referrer-policy: no-referrer`. The proxy's own error replies (403, 409, 502, 504) carry the API-wide `default-src 'none'; frame-ancestors 'none'` instead of `sandbox` ([public-listener.md](public-listener.md)).
  - Never passed: `Set-Cookie`, hop-by-hop headers, the upstream's `cache-control` and `expires`, and anything else.
  - An upstream that dies mid-body cuts the response off (or, before the headers went out, gets **500** `internal`); the server logs it and stays up, and the call still has one audit row.
- **Status.** The upstream's status and body pass through, except a **401, which becomes 403** so it can't be read as a bad Mindspace token.
  - Unreachable gives **502** `upstream_unreachable`; a timeout gives **504** `upstream_timeout`.
  - There is no retry.
- **Audit.** Every call that reached its connection writes one `audit_log` row, `google.proxy` with the status. Refusals at the scope or allowlist step write none.

## How to get to it (user POV)

An app or agent makes a token with `google:proxy` on the API tokens page, or with `POST /v1/tokens`. It then calls, for example:

```
GET /v1/google/<connectionId>/proxy/drive/v3/files/<fileId>?alt=media
Authorization: Bearer <token>
```

## Driving it with verify.sh

```sh
.claude/skills/verify-mindspace-hub/verify.sh bru proxy
```

The folder is self-contained.

**Setup (`01`–`05`).**
- `01`–`03` sign up a fresh account. They create a `google:proxy` token (`token`) and a `drive:read`-only token (`readToken`).
- `04`–`05` connect Google through the OAuth round trip at the fake upstream (`googleConn`).

**Calls that reach the upstream.**
- `06-drive-download`: **200** `application/octet-stream`, `content-length: 256`, and no upstream `Set-Cookie`.
  - It downloads again with axios as an arraybuffer and checks every byte value 0–255 in order.
  - The fake's `GET /last` shows the upstream got an `authorization` header (the fake rejects any token it didn't issue), and no `cookie` or `x-forwarded-for`. The request had sent all three.
- `07-gmail-raw-message` (`?format=raw`) and `08-gmail-attachment`: **200** with the fake's data.
- `14-upstream-404`: **404** with the upstream's own body. `15-upstream-401`: **403**.

**Refusals.**
- `09-unlisted-path`, `10-traversal` (`%2e%2e%2F`) and `11-write-refused` (`DELETE`): **403** `proxy_path_not_allowed`. `GET /calls` shows the upstream was not called.
- `12-no-proxy-scope`: **403** `insufficient_scope`.
- `13-no-token`: **401**.

**Side effect.**
- `16-audit-log`: the connection's `audit_log` rows are exactly `google.proxy 200` ×4 (`06` calls twice), then `404`, then `403`.

Expect 16 requests and 18 tests.

Unit proof: `gateway.test.ts` → `raw proxy` (6 tests), against a test-only connector and a local upstream.
- Paths, methods and traversals outside the allowlist get 403 and never reach the upstream.
- The upstream sees the server-signed key, and not the client's `cookie`, forged key or `x-forwarded-for`.
- 256 bytes pass byte for byte, without the upstream's `Set-Cookie` or unknown headers, with an audit row.
- `proxiedPath` refuses a raw `#`, dot segments, encoded slashes, backslashes, `//`, a space and an encoded route prefix.
- An upstream reset mid-body while the audit row is written (a test-only `onSend` delay holds that window open) gives an enveloped **500** `internal` with one audit row, the server stays up, and the next call answers with `nosniff`, `sandbox` and `no-store`. With the stream's error listener removed this test fails with an uncaught `terminated`.
- 404 passes through, 401 becomes 403, and 503 passes through.

Run it with:

```sh
verify.sh cli gateway pnpm exec vitest run --project unit apps/server/src/routes/gateway.test.ts --reporter=verbose
```

`packages/connectors/src/registry.test.ts` covers the pattern rule.

## Owner-run live checklist (verified-unreachable here: needs a real Google account)

1. Connect a Google test account, and make a token with `google:proxy`.
2. `GET /v1/google/<id>/proxy/drive/v3/files/<a PDF's id>?alt=media` → **200** `application/pdf`. The saved file opens.
3. `GET /v1/google/<id>/proxy/gmail/v1/users/me/messages/<id>?format=raw` → **200** with `raw`. Then `…/messages/<id>/attachments/<attachmentId>` → **200** with `data`.

## Gotchas

- `ctx.fetch`'s 30-second timeout covers the whole body, so a download that takes longer is cut off.
- A Google-native file (a Doc or a Sheet) has no `alt=media` content; Drive answers 403 and the proxy passes it through. `files/<id>/export` isn't on the allowlist yet.
- `HEAD` isn't routed; only `GET` reaches the upstream.
- An upstream redirect doesn't pass through: `ctx.fetch` refuses redirects (the credential must not follow one to another origin), so a 3xx is **502** `upstream_unreachable`.
