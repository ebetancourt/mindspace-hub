# API tokens (features/api-tokens.md). Run: verify.sh drive api-tokens
import json, re, urllib.error, urllib.request

def gateway(token):
    """An app calling a gateway route with the token: (status, body)."""
    req = urllib.request.Request(f"{API}/v1/google/00000000-0000-4000-8000-000000000001/gmail/messages", headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, json.load(e)

def status_of(name):
    return js(f"[...document.querySelectorAll('tbody tr')].find(r => r.cells[0].textContent === {json.dumps(name)})?.querySelector('[data-slot=badge]').textContent")

email = sign_in()
open_app("/tokens")
until("document.querySelector('h1')?.textContent", "API tokens", 15)
assert js("document.querySelector('nav[aria-label=Main] a[aria-current=page]').textContent") == "API tokens"
until("document.querySelector('[data-slot=empty-title]')?.textContent", "No API tokens yet", 15)
shot("tokens-empty")

# Create: the scope picker is built from GET /v1/connectors.
click_button("Create token")
until("document.querySelector('[role=dialog] h2')?.textContent", "Create token", 5)
until("document.querySelectorAll('[role=dialog] [role=checkbox]').length", 15, 10)  # every catalogue scope: Google 8, Todoist 3, Karakeep 1, MCP server 1, Test API key 2
assert js("document.querySelector('[role=dialog] button[type=submit]').disabled") is True  # no scope yet
fill_input("#token-name", "Drive bot")
click_button("Read Gmail messages and labels (gmail:read)", role="checkbox")
until("document.querySelector('[role=dialog] button[type=submit]').disabled", False, 5)
assert js("document.querySelector('#token-expires').value") == "90"
for scheme in ("light", "dark"):
    color_scheme(scheme); shot(f"tokens-create-{scheme}")
color_scheme("light")
click_button("Create token")

# The secret, once.
until("document.querySelector('#token-secret')?.value.startsWith('msh_') ?? false", True, 10)
secret = js("document.querySelector('#token-secret').value")
assert re.fullmatch(r"msh_[0-9a-f]{32}_[\w-]{43}", secret), secret
cdp("Browser.grantPermissions", permissions=["clipboardReadWrite", "clipboardSanitizedWrite"])
click_button("Copy token")
until("document.querySelector('[role=dialog] [data-slot=field-description]')?.textContent", "Copied.", 5)
assert js("navigator.clipboard.readText()") == secret
shot("tokens-secret")
click_button("Done")
until("!!document.querySelector('[role=dialog]')", False, 5)
until("document.querySelectorAll('tbody tr').length", 1, 10)
assert status_of("Drive bot") == "Active"
assert secret not in js("document.body.innerText")  # shown once: gone with the dialog

# Use it: past auth to the connection lookup (no such connection here: 404, not 401).
assert gateway(secret) == (404, {"error": "not_found"}), gateway(secret)
assert gateway(secret[:-1] + ("A" if secret[-1] != "A" else "B"))[0] == 401
open_app("/tokens")
until("document.querySelector('tbody tr')?.cells[3].textContent !== 'Never'", True, 10)  # last used
shot("tokens-used")

# Revoke, after confirming.
click_button("Revoke token Drive bot")
until("document.querySelector('[role=alertdialog] h2')?.textContent", "Revoke Drive bot?", 5)
shot("tokens-revoke-confirm")
click_button("Revoke token")
until(f"[...document.querySelectorAll('tbody tr')].find(r => r.cells[0].textContent === 'Drive bot')?.querySelector('[data-slot=badge]').textContent", "Revoked", 10)
assert js("[...document.querySelectorAll('button')].some(b => b.getAttribute('aria-label') === 'Revoke token Drive bot')") is False
assert gateway(secret) == (401, {"error": "unauthenticated"})
shot("tokens-revoked")
print("EMAIL", email); print("api tokens: PASS")
