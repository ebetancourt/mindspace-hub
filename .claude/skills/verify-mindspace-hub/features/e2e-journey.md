# End-to-end journey: sign up → connect → token → call

The v0 path in one drive (#18): a person signs up, connects Google, makes an API token, and an app calls the API with it. It runs on a verify instance and, after `prod-up`, against the production images over https ([public-listener.md](public-listener.md)).

## Sub-features

The pieces are mapped on their own: [sign-in.md](sign-in.md), [connect-oauth.md](connect-oauth.md), [api-tokens.md](api-tokens.md), [gateway-actions.md](gateway-actions.md). This drive proves they join up, with the cookies, redirects and origins of the target (over https: `__Host-` cookies, `PUBLIC_URL` callbacks through Caddy), and, over https, that the web app's CSP (set by Caddy) blocks nothing it loads. On a verify instance Vite sends no CSP, so that check passes trivially there.

## How to get to it (user POV)

Open the hub, **Create account**, **Connect Google** and allow it, then **API tokens → Create token** with *Read Gmail messages and labels*, copy it, and call `GET /v1/google/{connectionId}/gmail/messages` with `Authorization: Bearer <token>`.

## Driving it with verify.sh

```sh
.claude/skills/verify-mindspace-hub/verify.sh drive e2e-journey          # verify instance (also in drive --all)
.claude/skills/verify-mindspace-hub/verify.sh drive --prod e2e-journey   # the containerised stack, https
```

It signs up through the form, connects `journey@example.com` on the fake consent page and waits for "Google connected.", reads the connection id as the app does (`GET /v1/connections`), creates the token in the dialog, then calls the gateway from Python, verifying Caddy's CA over https (`MSV_CACERT`): **200** with the fake's messages, `nosniff` (and HSTS over https), and **401** for a tampered token. Side effects: the credential is encrypted (the fake's `at-` token prefix is not in the decoded `ciphertext` bytes), and `audit_log` has exactly `google.listMessages:200` for the connection. Last, `/tokens` shows the token as used. A listener registered on every document records each `securitypolicyviolation` in sessionStorage, and any violation fails the drive. Screenshots: `journey-signed-in`, `journey-connected`, `journey-token`, `journey-token-used` (prefixed `prod-` over https). Ends with `e2e journey: PASS`.

## Gotchas

- `--prod` writes `drive-prod-e2e-journey.log`.
- The token's secret is read from the dialog's field, not the clipboard ([api-tokens.md](api-tokens.md) proves Copy).
