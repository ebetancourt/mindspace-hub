# OAuth connect and reconnect (features/connect-oauth.md), against fake-upstream.ts. Run: verify.sh drive connect-oauth
TOASTS = "[...document.querySelectorAll('[data-sonner-toast]')].map(t => t.textContent).join('|')"
CARDS = "[...document.querySelectorAll('[data-slot=card]')].map(c => c.querySelector('h2').textContent + ' ' + c.querySelector('[data-slot=card-description]').textContent + ' ' + c.querySelector('[data-slot=badge]').textContent)"


def consent(button, account, decision="Allow"):
    """Click a Connect/Reconnect button, pick the account on the fake upstream's consent page, and answer."""
    click_button(button)
    until("document.querySelector('#account') ? location.port : ''", os.environ["MSV_UPSTREAM"].rsplit(":", 1)[1], 15)
    fill_input("#account", account)
    click_button(decision)
    until("location.origin + location.pathname + location.search", WEB + "/", 15)   # back home, query dropped


email = sign_in()
color_scheme("light")
ws = psql(f"select m.workspace_id from memberships m join users u on u.id = m.user_id where u.email = '{email}'")
until("document.querySelectorAll('main button').length", 6, 15)  # Connect Google, Todoist, Karakeep, MCP server, Test site and Test API key

click_button("Connect Google")
until("document.querySelector('h1')?.textContent", "Sign in to fake google", 15)
assert "https://www.googleapis.com/auth/gmail.modify" in js("document.querySelector('#scopes').textContent")
shot("fake-consent")
fill_input("#account", "ada@example.com")
click_button("Allow")
until(f"{TOASTS}.includes('Google connected.')", True, 15)
until(CARDS, ["Google ada@example.com Healthy"], 15)
assert js("location.search") == ""
shot("connected-google")

consent("Connect Google", "bob@example.com")   # a second Google account: a new card
until(CARDS, ["Google ada@example.com Healthy", "Google bob@example.com Healthy"], 15)

# Reconnect: the first account's refresh token died; reconnecting the same account fixes that row.
psql(f"update connections set status = 'needs_reconnect', last_error = 'refresh token rejected (invalid_grant): connect the account again' where workspace_id = '{ws}' and display_name = 'ada@example.com'")
open_app("/")
until("document.querySelector('[role=status]')?.textContent", "Google (ada@example.com) needs reconnectingSync is paused until you reconnect.", 15)
shot("needs-reconnect")
consent("Reconnect Google", "ada@example.com")
until(CARDS, ["Google ada@example.com Healthy", "Google bob@example.com Healthy"], 15)
assert js("document.querySelectorAll('[role=status]').length") == 0
assert psql(f"select count(*), count(*) filter (where status = 'active') from connections where workspace_id = '{ws}'") == "2|2"

# Deny at the provider: nothing is stored, and a toast says so.
consent("Connect Todoist", "ada@todoist.example", "Deny")
until(f"{TOASTS}.includes('The connection was cancelled.')", True, 15)
shot("connect-denied")
assert js("document.querySelectorAll('[data-slot=card]').length") == 2

consent("Connect Todoist", "ada@todoist.example")
until(f"{TOASTS}.includes('Todoist connected.')", True, 15)
until(f"{CARDS}.length", 3, 15)
shot("connected-three")

# Side effects: one encrypted credential per connection; Google's expires and refreshes, Todoist's doesn't.
assert psql(f"""select c.connector_id || ':' || c.display_name || ':' || (cr.expires_at is not null) || ':' || (position(convert_to('at-', 'UTF8') in decode(cr.ciphertext, 'base64')) = 0)
  from connections c join credentials cr on cr.connection_id = c.id where c.workspace_id = '{ws}' order by c.created_at""").split("\n") == [
    "google:ada@example.com:true:true", "google:bob@example.com:true:true", "todoist:ada@todoist.example:false:true"]
# The callback's other outcomes map to toasts too (the server side is in connect.test.ts).
for reason, text in [("state", "That connect link expired or was already used. Try again."),
                     ("no_refresh_token", "The provider did not allow offline access. Try again and approve every permission."),
                     ("server", "The account could not be connected. Try again.")]:
    open_app(f"/?connect_error={reason}")
    until(f"{TOASTS}.includes({json.dumps(text)})", True, 15)
    until("location.search", "", 5)
print("connect-oauth: PASS")
