# MCP proxy and MCP authorization (features/mcp-proxy.md), against fake-upstream.ts's MCP server.
# Run: verify.sh drive mcp-proxy (or drive --prod mcp-proxy: through Caddy, over https)
import json, ssl, urllib.error, urllib.request, zlib

CA = os.environ.get("MSV_CACERT") or None
TLS = ssl.create_default_context(cafile=CA) if CA else None

TOASTS = "[...document.querySelectorAll('[data-sonner-toast]')].map(t => t.textContent).join('|')"
CARDS = "[...document.querySelectorAll('[data-slot=card]')].map(c => c.querySelector('h2').textContent + ' ' + c.querySelector('[data-slot=card-description]').textContent + ' ' + c.querySelector('[data-slot=badge]').textContent)"
MCP = os.environ["MSV_UPSTREAM"] + "/mcp"


def request(conn, token, body, session=None, **extra):
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json", "Accept": "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18", **extra}
    if session:
        headers["Mcp-Session-Id"] = session
    return urllib.request.Request(f"{API}/mcp/{conn}", data=json.dumps(body).encode(), headers=headers, method="POST")


def mcp(conn, token, body, session=None):
    """An MCP client's POST through the proxy: (status, headers, body text)."""
    try:
        with urllib.request.urlopen(request(conn, token, body, session), context=TLS) as r:
            return r.status, r.headers, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read().decode()


def stream(conn, token, body, session):
    """A POST answered with server-sent events, read as they arrive, accepting gzip as an MCP client's fetch does
    (Caddy compresses): (seconds until the first event, the first event, the rest)."""
    started = time.time()
    with urllib.request.urlopen(request(conn, token, body, session, **{"Accept-Encoding": "gzip"}), context=TLS) as r:
        z = zlib.decompressobj(16 + zlib.MAX_WBITS) if r.headers.get("Content-Encoding") == "gzip" else None
        first = ""
        while "\n\n" not in first:
            chunk = r.read1(65536)
            if not chunk:
                break
            first += (z.decompress(chunk) if z else chunk).decode()
        first_at = time.time() - started
        rest = r.read()
        return first_at, first, ((z.decompress(rest) + z.flush()) if z else rest).decode()


email = sign_in()
color_scheme("light")
ws = psql(f"select m.workspace_id from memberships m join users u on u.id = m.user_id where u.email = '{email}'")

# The dialog asks for the server's address only: the person signs in at the server's own page next.
click_button("Connect MCP server")
until("document.querySelector('[role=dialog] h2')?.textContent", "Connect MCP server", 5)
assert js("document.querySelector('label[for=connect-instance]').textContent") == "MCP server address"
assert js("document.querySelector('#connect-instance').placeholder") == "https://mcp.example.com/mcp"
assert js("document.querySelectorAll('[role=dialog] input').length") == 1

# A private address is refused on its field; so is a server that doesn't offer MCP sign-in.
fill_input("#connect-instance", "https://169.254.169.254/mcp")
click_button("Connect")
until("document.querySelector('#connect-instance-error')?.textContent", "Mindspace Hub can't reach that address. Use the service's public https address.", 10)
fill_input("#connect-instance", os.environ["MSV_UPSTREAM"] + "/karakeep")
click_button("Connect")
until("document.querySelector('#connect-instance-error')?.textContent ?? ''", "Mindspace Hub couldn't sign in to an MCP server at that address. Check it's the server's MCP address, which supports sign-in.", 10)
time.sleep(0.3); shot("mcp-not-an-mcp-server")
assert psql(f"select count(*) from oauth_clients where workspace_id = '{ws}'") == "0"

# The MCP server's address: discovery and registration happen, and the browser goes to its consent page.
fill_input("#connect-instance", MCP)
click_button("Connect")
until("document.querySelector('h1')?.textContent", "Sign in to fake MCP", 15)
assert js("document.querySelector('#scopes').textContent") == "tools"
q = js("Object.fromEntries(new URLSearchParams(location.search))")
assert q["resource"] == MCP and q["code_challenge_method"] == "S256" and q["client_id"].startswith("dcr-"), q
shot("mcp-consent")
fill_input("#account", "ada@example.com")
click_button("Allow")
until(f"{TOASTS}.includes('MCP server connected.')", True, 15)
until(CARDS, ["MCP server Fake MCP Healthy"], 15)
shot("mcp-connected")
conn, base_url = psql(f"select id, settings->>'baseUrl' from connections where workspace_id = '{ws}' and connector_id = 'remote-mcp'").split("|")
assert base_url == MCP, base_url
assert psql(f"select count(*), bool_and(client_id like 'dcr-%') from oauth_clients where workspace_id = '{ws}'") == "1|t"
assert psql(f"select position(convert_to('mat-', 'UTF8') in decode(ciphertext, 'base64')) from credentials where connection_id = '{conn}'") == "0"

# A token for agents, with the MCP scope, from the API tokens page.
open_app("/tokens")
until("document.querySelector('h1')?.textContent", "API tokens", 15)
click_button("Create token")
until("document.querySelectorAll('[role=dialog] [role=checkbox]').length > 0", True, 10)
fill_input("#token-name", "MCP agent")
click_button("Use the MCP server’s tools (remote-mcp:mcp)", role="checkbox")
click_button("Create token")
until("document.querySelector('#token-secret')?.value.startsWith('msh_') ?? false", True, 10)
token = js("document.querySelector('#token-secret').value")
shot("mcp-token")

# The agent speaks MCP through /mcp/<connection>: initialize, then tools/list in the session it got back.
status, headers, body = mcp(conn, token, {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "drive", "version": "1"}}})
assert status == 200 and json.loads(body)["result"]["serverInfo"]["name"] == "fake-mcp", (status, body)
session = headers["Mcp-Session-Id"]
assert session, headers
status, _, body = mcp(conn, token, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, session)
assert status == 200 and [t["name"] for t in json.loads(body)["result"]["tools"]] == ["whoami", "echo", "slow"], (status, body)
status, headers, body = mcp(conn, token, {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "whoami", "arguments": {}}}, session)
assert status == 200 and headers["Content-Type"] == "text/event-stream" and '"text":"ada@example.com"' in body, (status, body)
print("tools/call whoami:", body.strip())
# A long-running tool's progress event arrives as it is sent, a second before the result: nothing buffers the stream.
first_at, first, rest = stream(conn, token, {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "slow", "arguments": {}}}, session)
assert "notifications/progress" in first and first_at < 0.8 and '"id":4' in rest, (first_at, first, rest)
print(f"tools/call slow: progress after {first_at:.2f}s, then the result")
assert psql(f"select count(*) from audit_log where connection_id = '{conn}' and action = 'remote-mcp.mcp' and status = 200") == "4"
print("mcp-proxy: PASS")
