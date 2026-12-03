# Background sync and the Sync activity page (features/sync.md), against fake-upstream.ts and the
# instance's real worker. Run: verify.sh drive sync
import subprocess

CARDS = "[...document.querySelectorAll('main [data-slot=card]')].map(c => c.querySelector('h2').textContent + ' ' + c.querySelector('[data-slot=card-action] [data-slot=badge]').textContent)"


def rows(name):
    """The run table of one connection's card, as 'Data Status Records' strings."""
    return js(f"""[...document.querySelectorAll('table[aria-label="Recent syncs of {name}"] tbody tr')]
      .map(r => [...r.cells].slice(0, 3).map(c => c.textContent).join(' '))""")


def wait_sql(sql, want, timeout=30):
    """Poll the verify Postgres (owner role) until the query returns `want`: the worker runs in the background."""
    deadline = time.time() + timeout
    while (got := psql(sql)) != want:
        assert time.time() < deadline, f"{sql!r}: want {want!r}, got {got!r}"
        time.sleep(0.5)


def schedulers():
    """The sync queue's job schedulers in this instance's Redis (BullMQ keeps their ids in bull:sync:repeat)."""
    out = subprocess.run(["docker", "exec", f"{os.environ['MSV_PROJECT']}-redis-1", "redis-cli", "ZRANGE", "bull:sync:repeat", "0", "-1"],
                         check=True, capture_output=True, text=True).stdout.split()
    return sorted(out)


def consent(button, account):
    """Connect through the fake upstream's consent page, and come back to Connections."""
    click_button(button)
    until("document.querySelector('#account') ? location.port : ''", os.environ["MSV_UPSTREAM"].rsplit(":", 1)[1], 15)
    fill_input("#account", account)
    click_button("Allow")
    until("location.origin + location.pathname + location.search", WEB + "/", 15)


email = sign_in()
color_scheme("light")
ws = psql(f"select m.workspace_id from memberships m join users u on u.id = m.user_id where u.email = '{email}'")
conn = lambda name: psql(f"select id from connections where workspace_id = '{ws}' and display_name = '{name}'")

# Empty: nothing connected yet.
open_app("/activity")
until("document.querySelector('[data-slot=empty-title]')?.textContent", "Nothing to sync yet", 15)
assert js("document.querySelector('nav a[aria-current=page]').textContent") == "Sync activity"
shot("sync-empty")

# Connecting schedules every stream, and the first run starts straight away.
open_app("/")
until("document.querySelectorAll('main button').length", 3, 15)
consent("Connect Todoist", "ada@todoist.example")
todoist = conn("ada@todoist.example")
assert {f"{todoist}:projects", f"{todoist}:tasks"} <= set(schedulers()), schedulers()
wait_sql(f"select string_agg(stream || ':' || status || ':' || record_count, ',' order by stream) from sync_runs where connection_id = '{todoist}'", "projects:ok:3,tasks:ok:3")
assert psql(f"select string_agg(stream || ':' || (cursor->>'syncToken'), ',' order by stream) from sync_state where connection_id = '{todoist}'") == "projects:st-1,tasks:st-1"
assert psql(f"select string_agg(external_id, ',' order by external_id) from records where connection_id = '{todoist}' and stream = 'tasks' and deleted_at is null") == "t1,t2,t3"

open_app("/activity")
until(CARDS, ["Todoist Healthy"], 15)
until(f"""[...document.querySelectorAll('table[aria-label="Recent syncs of Todoist (ada@todoist.example)"] tbody tr')].length""", 2, 15)
assert sorted(rows("Todoist (ada@todoist.example)")) == ["Projects Done 3", "Tasks Done 3"], rows("Todoist (ada@todoist.example)")
shot("sync-healthy")

