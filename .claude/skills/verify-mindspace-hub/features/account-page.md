# Account page

A signed-in person sees their name, email and workspace name, renames themselves or the workspace, and deletes their account. Sign-out is the AppShell's button ([sign-in.md](sign-in.md)).

## Sub-features

- **Routes** (in the OpenAPI spec and the generated client, tag `Auth`; cookie session plus the CSRF header, like every state-changing cookie request):
  - `PATCH /v1/me` `{name?, workspaceName?}`: **200** with the new `{user, workspace}`. Both are trimmed and at most 100 characters. An empty `name` clears it (`null`); a blank `workspaceName` is **400**. Only the fields sent change. **401** `unauthenticated` signed out, **403** `csrf` without the header.
  - `DELETE /v1/me` `{confirm: true}`: **204**, clears the session cookie. Deletes the user (their memberships and sessions cascade) and every workspace no one else belongs to, whose tenant rows (connections, credentials, tokens, sync, records, audit log) cascade. The connections' sync schedulers stay in Redis until each one's next job, which the worker refuses and then drops the scheduler ([sync.md](sync.md)). A missing or false `confirm` is **400**.
  - Any member may rename the workspace: v0 has one owner per workspace, and roles come with #27.
- **Web** `/account` (the `AccountPage` template inside the AppShell, Account current):
  - the `h1` "Account", a **Profile and workspace** card with Name (`#name`), Email (`#email`, read-only, "You sign in with this email. It can't be changed yet.") and Workspace name (`#workspaceName`, required), and **Save changes**
  - saving shows a `role=status` banner "Changes saved." and updates the sidebar's workspace name at once; a failure shows the `role=alert` banner "Your changes weren't saved. Try again."
  - a **Delete account** card: its button opens an alert dialog "Delete your account?" naming the email and workspace, with **Keep account** and **Delete account**. Confirming deletes and loads `/sign-up`; a failure shows "Your account wasn't deleted. Try again."
- **AppShell sidebar:** the workspace name (`nav[aria-label=Main] span.font-medium`) above the signed-in email, on every signed-in page.

## How to get to it (user POV)

Sign in, then **Account** in the sidebar.

## Driving it with verify.sh

HTTP: `verify.sh bru me` runs `bruno/me/` in order: get a csrf token, sign up a fresh account, rename it, `GET /v1/me` shows the new names, a blank workspace name (400), delete without `confirm` (400), delete without the CSRF header (403), delete (204), `GET /v1/me` with the dead session (401). It should report 9 requests and 9 tests passing.

Web: the full drive. It signs up, opens Account from the sidebar, checks the fields and both themes, renames the user and workspace and sees the new name in the sidebar (also after a reload and on Connections), opens and cancels the delete dialog, then deletes and lands signed out.

```sh
.claude/skills/verify-mindspace-hub/verify.sh drive account-page
```

The drive is [drives/account-page.py](drives/account-page.py). The proof is `account page: PASS` with `account-light.png`, `account-dark.png`, `account-saved.png`, `connections-renamed-workspace.png`, `account-confirm-delete.png` and `account-deleted.png`.

Side effects: the drive's and Bruno's users are gone and no workspace is left without a member.

```sh
eval "$(.claude/skills/verify-mindspace-hub/verify.sh env)"   # from the repo root
docker compose -p "${MSV_PROJECT:?}" exec -T postgres psql -U mindspace -d mindspace \
  -c "select count(*) from users where email='<EMAIL>'" \
  -c "select count(*) from workspaces w where not exists (select 1 from memberships m where m.workspace_id=w.id)"
```

Expect 0 and 0. `auth.test.ts` proves the cascade into tenant rows (a connection) under RLS, and that a workspace with another member survives; the verify instance has no way to create either yet (#7, #27).

## Gotchas

- Bruno's cookie jar sends the cookies the server set, whatever the request's `Cookie` header says, so the CSRF header must echo the jar's token. `bruno/me/01` captures it when the server sets one and otherwise keeps the `csrf` var the auth folder captured. Folders run alphabetically, so `me` runs after `auth`.
- The page has two buttons named "Delete account". With the dialog open, the page behind it is inert, so `click_button("Delete account")` clicks the dialog's (`click_button` skips ignored accessibility nodes).
- `click_button(name, role="link")` follows a sidebar link.
