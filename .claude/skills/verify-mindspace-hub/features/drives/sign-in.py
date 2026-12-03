# Sign-in (features/sign-in.md). Run: verify.sh drive sign-in
cdp("Network.clearBrowserCookies")
open_app("/activity")                       # signed out: redirected
until("location.pathname", "/sign-in", 15)
wait_for_element("#email", 15)
assert js("document.querySelector('h1').textContent") == "Sign in to Mindspace Hub"
assert js("!!document.querySelector('a[href=\"/v1/auth/google\"]')") is False  # no Google client here
for scheme in ("light", "dark"):
    color_scheme(scheme); shot(f"sign-in-{scheme}")
color_scheme("light")
# An email the browser accepts but the API rejects (400) says what to fix (#35).
open_app("/sign-up"); wait_for_element("#email", 15)
assert js("document.querySelector('#password').maxLength") == 256
fill_input("#email", "me@localhost"); fill_input("#password", PASSWORD)
assert js("document.querySelector('form').checkValidity()") is True
click_button("Create account")
until("document.querySelector('[role=alert]')?.textContent", "Enter a full email address, like name@example.com, and a password of 8 to 256 characters.", 10)
shot("sign-up-invalid-email")
open_app("/sign-in")                        # leave /sign-up, so sign_in() loads it fresh
email = sign_in()                           # sign-up form -> Connections
assert js("document.querySelector('nav[aria-label=Main] span.truncate:last-of-type').textContent") == email
shot("signed-up-connections")
open_app("/")                               # reload: still signed in
until("document.querySelector('nav[aria-label=Main] span.truncate:last-of-type')?.textContent", email, 15)
click_button("Sign out")
until("location.pathname", "/sign-in", 15)
open_app("/"); until("location.pathname", "/sign-in", 15)
shot("signed-out")
wait_for_element("#email", 15)
fill_input("#email", email); fill_input("#password", "not the password")
click_button("Sign in")
until("document.querySelector('[role=alert]')?.textContent", "That email and password don't match.", 10)
shot("wrong-password")
fill_input("#password", PASSWORD)
click_button("Sign in")
until("location.pathname + '|' + document.querySelector('h1')?.textContent", "/|Connections", 15)
open_app("/sign-in"); until("location.pathname", "/", 15)   # signed in: sent home
print("EMAIL", email); print("sign-in: PASS")