# Sync now: the next run starts from the saved cursor, adds one task and deletes another.
click_button("Sync now Todoist (ada@todoist.example)")
until("[...document.querySelectorAll('[data-sonner-toast]')].map(t => t.textContent).join('|').includes('Sync started.')", True, 15)
wait_sql(f"select count(*) filter (where status = 'ok') from sync_runs where connection_id = '{todoist}'", "4")
assert psql(f"select string_agg(stream || ':' || (cursor->>'syncToken'), ',' order by stream) from sync_state where connection_id = '{todoist}'") == "projects:st-2,tasks:st-2"
assert psql(f"select string_agg(external_id || ':' || (deleted_at is not null), ',' order by external_id) from records where connection_id = '{todoist}' and stream = 'tasks'") == "t1:true,t2:false,t3:false,t4:false"
until(f"""[...document.querySelectorAll('table[aria-label="Recent syncs of Todoist (ada@todoist.example)"] tbody tr')].length""", 4, 15)
assert rows("Todoist (ada@todoist.example)")[:2] in (["Tasks Done 2", "Projects Done 2"], ["Projects Done 2", "Tasks Done 2"]), rows("Todoist (ada@todoist.example)")
shot("sync-after-sync-now")

# Google: three streams. A healthy account, then one whose upstream fails every sync.
open_app("/")
until("document.querySelectorAll('main button').length > 3", True, 15)
consent("Connect Google", "ada@example.com")
google = conn("ada@example.com")
wait_sql(f"select string_agg(stream || ':' || status || ':' || record_count, ',' order by stream) from sync_runs where connection_id = '{google}'", "calendar:ok:2,drive:ok:2,gmail:ok:3")
assert psql(f"select string_agg(stream || '=' || cursor::text, ' ' order by stream) from sync_state where connection_id = '{google}'") == \
    'calendar={"syncToken": "cs-1"} drive={"changes": "dc-1"} gmail={"historyId": "100"}'

consent("Connect Google", "syncfail@example.com")
failing = conn("syncfail@example.com")
wait_sql(f"select count(*) filter (where status = 'failed') from sync_runs where connection_id = '{failing}'", "3")
assert psql(f"select status || '|' || last_error from connections where id = '{failing}'").startswith("error|google: GET ")
open_app("/activity")
until(CARDS, ["Todoist Healthy", "Google Healthy", "Google Sync failing"], 15)
assert "returned 500. Mindspace Hub tries again at the next scheduled sync." in js("[...document.querySelectorAll('[role=alert]')].map(a => a.textContent).join('|')")
js("document.querySelectorAll('main [data-slot=card]')[2].scrollIntoView()")
shot("sync-failing")

# Needs reconnect (a refresh the provider rejected, seeded here): no Sync now, a way back to Connections.
psql(f"update connections set status = 'needs_reconnect', last_error = 'refresh token rejected (invalid_grant): connect the account again' where id = '{google}'")
until(CARDS, ["Todoist Healthy", "Google Reconnect needed", "Google Sync failing"], 15)
assert js("!![...document.querySelectorAll('main button')].find(b => b.getAttribute('aria-label') === 'Sync now Google (ada@example.com)')") is False
assert js("[...document.querySelectorAll('main a')].filter(a => a.textContent === 'Go to Connections').length") == 1
assert "invalid_grant" not in js("document.querySelector('main').textContent")   # no protocol words in the UI
js("document.querySelectorAll('main [data-slot=card]')[1].scrollIntoView()")
shot("sync-needs-reconnect")

# Disconnecting removes the connection's schedulers, and its runs go with it.
open_app("/")
until("document.querySelectorAll('main [data-slot=card]').length", 3, 15)
click_button("Disconnect Todoist (ada@todoist.example)")
click_button("Disconnect")
wait_sql(f"select count(*) from connections where id = '{todoist}'", "0")
deadline = time.time() + 10
while any(s.startswith(todoist) for s in schedulers()):
    assert time.time() < deadline, schedulers()
    time.sleep(0.5)
assert psql(f"select count(*) from sync_runs where connection_id = '{todoist}'") == "0"
assert any(s.startswith(google) for s in schedulers())

print("sync: PASS")
