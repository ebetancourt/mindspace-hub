# API-key connect

Connectors whose auth is `apiKey(...)` connect with a form instead of a redirect (#10). The first is **Karakeep** (its hosted cloud, `https://cloud.karakeep.com/api/v1`): one field, `apiKey`, sent upstream as `Authorization: Bearer {apiKey}`, and `identify()` is `GET /users/me` (`id`, then `email` or `name` as the display name). Self-hosted Karakeep waits for per-connection instance URLs (#15).

## Sub-features

- **API:** `POST /v1/connections {connectorId, fields}` (session cookie + CSRF), for an `api_key` connector:
  - `fields` is checked against the connector's zod schema (unknown keys dropped, Karakeep's key trimmed). Bad fields: **400** `{error: 'invalid_fields', fields: {<name>: <message>}}`, e.g. `{apiKey: 'Enter your API key'}` (blank) or `{apiKey: 'That key is too long'}` (over 512 characters). Nothing is sent upstream.
  - Then `identify()` runs with the fields through a signed ctx. If the service rejects them, can't be reached, or answers with no account id: **400** `identify_failed`, logged as `identify failed` in `api.log`. Nothing is stored.
  - Then the same upsert as OAuth (on `(workspace, connector, external_account_id)`) and the fields stored encrypted as the credential (no expiry): **201** `{connection}`. The same account again, even with another key, updates its row and its key; another account adds a row.
  - The 20-a-minute per-user connect limit (429 `rate_limited`) counts these too, after the field check.
- **Catalogue:** `GET /v1/connectors` gives the form as JSON Schema in `auth.fields`; Karakeep's `apiKey` has `title` "API key" and `description` "In Karakeep: Settings → API Keys".
- **Web:** **Connect Karakeep** opens a dialog "Connect Karakeep" with one password input per field (`#connect-<name>`, label from `title`, help from `description`, `#connect-<name>-help`), **Cancel** and **Connect**. The form doesn't validate in the browser: the server's field errors show under each field (`#connect-<name>-error`, `aria-invalid`), and `identify_failed` shows a `role=alert` banner in the dialog: "Karakeep didn't accept these details. Check them and try again." Success closes the dialog, toasts "Karakeep connected." and refetches the list. **Reconnect Karakeep** on a card opens the same dialog.

## How to get to it (user POV)

Sign in, click **Connect Karakeep**, paste a key from Karakeep's Settings → API Keys, click **Connect**.

## Driving it with verify.sh

`verify.sh up` points Karakeep at the fake upstream (`fake-upstream.ts`, `MINDSPACE_KARAKEEP_BASE_URL=$MSV_UPSTREAM/karakeep/api/v1`). There a key `kk-<account>` is valid and anything else gets 401; whatever follows a dot is ignored, so `kk-ada.2` is a second key for ada. `kk-noid` answers 200 with no `id`. The account becomes `<account>@karakeep.example`.

```sh
.claude/skills/verify-mindspace-hub/verify.sh drive connect-api-key
.claude/skills/verify-mindspace-hub/verify.sh bru connect-api-key
```

The drive is [drives/connect-api-key.py](drives/connect-api-key.py). It checks the dialog's field (label, help, password input), submits it empty (field error, `aria-invalid`), with a rejected key (banner, no row), then `kk-ada` (dialog closes, toast, card). It connects `kk-ada.2` (still one card) and `kk-bob` (two), checks Postgres (two connections, one encrypted credential each, no key readable, no expiry), and reconnects a `needs_reconnect` card through the dialog. Screenshots: `api-key-field-error.png`, `api-key-rejected.png`, `api-key-connected.png`.

`bruno/connect-api-key/` signs up, gets `invalid_fields` for a blank key and `identify_failed` for a rejected one, connects (201, then the row and its encrypted credential in Postgres), connects a new key for the same account (same id, one row) and a key for another account (two rows). `apps/server/src/routes/connect.test.ts` (`API key (Karakeep)`) proves the same against the in-process fake, plus unknown fields dropped and the newest key kept.

## Real Karakeep (owner-run checklist)

Verified-unreachable here: no Karakeep cloud account for this repo. With one, on `pnpm dev` with no `MINDSPACE_KARAKEEP_BASE_URL`:

1. Karakeep → Settings → API Keys → create a key.
2. **Connect Karakeep**, paste it → "Karakeep connected." and a card with the account's email.
3. A wrong key → "Karakeep didn't accept these details."

## Gotchas

- `click_button("Connect")` is the dialog's submit; the header buttons are named "Connect {name}".
- `identify_failed` covers both a rejected key and an unreachable service; `api.log` has the reason.
