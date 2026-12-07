# The v0 journey end to end (features/e2e-journey.md): sign up, connect Google, make a token, call the API with it.
# Run: verify.sh drive e2e-journey (a verify instance), or verify.sh drive --prod e2e-journey (the production images
# behind Caddy over https, after prod-up). Over https, the API call trusts Caddy's CA only, and the web app's CSP
# must block nothing: every violation is recorded and fails the drive.
import ssl, urllib.error, urllib.request

CA = os.environ.get("MSV_CACERT") or None
P = "prod-" if WEB.startswith("https:") else ""  # screenshot prefix, so the two targets' shots don't overwrite
TLS = ssl.create_default_context(cafile=CA) if CA else None
KEY = f"csp-{int(time.time() * 1000)}"  # this run's: the tab's sessionStorage outlives a drive
CSP = f"JSON.parse(sessionStorage['{KEY}'] || '[]')"
cdp("Page.enable")
cdp("Page.addScriptToEvaluateOnNewDocument", source="document.addEventListener('securitypolicyviolation', (e) => "
    f"sessionStorage['{KEY}'] = JSON.stringify([...{CSP}, `${{e.effectiveDirective}} ${{e.blockedURI}}`]))")


def call(path, token):
    """An app calling the API with a bearer token, as any HTTP client would: (status, headers, body)."""
    req = urllib.request.Request(API + path, headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req, context=TLS) as r:
            return r.status, r.headers, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, e.headers, json.load(e)


# 1. Sign up (the form), which lands on Connections.
email = sign_in()
color_scheme("light")
assert js("location.protocol") == WEB.split(":")[0] + ":"
if WEB.startswith("https:"):
    assert js("document.cookie").count("__Host-msh_csrf=") == 1, js("document.cookie")  # Secure, host-only; the session cookie is HttpOnly
shot(P + "journey-signed-in")

# 2. Connect Google through the fake provider's consent page and back to the hub.
until("document.querySelectorAll('main button').length > 0", True, 15)
click_button("Connect Google")
until("document.querySelector('h1')?.textContent", "Sign in to fake google", 15)
fill_input("#account", "journey@example.com")
click_button("Allow")
until("[...document.querySelectorAll('[data-sonner-toast]')].some(t => t.textContent.includes('Google connected.'))", True, 15)
assert js("location.origin") == WEB, js("location.origin")
shot(P + "journey-connected")
conn = js("fetch('/v1/connections').then((r) => r.json()).then((b) => b.connections.find((c) => c.connectorId === 'google').id)")

# 3. A token that can read Gmail, made on the API tokens page; its secret is shown once.
open_app("/tokens")
until("document.querySelector('h1')?.textContent", "API tokens", 15)
click_button("Create token")
until("document.querySelectorAll('[role=dialog] [role=checkbox]').length > 0", True, 10)
fill_input("#token-name", "Journey agent")
click_button("Read Gmail messages and labels (gmail:read)", role="checkbox")
click_button("Create token")
until("document.querySelector('#token-secret')?.value.startsWith('msh_') ?? false", True, 10)
secret = js("document.querySelector('#token-secret').value")
shot(P + "journey-token")
click_button("Done")

# 4. Call: the gateway signs the upstream request; the app sees the provider's data and never the credential.
status, headers, body = call(f"/v1/google/{conn}/gmail/messages", secret)
assert status == 200, (status, body)
assert body["messages"], body
assert headers.get("x-content-type-options") == "nosniff", headers
if WEB.startswith("https:"):
    assert headers.get("strict-transport-security") == "max-age=31536000", headers
assert call(f"/v1/google/{conn}/gmail/messages", secret[:-1] + ("A" if secret[-1] != "A" else "B"))[0] == 401
print("CALL", status, json.dumps(body)[:200])

# Side effects: the connection's credential is encrypted, and the call is in the audit log (no payload).
ws = psql(f"select m.workspace_id from memberships m join users u on u.id = m.user_id where u.email = '{email}'")
assert psql(f"select count(*) from credentials where connection_id = '{conn}' and position(convert_to('at-', 'UTF8') in decode(ciphertext, 'base64')) = 0") == "1"
assert psql(f"select action || ':' || status from audit_log where workspace_id = '{ws}' and connection_id = '{conn}'") == "google.listMessages:200", \
    psql(f"select * from audit_log where workspace_id = '{ws}'")

# Back in the app, the token shows as used. Nothing the app loaded was blocked by its CSP.
open_app("/tokens")
until("document.querySelector('tbody tr')?.cells[3].textContent !== 'Never'", True, 10)
shot(P + "journey-token-used")
assert js(CSP) == [], js(CSP)
print("EMAIL", email); print("e2e journey: PASS")
