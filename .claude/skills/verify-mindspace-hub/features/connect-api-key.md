# API-key connect

Connectors whose auth is `apiKey(...)` connect with a form instead of a redirect (#10). The first is **Karakeep**: an **instance** (the address, #15; the web form prefills the hosted cloud `https://cloud.karakeep.com`, but the API applies no default: a POST without `instance` gets 400; plus the path `/api/v1`) and one field, `apiKey`, sent upstream as `Authorization: Bearer {apiKey}`, and `identify()` is `GET /users/me` (`id`, then `email`, else `name`, else the id, as the display name). Self-hosted Karakeep works by entering its address.

## Sub-features

- **API:** `POST /v1/connections {connectorId, fields}` (session cookie + CSRF), for an `api_key` connector:
  - `fields` is checked against the connector's zod schema (unknown keys dropped, Karakeep's key trimmed). Bad fields: **400** `{error: 'invalid_fields', fields: {<name>: <message>}}`, e.g. `{apiKey: 'Enter your API key'}` (blank) or `{apiKey: 'That key is too long'}` (over 512 characters). Nothing is sent upstream.
  - For a connector with an `instance`, the body's `instance` is the address: `invalid_fields` with `fields.instance` "Enter the karakeep address" (blank), "Enter a full address, like https://karakeep.example.com" (not a URL), "The address must start with https://" (http is allowed only to the exact hosts `localhost`, `127.0.0.1` and `[::1]`, which the guard still refuses unless allowlisted), "Leave the user name and password out of the address". After the field check and the rate limit (so a refused address has spent a slot), the host is resolved: a private, loopback, link-local (169.254.169.254), CGNAT or reserved answer, or no answer, is `fields.instance` "Mindspace Hub can't reach that address. Use the service's public https address." (one message for both, so it can't probe internal DNS; `instance refused` in `api.log`). The base URL is the address (no trailing slash, query or fragment) plus `/api/v1`, stored in `connections.settings.baseUrl`, and the account key becomes `<baseUrl> <id>`, so the same account id on two servers is two connections.
  - Then `identify()` runs with the fields through a signed ctx (at the instance's base URL), whose every fetch goes through the SSRF guard. If the service rejects them, can't be reached, or answers with no account id: **400** `identify_failed`, logged as `identify failed` in `api.log`. Nothing is stored.
  - Then the same upsert as OAuth (on `(workspace, connector, external_account_id)`) and the fields stored encrypted as the credential (no expiry): **201** `{connection}`. The same account again, even with another key, updates its row and its key; another account adds a row.
  - The 20-a-minute per-user connect limit (429 `rate_limited`) counts these too, after the field check.
- **Catalogue:** `GET /v1/connectors` gives the form as JSON Schema in `auth.fields`; Karakeep's `apiKey` has `title` "API key" and `description` "In Karakeep: Settings → API Keys". `instance` is `{label: 'Karakeep address', example: 'https://karakeep.example.com', default: 'https://cloud.karakeep.com'}` (the path stays on the server).
- **Web:** **Connect Karakeep** opens a dialog "Connect Karakeep": first the address (`#connect-instance`, `type=url`, label "Karakeep address", prefilled with the cloud, help "For example https://karakeep.example.com"), then one password input per field (`#connect-<name>`, label from `title`, help from `description`, `#connect-<name>-help`), **Cancel** and **Connect**. The form doesn't validate in the browser: the server's field errors show under each field (`#connect-<name>-error`, `aria-invalid`), and `identify_failed` shows a `role=alert` banner in the dialog: "Karakeep didn't accept these details. Check them and try again." Success closes the dialog, toasts "Karakeep connected." and refetches the list. **Reconnect Karakeep** on a card opens the same dialog, with the address prefilled with the default (the cloud), not the card's own: for a self-hosted card, type its address again.

## How to get to it (user POV)

Sign in, click **Connect Karakeep**, paste a key from Karakeep's Settings → API Keys, click **Connect**.

## Driving it with verify.sh

The fake Karakeep is `fake-upstream.ts` at `$MSV_UPSTREAM/karakeep` (so its API is `…/karakeep/api/v1`). It is on loopback, which the guard refuses, so the verify instance sets the **dev-only allowlist** `MINDSPACE_SSRF_ALLOW=127.0.0.0/8,::1/128`. Every other private range stays refused there, and production leaves the variable unset; `apps/server/src/services/ssrf.test.ts` proves loopback is refused without it. There a key `kk-<account>` is valid and anything else gets 401; whatever follows a dot is ignored, so `kk-ada.2` is a second key for ada. `kk-noid` answers 200 with no `id`. The account becomes `<account>@karakeep.example`.

```sh
.claude/skills/verify-mindspace-hub/verify.sh drive connect-api-key
.claude/skills/verify-mindspace-hub/verify.sh bru connect-api-key
```

The drive is [drives/connect-api-key.py](drives/connect-api-key.py). It checks the dialog's fields (the address prefilled with the cloud, `type=url`; the key's label, help and password input), submits `https://169.254.169.254` (refused on the address field), switches the address to the fake Karakeep, submits an empty key (field error, `aria-invalid`), with a rejected key (banner, no row), then `kk-ada` (dialog closes, toast, card). It connects `kk-ada.2` (still one card) and `kk-bob` (two), checks Postgres (two connections, one encrypted credential each, no key readable, no expiry), reconnects a `needs_reconnect` card through the dialog, and checks every row's `settings.baseUrl`. Screenshots: `instance-private-refused.png`, `api-key-field-error.png`, `api-key-rejected.png`, `api-key-connected.png`.

