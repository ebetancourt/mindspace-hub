# Connections page (features/connections-page.md). Run: verify.sh drive connections-page
email = sign_in()   # every drive starts signed in
until("document.querySelectorAll('main button').length", 6, 15)  # Connect Google, Todoist, Karakeep, MCP server, Test site and Test API key
assert js("document.querySelector('h1').textContent") == "Connections"
assert js("document.querySelector('nav[aria-label=Main] span.truncate:last-of-type').textContent") == email
assert js("document.querySelector('header p').textContent") == "Accounts Mindspace Hub syncs for you. Connect as many accounts of each type as you need."
assert js("[...document.querySelectorAll('nav[aria-label=Main] a')].map(a => [a.textContent, a.getAttribute('href')])") == [["Connections", "/"], ["Sync activity", "/activity"], ["API tokens", "/tokens"], ["Account", "/account"]]
assert js("document.querySelector('nav[aria-label=Main] a[aria-current=page]').textContent") == "Connections"
assert js("[...document.querySelectorAll('main button')].map(b => b.textContent)") == ["Connect Google", "Connect Todoist", "Connect Karakeep", "Connect MCP server", "Connect Test site", "Connect Test API key"]
until("document.querySelector('[data-slot=empty-title]')?.textContent", "No connections yet", 15)
assert js("document.querySelectorAll('[data-slot=card], [role=status], [role=alert]').length") == 0
for scheme in ("light", "dark"):
    color_scheme(scheme); shot(f"connections-{scheme}")
color_scheme("light")

# Seed one connection per status, as the owner role (no connect flow builds them here; see the feature file).
ws = psql(f"select m.workspace_id from memberships m join users u on u.id = m.user_id where u.email = '{email}'")
psql(f"""insert into connections (workspace_id, connector_id, external_account_id, display_name, label, status, last_sync_at, last_error, created_at) values
  ('{ws}', 'google', 'g-1', 'ada@example.com', 'Personal', 'active', now() - interval '4 minutes', null, now() - interval '4 minutes'),
  ('{ws}', 'todoist', 't-1', 'ada@todoist.example', null, 'needs_reconnect', null, null, now() - interval '3 minutes'),
  ('{ws}', 'google', 'g-2', 'ada@work.example', 'Work', 'disabled', null, null, now() - interval '2 minutes'),
  ('{ws}', 'todoist', 't-2', 'bob@todoist.example', null, 'error', null, 'Todoist returned 500. Retrying at 14:30.', now() - interval '1 minute')""")
open_app("/")
until("document.querySelectorAll('[data-slot=card]').length", 4, 15)
assert js("[...document.querySelectorAll('[data-slot=card] h2')].map(h => h.textContent)") == ["Google · Personal", "Todoist", "Google · Work", "Todoist"]
assert js("[...document.querySelectorAll('[data-slot=card] [data-slot=badge]')].map(b => b.textContent)") == ["Healthy", "Reconnect needed", "Paused", "Sync failed"]
assert js("[...document.querySelectorAll('[data-slot=card] [data-slot=card-content]')].map(c => c.textContent)")[1:] == ["Not synced yet.", "Not synced yet.", "Todoist returned 500. Retrying at 14:30."]
assert js("document.querySelector('[data-slot=card] [data-slot=card-content]').textContent").startswith("Last synced ")
assert js("document.querySelector('[role=status]').textContent") == "Todoist (ada@todoist.example) needs reconnectingSync is paused until you reconnect."
for scheme in ("light", "dark"):
    color_scheme(scheme); shot(f"connections-rows-{scheme}")
color_scheme("light")
# Sync now (features/sync.md) on the failing card queues its streams; a paused card has no Sync now.
assert js("[...document.querySelectorAll('main button')].map(b => b.getAttribute('aria-label')).filter(l => l?.startsWith('Sync now'))") == \
    ["Sync now Google · Personal (ada@example.com)", "Sync now Todoist (bob@todoist.example)"]
click_button("Sync now Todoist (bob@todoist.example)")
until("[...document.querySelectorAll('[data-sonner-toast]')].map(t => t.textContent).join('|').includes('Sync started. Follow it on the Sync activity page.')", True, 15)

# Rename: the dialog prefills the label; saving updates the card and the row.
click_button("Rename Google · Personal (ada@example.com)")
until("document.querySelector('#connection-label')?.value", "Personal", 5)
fill_input("#connection-label", "Home")
time.sleep(0.3); shot("rename-dialog")
click_button("Save")
until("document.querySelector('[data-slot=card] h2').textContent", "Google · Home", 10)
assert psql(f"select label from connections where workspace_id = '{ws}' and external_account_id = 'g-1'") == "Home"
click_button("Rename Google · Home (ada@example.com)")
until("document.querySelector('#connection-label')?.value", "Home", 5)
fill_input("#connection-label", "")
click_button("Save")
until("document.querySelector('[data-slot=card] h2').textContent", "Google", 10)
assert psql(f"select coalesce(label, '<null>') from connections where workspace_id = '{ws}' and external_account_id = 'g-1'") == "<null>"

# Disconnect asks first: Cancel keeps it, confirming removes the card and the row.
click_button("Disconnect Todoist (bob@todoist.example)")
until("document.querySelector('[role=alertdialog] h2')?.textContent", "Disconnect Todoist (bob@todoist.example)?", 5)
time.sleep(0.3); shot("disconnect-dialog")   # after the fade-in
click_button("Cancel")
until("document.querySelectorAll('[role=alertdialog]').length", 0, 5)
assert js("document.querySelectorAll('[data-slot=card]').length") == 4
click_button("Disconnect Todoist (bob@todoist.example)")
until("!!document.querySelector('[role=alertdialog]')", True, 5)
click_button("Disconnect")
until("document.querySelectorAll('[data-slot=card]').length", 3, 10)
assert psql(f"select count(*) from connections where workspace_id = '{ws}' and external_account_id = 't-2'") == "0"
shot("after-disconnect")

# A failed write shows a banner and keeps the card: block the item routes the way a dead network would.
cdp("Network.enable")
cdp("Network.setBlockedURLs", urls=["*/v1/connections/*"])
click_button("Rename Google (ada@example.com)")
until("document.querySelector('#connection-label')?.value", "", 5)
fill_input("#connection-label", "Lost")
click_button("Save")
until("document.querySelector('[role=alert]')?.textContent", "The label was not saved. Try again.", 10)
assert js("document.querySelector('[data-slot=card] h2').textContent") == "Google"
cdp("Network.setBlockedURLs", urls=[])

# Load error: block the list request.
cdp("Network.setBlockedURLs", urls=["*/v1/connections"])
open_app("/")
until("document.querySelector('[role=alert]')?.textContent", "Connections could not be loaded. Reload the page to try again.", 15)
assert js("document.querySelectorAll('[data-slot=card], [data-slot=empty]').length") == 0
shot("connections-load-failed")
cdp("Network.setBlockedURLs", urls=[])

open_app("/no-such-page")   # an unknown path renders this page
until("document.querySelectorAll('[data-slot=card]').length", 3, 15)
assert js("document.querySelector('nav[aria-label=Main] a[aria-current=page]').textContent") == "Connections"
print("connections page: PASS")
