# Connections page (features/connections-page.md). Run: verify.sh drive connections-page
email = sign_in()   # every drive starts signed in
until("document.querySelectorAll('main button').length", 2, 15)
assert js("document.querySelector('h1').textContent") == "Connections"
assert js("document.querySelector('nav[aria-label=Main] span.truncate:last-of-type').textContent") == email
assert js("document.querySelector('header p').textContent") == "Accounts Mindspace Hub syncs for you. Connect as many accounts of each type as you need."
assert js("[...document.querySelectorAll('nav[aria-label=Main] a')].map(a => [a.textContent, a.getAttribute('href')])") == [["Connections", "/"], ["Sync activity", "/activity"], ["API tokens", "/tokens"], ["Account", "/account"]]
assert js("document.querySelector('nav[aria-label=Main] a[aria-current=page]').textContent") == "Connections"
assert js("[...document.querySelectorAll('main button')].map(b => b.textContent)") == ["Connect Google", "Connect Todoist"]
assert js("document.querySelector('[data-slot=empty-title]').textContent") == "No connections yet"
assert js("document.querySelectorAll('[data-slot=card], [role=status]').length") == 0
for scheme in ("light", "dark"):
    color_scheme(scheme); shot(f"connections-{scheme}")
click_button("Connect Google")
assert dismiss_dialog() == "Connect: not built yet (docs/build-plan.md)"
open_app("/activity")   # not built yet: still this page
until("document.querySelectorAll('main button').length", 2, 15)
assert js("document.querySelector('nav[aria-label=Main] a[aria-current=page]').textContent") == "Connections"
print("connections page: PASS")
