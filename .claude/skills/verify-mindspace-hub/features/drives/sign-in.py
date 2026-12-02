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
