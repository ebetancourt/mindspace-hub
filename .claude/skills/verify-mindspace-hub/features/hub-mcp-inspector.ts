// The hub's MCP server (/mcp) driven by a real MCP client: the MCP Inspector's CLI.
//   verify.sh cli hub-mcp-inspector node .claude/skills/verify-mindspace-hub/features/hub-mcp-inspector.ts
// Seeds a signed-in person (owner role, so it spends no sign-up budget), connects Google through the fake
// upstream's OAuth round trip, makes a token with gmail:read and calendar:delete, then lists and calls
// tools with the Inspector and asserts on what it printed. Exits non-zero on the first failed check.
import { execFileSync, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

const INSPECTOR = '@modelcontextprotocol/inspector@2.16.0'
const api = process.env.MSV_API!
const upstream = process.env.MSV_UPSTREAM!
const project = process.env.MSV_PROJECT!
assert(api && upstream && project, 'run me through verify.sh cli')

const sql = (q: string) => execFileSync('docker', ['compose', '-p', project, 'exec', '-T', 'postgres', 'psql', '-qU', 'mindspace', '-d', 'mindspace', '-v', 'ON_ERROR_STOP=1', '-tAc', q]).toString().trim()
// curl, not fetch: fetch reuses a pooled socket the fake upstream closed while an Inspector run took its time (ECONNRESET).
const calls = (): Record<string, number> => JSON.parse(execFileSync('curl', ['-sf', `${upstream}/calls`]).toString())
const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0]!.slice(name.length + 1)

// A signed-in person, seeded.
const session = `mcp-inspector-${Date.now()}`
const ws = sql(`with u as (insert into users (email) values ('${session}@example.com') returning id),
  w as (insert into workspaces (name) values ('My workspace') returning id),
  m as (insert into memberships (workspace_id, user_id) select w.id, u.id from w, u),
  s as (insert into sessions (id_hash, user_id, active_workspace_id, expires_at)
    select rtrim(translate(encode(sha256(convert_to('${session}', 'UTF8')), 'base64'), '+/', '-_'), '='), u.id, w.id, now() + interval '1 hour' from u, w)
  select id from w`)
const csrf = cookieOf(await fetch(`${api}/v1/me`), 'msh_csrf')!
const web = { cookie: `msh_csrf=${csrf}; msh_session=${session}`, 'x-csrf-token': csrf, 'content-type': 'application/json' }

// Google, through the OAuth round trip at the fake upstream.
const started = await (await fetch(`${api}/v1/connections`, { method: 'POST', headers: web, body: JSON.stringify({ connectorId: 'google' }) })).json()
const authorize = new URL(started.authorizeUrl)
const consent = await fetch(`${upstream}/google/consent`, { method: 'POST', redirect: 'manual', body: new URLSearchParams([...authorize.searchParams, ['account', 'inspector@example.com'], ['decision', 'allow']]) })
const back = new URL(consent.headers.get('location')!)
assert.equal((await fetch(`${api}${back.pathname}${back.search}`, { headers: { cookie: `msh_session=${session}` }, redirect: 'manual' })).status, 302)
const conn = sql(`select id from connections where workspace_id = '${ws}' and connector_id = 'google'`)

// A token for one read and one delete.
const made = await (await fetch(`${api}/v1/tokens`, { method: 'POST', headers: web, body: JSON.stringify({ name: 'Inspector', scopes: ['gmail:read', 'calendar:delete'] }) })).json()
const token = made.secret as string

const inspector = (...args: string[]) => {
  const cmd = ['-y', INSPECTOR, '--cli', `${api}/mcp`, '--transport', 'http', '--header', `Authorization: Bearer ${token}`, ...args]
  console.log(`$ npx ${cmd.join(' ').replace(token, '<token>')}`)
  // The Inspector exits 5 when the tool's result is an error; the JSON on stdout is what counts.
  const run = spawnSync('npx', cmd, { stdio: ['ignore', 'pipe', 'inherit'] })
  const out = run.stdout.toString()
  console.log(`${out}(exit ${run.status})`)
  return JSON.parse(out)
}

const listed = inspector('--method', 'tools/list', '--strict')
assert.deepEqual(listed.tools.map((t: { name: string }) => t.name), ['google.listMessages', 'google.deleteEvent'])
assert.deepEqual(listed.tools[0].inputSchema.properties.connectionId.enum, [conn])

const read = inspector('--method', 'tools/call', '--tool-name', 'google.listMessages', '--tool-arg', `connectionId=${conn}`, '--tool-arg', 'input={"q":"is:unread"}')
assert.equal(read.isError ?? false, false)
assert.deepEqual(JSON.parse(read.content[0].text), { messages: [{ id: 'm1', threadId: 't1' }], resultSizeEstimate: 1 })

const before = calls()['DELETE /google/calendar/v3/calendars/primary/events/ev7'] ?? 0
const unconfirmed = inspector('--method', 'tools/call', '--tool-name', 'google.deleteEvent', '--tool-arg', `connectionId=${conn}`, '--tool-arg', 'input={"id":"ev7"}', '--tool-arg', 'idempotencyKey=inspector-1')
assert.equal(unconfirmed.isError, true)
assert.equal(JSON.parse(unconfirmed.content[0].text).error, 'confirmation_required')
const confirmed = inspector('--method', 'tools/call', '--tool-name', 'google.deleteEvent', '--tool-arg', `connectionId=${conn}`, '--tool-arg', 'input={"id":"ev7"}', '--tool-arg', 'idempotencyKey=inspector-2', '--tool-arg', 'confirm=true')
assert.equal(confirmed.isError ?? false, false)
assert.deepEqual(JSON.parse(confirmed.content[0].text), { id: 'ev7', deleted: true })
assert.equal(calls()['DELETE /google/calendar/v3/calendars/primary/events/ev7'], before + 1)

assert.deepEqual(sql(`select action || ' ' || status from audit_log where connection_id = '${conn}' order by created_at`).split('\n'), ['google.listMessages 200', 'google.deleteEvent 400', 'google.deleteEvent 200'])
console.log('hub-mcp-inspector: PASS')
