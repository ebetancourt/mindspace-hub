# Account page (features/account-page.md). Run: verify.sh drive account-page
WS = "nav[aria-label=Main] span.font-medium"   # the workspace name in the sidebar
email = sign_in()
assert js(f"document.querySelector('{WS}').textContent") == "My workspace"
click_button("Account", role="link")
until("location.pathname + '|' + document.querySelector('h1')?.textContent", "/account|Account", 15)
assert js("document.querySelector('nav[aria-label=Main] a[aria-current=page]').textContent") == "Account"
assert js("[document.querySelector('#email').value, document.querySelector('#email').readOnly]") == [email, True]
assert js("[document.querySelector('#name').value, document.querySelector('#workspaceName').value]") == ["", "My workspace"]
for scheme in ("light", "dark"):
    color_scheme(scheme); shot(f"account-{scheme}")
color_scheme("light")

# Rename: the sidebar shows the new workspace name at once, and after a reload.
fill_input("#name", "Ada Lovelace")
js("document.querySelector('#workspaceName').select()")
fill_input("#workspaceName", "Analytical engine")
click_button("Save changes")
until("document.querySelector('main [role=status]')?.textContent", "Changes saved.", 10)
until(f"document.querySelector('{WS}').textContent", "Analytical engine", 5)
shot("account-saved")
open_app("/")
until(f"document.querySelector('{WS}')?.textContent", "Analytical engine", 15)
shot("connections-renamed-workspace")
open_app("/account")
until("document.querySelector('#workspaceName')?.value", "Analytical engine", 15)
assert js("document.querySelector('#name').value") == "Ada Lovelace"

# Delete: Keep account closes the dialog; confirming deletes and signs out.
click_button("Delete account")
until("document.querySelector('[role=alertdialog]')?.textContent.includes('Delete your account?')", True, 5)
until("document.querySelector('[role=alertdialog]').getAnimations({subtree: true}).length", 0, 5)   # opened, not mid-fade
shot("account-confirm-delete")
click_button("Keep account")
until("!!document.querySelector('[role=alertdialog]')", False, 5)
click_button("Delete account")
until("!!document.querySelector('[role=alertdialog]')", True, 5)
click_button("Delete account")   # the dialog's: a modal makes the page behind it inert
until("location.pathname", "/sign-up", 15)
open_app("/account"); until("location.pathname", "/sign-in", 15)   # the session is gone
shot("account-deleted")
print("EMAIL", email); print("account page: PASS")