`bruno/connect-api-key/` signs up, gets `invalid_fields` for a blank key and `identify_failed` for a rejected one, connects (201, then the row and its encrypted credential in Postgres), connects a new key for the same account (same id, one row) and a key for another account (two rows). Requests 02 to 06 send `"instance": "{{upstream}}/karakeep"` (`verify.sh bru` passes `upstream`). 07 sends private instances (169.254.169.254, 10.0.0.1, `[fd00:ec2::254]`, 192.168.1.1): each is the instance error, nothing stored. 08 sends the real `https://cloud.karakeep.com` with a fake key: past the guard, Karakeep refuses it (`identify_failed`); it needs internet access. `apps/server/src/routes/connect.test.ts` (`API key (Karakeep)`) proves the same against the in-process fake, plus unknown fields dropped, the newest key kept, the address errors, and the same account on two servers being two rows. `ssrf.test.ts` proves the guard: 127.0.0.1, 10/8, 172.16/12, 192.168/16, 169.254.169.254, CGNAT, `::1`, `::ffff:127.0.0.1`, `::a00:1` (IPv4-compatible), `::ffff:0:7f00:1` (IPv4-translated), `fe80::1`, `fec0::1` and `fd00:ec2::254` refused; `localhost` (a name resolving to loopback) refused; nothing reaches a private target; a name (`localhost`) sent through `ctx.fetch` is refused by the dispatcher's lookup, with `BlockedAddress` as the cause; a malformed allowlist entry fails closed; the allowlist admits only its range; a redirect is never followed; public addresses pass. `connect.test.ts` also clears the allowlist and gets the loopback fake refused as an instance, which is what production does.

## Real Karakeep (owner-run checklist)

Verified-unreachable here: no Karakeep cloud account for this repo. With one, on `pnpm dev` (the address field prefilled with the cloud):

1. Karakeep → Settings → API Keys → create a key.
2. **Connect Karakeep**, paste it → "Karakeep connected." and a card with the account's email.
3. A wrong key → "Karakeep didn't accept these details."

## Gotchas

- `click_button("Connect")` is the dialog's submit; the header buttons are named "Connect {name}". On the verify instance there are four, and "Connect Test site" opens the same dialog, with only a "Site address" field ([browser-sessions.md](browser-sessions.md)).
- `identify_failed` covers both a rejected key and an unreachable service; `api.log` has the reason.
