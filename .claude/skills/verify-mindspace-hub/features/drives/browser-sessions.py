# Browser sessions: the live sign-in view (features/browser-sessions.md), the "Test site" connector against
# fake-cookie-site.ts. Run: verify.sh drive browser-sessions
TOASTS = "[...document.querySelectorAll('[data-sonner-toast]')].map(t => t.textContent).join('|')"
CARDS = "[...document.querySelectorAll('[data-slot=card]')].map(c => c.querySelector('h2').textContent + ' ' + c.querySelector('[data-slot=card-description]').textContent + ' ' + c.querySelector('[data-slot=badge]').textContent)"
STATUS = "document.querySelector('main [role=status]')?.textContent"
SITE = os.environ["MSV_COOKIE_SITE"]
VIEW = "document.querySelector('canvas[aria-label=\"Test site sign-in page\"]')"
PASSWORD = "open sesame"  # fake-cookie-site.ts


def start_sign_in():
    """Connect Test site: its address in the dialog, then the live view of the site's sign-in page."""
    click_button("Connect Test site")
    until("document.querySelector('[role=dialog] h2')?.textContent", "Connect Test site", 5)
    assert js("document.querySelector('label[for=connect-instance]').textContent") == "Site address"
    fill_input("#connect-instance", SITE)
    click_button("Connect")
    until("document.querySelector('h1')?.textContent", "Sign in to Test site", 10)
    until(STATUS, "Waiting for you to sign in", 20)
    # A frame arrived: the view is no longer blank (the fake page is white; the empty canvas is transparent).
    until(f"{VIEW}.getContext('2d').getImageData(10, 10, 1, 1).data[3]", 255, 10)


def tap(x, y):
    """A click on the streamed page at its own CSS pixels (fake-cookie-site.ts puts the fields at fixed places)."""
    left, top, w, h = js(f"(() => {{ const b = {VIEW}.getBoundingClientRect(); return [b.left, b.top, b.width, b.height] }})()")
    cx, cy = left + x * w / 1280, top + y * h / 800
    for t in ("mousePressed", "mouseReleased"):
        cdp("Input.dispatchMouseEvent", type=t, x=cx, y=cy, button="left", clickCount=1)


def keys(text):
    for ch in text:
        cdp("Input.dispatchKeyEvent", type="keyDown", key=ch, text=ch)
        cdp("Input.dispatchKeyEvent", type="keyUp", key=ch)


def enter():
    cdp("Input.dispatchKeyEvent", type="keyDown", key="Enter", code="Enter", windowsVirtualKeyCode=13)
    cdp("Input.dispatchKeyEvent", type="keyUp", key="Enter", code="Enter", windowsVirtualKeyCode=13)


email = sign_in()
color_scheme("light")
ws = psql(f"select m.workspace_id from memberships m join users u on u.id = m.user_id where u.email = '{email}'")
until("[...document.querySelectorAll('main button')].map(b => b.textContent).join('|')", "Connect Google|Connect Todoist|Connect Karakeep|Connect MCP server|Connect Test site|Connect Test API key", 15)

# Cancel: back to the list, nothing stored.
start_sign_in()
shot("sign-in-view-waiting")
click_button("Cancel")
until("document.querySelector('h1')?.textContent", "Connections", 10)
assert psql(f"select count(*) from connections where workspace_id = '{ws}'") == "0"

# Sign in through the view: click the email field, paste the address, click the password field, type it, Enter.
start_sign_in()
tap(250, 120)
cdp("Browser.grantPermissions", permissions=["clipboardReadWrite", "clipboardSanitizedWrite"])
assert js("navigator.clipboard.writeText('alice@example.com').then(() => 'ok')") == 'ok'
cdp("Input.dispatchKeyEvent", type="keyDown", key="v", code="KeyV", modifiers=2, commands=["paste"])  # Ctrl+V
cdp("Input.dispatchKeyEvent", type="keyUp", key="v", code="KeyV", modifiers=2)
tap(250, 180)
keys(PASSWORD)
time.sleep(0.5); shot("sign-in-view-typed")
enter()
until("document.querySelector('h1')?.textContent", "Connections", 15)
until(f"{TOASTS}.includes('Test site connected.')", True, 10)
until(CARDS, ["Test site alice@example.com Healthy"], 10)
shot("sign-in-connected")

# It persisted: reload, and check the row and its encrypted session.
open_app("/")
until(CARDS, ["Test site alice@example.com Healthy"], 15)
assert psql(f"""select c.status, c.settings->>'baseUrl', c.external_account_id, position(convert_to('sid-alice', 'UTF8') in decode(cr.ciphertext, 'base64')) = 0
  from connections c join credentials cr on cr.connection_id = c.id where c.workspace_id = '{ws}'""") == f"active|{SITE}|{SITE} alice|t"

# "Sign in for me" with an account that asks for a code: the view takes over, the person types the code there.
start_sign_in()
assert js("document.querySelector('#sign-in-password').type") == "password"
fill_input("#sign-in-email", "carol@example.com")
fill_input("#sign-in-password", PASSWORD)
click_button("Sign in for me")
until(STATUS, "Test site needs more from you. Finish signing in on the page below.", 20)
time.sleep(0.5); shot("sign-in-for-me-needs-code")
tap(250, 120)
keys("424242")  # fake-cookie-site.ts's MFA code
enter()
until(CARDS, ["Test site alice@example.com Healthy", "Test site carol@example.com Healthy"], 20)
shot("sign-in-mfa-connected")
print("browser-sessions: PASS")
