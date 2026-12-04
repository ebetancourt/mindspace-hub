# Sign-up, sign-in and web sessions

A person creates an account with an email and password, or with Google. The account comes with a workspace of its own and an owner membership. The web app keeps them signed in with a session cookie. Design: [ADR 0006](../../../../docs/adr/0006-auth.md).

## Sub-features

- **Routes** (all in the OpenAPI spec and the generated client, tag `Auth`):
  - `POST /v1/auth/sign-up` `{email, password}`:
    - **201** returns `{user, workspace}` and sets the session cookie. The new workspace is named "My workspace".
    - **409** `email_taken`. The email is lowercased first, so a different case is still taken.
    - **400** for an invalid email (or one over 254 characters) or a password outside 8 to 256 characters.
  - `POST /v1/auth/sign-in` `{email, password}`: **200** `{user, workspace}` with a new session cookie, or **401** `invalid_credentials`. An unknown email and a wrong password look the same.
  - `POST /v1/auth/sign-out`: **204**. It deletes the session row and clears the cookie.
  - `GET /v1/me`: **200** `{user: {id, email, name}, workspace: {id, name}}`, or **401** `unauthenticated`. A request with an `Authorization` header is never authenticated by the cookie.
  - `GET /v1/auth/methods`: `{google: boolean}`.
  - `GET /v1/auth/google` → Google → `GET /v1/auth/google/callback` → `/`. On failure it redirects to `/sign-in?error=google`, or to `/sign-in?error=email_taken` when the email already has an account. There is no account linking in v0. Both routes answer **404** `not_configured` without a sign-in client; the callback checks its rate limit first, so it can answer **429** before that.
- **Cookies:**
  - `msh_session` is `HttpOnly; SameSite=Lax` and expires after an absolute 30 days. The database stores only its SHA-256, in `sessions.id_hash`.
  - `msh_csrf` is readable by the page and is set on the first request of any path that has no `Authorization` header, except the gateway's action and raw proxy routes, which are `bearerOnly` and skip the CSRF hook entirely ([gateway-actions.md](gateway-actions.md)). The check has no path test, so `/%761/…` (which the router decodes to `/v1/`) is covered too.
  - Over https these cookies, and Google sign-in's short-lived `msh_google`, are `Secure` and carry the `__Host-` prefix.
- **CSRF:** every `POST`, `PUT`, `PATCH` or `DELETE` without an `Authorization` header must send `X-CSRF-Token` equal to the `msh_csrf` cookie, or it gets **403** `csrf`. Gateway action and raw proxy routes are exempt: they never read the cookie, so a token-less write there gets **401**. The web client adds the header itself (`apps/web/src/api.ts`).
- **Rate limits:** each auth `POST` (sign-up, sign-in, sign-out), and the Google callback, allows 10 a minute per client address (an IPv4 address or an IPv6 /64; a separate budget per route), and sign-in also allows 10 a minute per email. Beyond that the answer is **429** `rate_limited` with `Retry-After: 60`. The counts live in Redis under `ratelimit:*`, and each window starts at the first hit. The limits are independent, so an IP over its limit is refused for every email.
- **Web:**
  - `/sign-in` and `/sign-up` render the `SignInPage` template.
  - Every other route needs a session: signed out redirects to `/sign-in`, and signed in, `/sign-in` and `/sign-up` redirect to `/`. `PATCH` and `DELETE /v1/me` are in [account-page.md](account-page.md).
  - The AppShell sidebar shows the workspace name, the signed-in email and a **Sign out** button. If sign-out fails (for example a 429), an alert says "Sign-out did not finish. Try again in a minute." and the person stays signed in.
  - Error banners (`role=alert`):
    - "That email and password don't match." (401)
    - "An account with this email already exists. Sign in instead." (409)
    - "Too many attempts. Try again in a minute." (429)
    - "Too many people are signing in right now. Try again in a moment." (503)
    - "Enter a full email address, like name@example.com, and a password of 8 to 256 characters." (400). The form's `type=email` accepts addresses the API refuses, such as `me@localhost`; the email field has `maxLength=254` and the password field `maxLength=256`, which truncates a longer typed or pasted value (a script-filled one still gets the 400).
    - the Google `?error=` messages, which you can open directly, e.g. `/sign-in?error=email_taken`
    - any other status: "Mindspace Hub couldn't finish that (error <status>). Try again."
    - no answer at all (a network error), or 502 or 504 from a proxy in front of a stopped API: "Mindspace Hub could not be reached. Try again."
