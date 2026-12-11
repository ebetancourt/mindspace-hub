# API-key connect (features/connect-api-key.md), Karakeep against fake-upstream.ts. Run: verify.sh drive connect-api-key
TOASTS = "[...document.querySelectorAll('[data-sonner-toast]')].map(t => t.textContent).join('|')"
CARDS = "[...document.querySelectorAll('[data-slot=card]')].map(c => c.querySelector('h2').textContent + ' ' + c.querySelector('[data-slot=card-description]').textContent + ' ' + c.querySelector('[data-slot=badge]').textContent)"

email = sign_in()
color_scheme("light")
ws = psql(f"select m.workspace_id from memberships m join users u on u.id = m.user_id where u.email = '{email}'")
until("[...document.querySelectorAll('main button')].map(b => b.textContent).join('|')", "Connect Google|Connect Todoist|Connect Karakeep|Connect MCP server|Connect Test site|Connect Test API key", 15)

# The dialog renders the catalogue's fields.
click_button("Connect Karakeep")
until("document.querySelector('[role=dialog] h2')?.textContent", "Connect Karakeep", 5)
assert js("document.querySelector('label[for=connect-instance]').textContent") == "Karakeep address"
assert js("document.querySelector('#connect-instance').value") == "https://cloud.karakeep.com"   # prefilled: the hosted cloud
assert js("document.querySelector('#connect-instance').type") == "url"
assert js("document.querySelector('label[for=connect-apiKey]').textContent") == "API key"
assert js("document.querySelector('#connect-apiKey-help').textContent") == "In Karakeep: Settings → API Keys"
assert js("document.querySelector('#connect-apiKey').type") == "password"

# A private address: refused on its field (only loopback is on the verify instance's dev allowlist).
fill_input("#connect-instance", "https://169.254.169.254")
fill_input("#connect-apiKey", "kk-ada")
click_button("Connect")
until("document.querySelector('#connect-instance-error')?.textContent", "Mindspace Hub can't reach that address. Use the service's public https address.", 10)
time.sleep(0.3); shot("instance-private-refused")
fill_input("#connect-instance", os.environ["MSV_UPSTREAM"] + "/karakeep")   # the fake Karakeep, on loopback

# Empty key: the server's field error, on the field.
fill_input("#connect-apiKey", "")
click_button("Connect")
until("document.querySelector('#connect-apiKey-error')?.textContent", "Enter your API key", 10)
assert js("document.querySelector('#connect-apiKey').getAttribute('aria-invalid')") == "true"
time.sleep(0.3); shot("api-key-field-error")

# A key Karakeep rejects: a message for the form, nothing stored.
fill_input("#connect-apiKey", "not-a-karakeep-key")
click_button("Connect")
until("document.querySelector('[role=dialog] [role=alert]')?.textContent", "Karakeep didn't accept these details. Check them and try again.", 10)
shot("api-key-rejected")
assert psql(f"select count(*) from connections where workspace_id = '{ws}'") == "0"

# A good key: the dialog closes, a toast, a card, and an encrypted credential.
fill_input("#connect-apiKey", "kk-ada")
click_button("Connect")
until("document.querySelectorAll('[role=dialog]').length", 0, 10)
until(f"{TOASTS}.includes('Karakeep connected.')", True, 10)
until(CARDS, ["Karakeep ada@karakeep.example Healthy"], 10)
shot("api-key-connected")

# The same account again with a new key: still one card. Another account: a second card.
click_button("Connect Karakeep"); until("!!document.querySelector('#connect-apiKey')", True, 5)
fill_input("#connect-instance", os.environ["MSV_UPSTREAM"] + "/karakeep"); fill_input("#connect-apiKey", "kk-ada.2"); click_button("Connect")
until("document.querySelectorAll('[role=dialog]').length", 0, 10)
click_button("Connect Karakeep"); until("!!document.querySelector('#connect-apiKey')", True, 5)
fill_input("#connect-instance", os.environ["MSV_UPSTREAM"] + "/karakeep"); fill_input("#connect-apiKey", "kk-bob"); click_button("Connect")
until(CARDS, ["Karakeep ada@karakeep.example Healthy", "Karakeep bob@karakeep.example Healthy"], 10)
assert psql(f"""select count(*), bool_and(position(convert_to('kk-', 'UTF8') in decode(cr.ciphertext, 'base64')) = 0), bool_and(cr.expires_at is null)
  from connections c join credentials cr on cr.connection_id = c.id where c.workspace_id = '{ws}'""") == "2|t|t"

# Reconnect on an API-key card opens the same form; the same account's key fixes that row.
psql(f"update connections set status = 'needs_reconnect' where workspace_id = '{ws}' and display_name = 'bob@karakeep.example'")
open_app("/")
until("document.querySelector('[role=status]')?.textContent", "Karakeep (bob@karakeep.example) needs reconnectingSync is paused until you reconnect.", 15)
click_button("Reconnect Karakeep")
until("document.querySelector('[role=dialog] h2')?.textContent", "Connect Karakeep", 5)
fill_input("#connect-instance", os.environ["MSV_UPSTREAM"] + "/karakeep"); fill_input("#connect-apiKey", "kk-bob.2"); click_button("Connect")
until(CARDS, ["Karakeep ada@karakeep.example Healthy", "Karakeep bob@karakeep.example Healthy"], 10)
assert psql(f"select distinct settings->>'baseUrl' from connections where workspace_id = '{ws}'") == os.environ["MSV_UPSTREAM"] + "/karakeep/api/v1"

# #24: one key sent as a query parameter, a header and HTTP Basic at once (Test API key, against the fake's /echo,
# which accepts it only if all three arrive). The form is the same one, rendered from the connector's fields.
click_button("Connect Test API key"); until("!!document.querySelector('#connect-token')", True, 5)
assert js("[...document.querySelectorAll('[role=dialog] label')].map(l => l.textContent)") == ["Echo address", "User", "Token"]
fill_input("#connect-instance", os.environ["MSV_UPSTREAM"] + "/echo"); fill_input("#connect-user", "ada"); fill_input("#connect-token", "tk-ada-secret"); click_button("Connect")
until("document.querySelectorAll('[role=dialog]').length", 0, 10)
until(f"{TOASTS}.includes('Test API key connected.')", True, 10)
until(f"({CARDS}).at(-1)", "Test API key ada Healthy", 10)
shot("key-shapes-connected")
assert psql(f"""select count(*), bool_and(position(convert_to('tk-ada', 'UTF8') in decode(cr.ciphertext, 'base64')) = 0)
  from connections c join credentials cr on cr.connection_id = c.id where c.workspace_id = '{ws}' and c.connector_id = 'test-key'""") == "1|t"
print("connect-api-key: PASS")