- **Passwords:** scrypt, stored as `scrypt$131072$8$1$<salt>$<key>`. At most 4 hash at once per process; beyond that the answer is **503**.

## How to get to it (user POV)

Open the web app. Signed out, any page sends you to **Sign in**, where **Create an account** leads to sign-up. API clients call the routes above. A browser-like client must carry both cookies and the CSRF header.

## Driving it with verify.sh

HTTP: `verify.sh bru auth` runs `bruno/auth/` in order:
1. fetch the csrf cookie
2. sign up
3. `GET /v1/me`
4. sign up with a taken email (409)
5. sign out
6. `GET /v1/me` with the dead session (401)
7. sign in
8. a wrong password (401)
9. a missing CSRF header (403)
10. the rate limit (429)
11. `GET /v1/auth/methods` (`google: false`)
12. `GET /v1/auth/google` without a client (404)
13. a percent-encoded path (`/%761/…`) without CSRF (403)
14. sign up with `me@localhost`, which the browser's `type=email` accepts (400)

It should report 14 requests and 16 tests passing.

Web: the full drive. It submits `me@localhost` on the sign-up form and sees the 400 message, signs up through the form, reloads, signs out, sees the wrong-password error, and signs back in.

```sh
.claude/skills/verify-mindspace-hub/verify.sh drive sign-in
```

The drive is [drives/sign-in.py](drives/sign-in.py).

Side effects: check that the drive's user has one owner membership and one live session. The sign-up session was deleted at sign-out, and sign-in made a new one.

```sh
eval "$(verify.sh env)"
docker compose -p "${MSV_PROJECT:?}" exec -T postgres psql -U mindspace -d mindspace -c \
  "select u.email, left(u.password_hash,18), m.role, w.name, (select count(*) from sessions s where s.user_id=u.id) from users u join memberships m on m.user_id=u.id join workspaces w on w.id=m.workspace_id where u.email='<EMAIL>'"
```

Expect one row: `scrypt$131072$8$1$`, `owner`, `My workspace`, 1 session.

Google sign-in is **verified-unreachable** on the verify instance. It needs the owner's own Google OAuth client (`MINDSPACE_GOOGLE_SIGNIN_CLIENT_ID`/`_SECRET`, with redirect `<PUBLIC_URL>/v1/auth/google/callback`) and a real Google account. `apps/server/src/routes/auth.test.ts` proves the callback against a mocked token endpoint: new account, returning account, email taken, and bad state, nonce, audience or `email_verified`. With a client configured, **Continue with Google** appears on the sign-in page.

## Gotchas

- **`bru auth` uses up 127.0.0.1's sign-in budget for 60 seconds** (request 10). Its 429 comes from the per-IP limit, which is checked first; the per-email limit is proven only by `auth.test.ts`. Run browse drives that sign *in* first, or wait a minute; until then sign-in shows "Too many attempts". `sign_in()` uses the sign-up form, which has its own budget, so other drives are unaffected. That budget is also 10 a minute: a debug loop that signs up repeatedly spends it, and `sign_in()` then fails on the sign-up page with "Too many attempts" showing. `verify.sh bru` deletes the instance's `ratelimit:*` keys before it runs, but the whole collection signs up more than 10 times in seconds, so `tokens/02` waits the window out, and a drive run right after `bru` can still find the budgets spent.
- The Vite proxy connects from 127.0.0.1 and the verify API trusts no proxy, so every browser on the verify instance shares one client budget (behind Caddy, `TRUST_PROXY` makes it the real client's: [public-listener.md](public-listener.md)).
- Every route but `/health` also counts against the client's 600 requests a minute, checked first, and sends the API's security headers ([public-listener.md](public-listener.md)).
- Each sign-in or sign-up takes about 0.3 s for scrypt. That is expected.
- `cdp("Network.clearBrowserCookies")` starts a drive signed out. The browser-use daemon keeps cookies between calls.
- Bruno sends cookies by hand in a `Cookie` header and captures them from `set-cookie` in post-response scripts (`csrf` and `session` vars). `verify.sh bru` turns Bruno's cookie jar off (`--disable-cookies`), so a request carries only the cookies it names. The `bru.cookies.clear()` at the start of `auth/`, `gateway/` and `tokens/` is a leftover guard for running a folder with the jar on, from the Bruno app.
