// A fake upstream standing in for Google and Todoist (OAuth) and Karakeep (API
// key), so connect round trips run with no real account. `verify.sh up` starts it (window fake-upstream)
// and points the connectors at it with MINDSPACE_<ID>_{CLIENT_ID,CLIENT_SECRET,
// AUTHORIZE_URL,TOKEN_URL,BASE_URL}. Karakeep is the instance address <upstream>/karakeep,
// which the dev-only MINDSPACE_SSRF_ALLOW lets through. apps/server's connect tests import it too.
//   GET  /<provider>/authorize   consent page: an Account field, Allow and Deny
//   POST /<provider>/token       authorization_code (client secret and PKCE checked) and refresh_token
//   GET  /google/oauth2/v3/userinfo, GET /todoist/user   identify(), by bearer token
//   GET  /google/{gmail/v1/users/me/messages,calendar/v3/calendars/primary/events,drive/v3/files},
//        /karakeep/api/v1/bookmarks   the read actions, canned data
//   Todoist (#67): GET, POST (create), POST /<id> (update) and DELETE /<id> on tasks, projects, sections, labels,
//        comments and reminders, one canned item each (TODOIST); GET /tasks/filter, /tasks/completed/by_completion_date,
//        /projects/archived, /sections/archived, /activities; POST /tasks/<id>/{close,reopen,move},
//        /projects/<id>/{archive,unarchive}. /user names inbox1 as the inbox.
//   the write actions (#13): Gmail modify and drafts, Calendar events POST/PATCH/DELETE, Drive files
//        (metadata and multipart upload) POST/PATCH; shaped like the docs
//   the raw proxy's reads (#20): GET /google/gmail/v1/users/me/messages/<id>[/attachments/<id>], and
//        GET /google/drive/v3/files/<id> (?alt=media: 256 bytes, every byte value, application/octet-stream)
//   revisions (#66): every Calendar event's etag is FAKE_ETAG, and a PATCH or DELETE with another If-Match is 412
//        (GET /google/calendar/v3/calendars/primary/events/<id> reads one event); every Todoist task and project
//        (and section) was last updated at FAKE_UPDATED_AT.
//   ?fail=<status> or q=fail:<status> (Todoist's filter: query=fail:<status>) on any API call answers that status
//        (a Todoist 429 with error_extra.retry_after: 30, as Todoist does); GET /calls counts
//        Google and Todoist API calls per 'METHOD /provider/path', and GET /last?call=<that key>
//        returns the last request there (contentType, body, and the header names it carried).
// Google tokens expire in an hour and come with a refresh token, except for an
// account whose name starts with "norefresh". The fake's Todoist tokens never expire (real ones last an hour).
// Client ids are fake-<provider>-client, secrets fake-<provider>-secret.
//   Sync feeds (#14), stateless: each cursor encodes a counter n, and every incremental sync
//   adds one item and deletes one (Gmail history ids from 100, Calendar cs-n, Drive dc-n, Todoist st-n).
//   A stream's request is told apart from an action's on the same path by its query (q=newer_than:30d,
//   format=metadata, showDeleted=true, fields=…); without it the action's canned data answers.
//   GET  /google/gmail/v1/users/me/{profile,messages,messages/<id>,history}   (a history id below 100 is 404: expired)
//   GET  /google/calendar/v3/calendars/primary/events   (syncToken cs-expired is 410; cs-paged pages, needing syncToken with pageToken)
//   GET  /google/drive/v3/{changes/startPageToken,files,changes}
//   POST /todoist/sync   (form: sync_token, resource_types ["items"] or ["projects"])
//   An account whose name starts with "syncfail" gets a 500 from every sync feed.
//   GET  /karakeep/api/v1/users/me   identify() for an API key: a key "kk-<account>" (anything
//        after a dot is ignored, so kk-ada.2 is another key for ada) is valid (kk-noid answers 200 with no id); any other is 401.
//   GET  /echo/me, /echo/received   the "Test API key" connector (#24): a key sent as a query parameter, a header and
//        HTTP Basic at once; /echo/received echoes the query pairs and auth headers it got. The log shows paths only.
//   A remote MCP server with OAuth (#22), at the instance address <upstream>/mcp (fakeMcpServer below):
//   POST|GET|DELETE /mcp   streamable HTTP. No token: 401 with WWW-Authenticate pointing at its metadata.
//        initialize starts a session (Mcp-Session-Id, bound to the account); later calls need it (400 without,
//        404 for an unknown or another account's); tools/list answers JSON, tools/call (whoami, echo) one
//        server-sent event (slow: a progress event, then the result a second later); a notification gets 202; GET is 405; DELETE ends the session.
//   GET  /.well-known/oauth-protected-resource/mcp, /.well-known/oauth-authorization-server/mcp-as   discovery
//   POST /mcp-as/register   dynamic client registration (public clients); GET /mcp-as/authorize   consent page
//        (needs a registered client and redirect URI, S256 and resource=<upstream>/mcp); POST /mcp-as/token
//        (PKCE and resource checked; tokens last an hour, with a refresh token); GET /mcp-as/stats   how many
//        clients were registered and how many sessions are open; /mcp-as/forget clears every client (invalid_client next).
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
/** A stable upstream account id for an account name. */
export const fakeAccountId = (account: string) => createHash('sha256').update(account).digest('hex').slice(0, 12)

/** The one revision every fake Calendar event and Todoist item has (#66): a write with another is stale. */
export const FAKE_ETAG = '"3181161784712000"'
export const FAKE_UPDATED_AT = '2026-12-01T10:00:00.000000Z'

let made = 0
/** Todoist's items as the fake answers them (each gets an id). Labels, comments and reminders have no updated_at. */
const TODOIST: Record<string, object> = {
  tasks: { content: 'Buy milk', description: '', project_id: 'inbox1', checked: false, priority: 1, labels: [], due: null, updated_at: FAKE_UPDATED_AT },
  projects: { name: 'Inbox', color: 'charcoal', is_favorite: false, updated_at: FAKE_UPDATED_AT },
  sections: { name: 'Groceries', project_id: 'inbox1', updated_at: FAKE_UPDATED_AT },
  labels: { name: 'Food', color: 'charcoal', order: 1, is_favorite: false },
  comments: { content: 'A comment', task_id: 't1', posted_at: FAKE_UPDATED_AT },
  reminders: { item_id: 't1', type: 'relative', minute_offset: 30, due: null },
}
/** Todoist's reads: one item, a list page, and the odd shapes (completed, archived sections, activity). */
function todoistRead(path: string): object | undefined {
  const page = (kind: string) => ({ results: [{ id: kind === 'tasks' ? 't1' : `${kind.slice(0, -1)}1`, ...TODOIST[kind] }], next_cursor: null })
  if (path === '/tasks/filter') return page('tasks')
  if (path === '/tasks/completed/by_completion_date') return { items: [{ id: 't9', ...TODOIST.tasks, checked: true }], next_cursor: null }
  if (path === '/projects/archived') return page('projects')
  if (path === '/sections/archived') return { sections: page('sections').results, has_more: false, next_cursor: null }
  if (path === '/activities') return { results: [{ object_type: 'item', object_id: 't1', event_type: 'added', event_date: FAKE_UPDATED_AT }], next_cursor: null }
  const [, kind, id] = /^\/(tasks|projects|sections|labels|comments|reminders)(?:\/([\w-]+))?$/.exec(path) ?? []
  if (!kind) return undefined
  return id ? { id, ...TODOIST[kind] } : page(kind)
}
/** The write actions (#13), shaped like the providers' documented responses. undefined: not a write route; null: 204. */
function write(provider: string, method: string, path: string, raw: string): object | null | undefined {
  const b = (() => {
    try {
      return JSON.parse(raw || '{}') as Record<string, any>
    } catch {
      return {}
    }
  })()
  const n = ++made
  const m = (re: RegExp) => re.exec(path)?.[1]
  if (provider === 'google') {
    let id: string | undefined
    if (method === 'POST' && (id = m(/^\/gmail\/v1\/users\/me\/messages\/([\w-]+)\/modify$/))) {
      const labels = new Set(['INBOX', 'UNREAD'])
      for (const l of b.addLabelIds ?? []) labels.add(l)
      for (const l of b.removeLabelIds ?? []) labels.delete(l)
      return { id, threadId: 't1', labelIds: [...labels] }
    }
    if (method === 'POST' && path === '/gmail/v1/users/me/drafts') return { id: `r-${n}`, message: { id: `m-${n}`, threadId: b.message?.threadId ?? `t-${n}`, labelIds: ['DRAFT'] } }
    if (method === 'POST' && path === '/calendar/v3/calendars/primary/events') return { kind: 'calendar#event', etag: FAKE_ETAG, id: `ev${n}`, status: 'confirmed', htmlLink: `https://calendar.example/ev${n}`, ...b }
    if ((id = m(/^\/calendar\/v3\/calendars\/primary\/events\/([\w-]+)$/))) {
      if (method === 'PATCH') return { kind: 'calendar#event', etag: FAKE_ETAG, id, status: 'confirmed', summary: 'Fake event', ...b }
      if (method === 'DELETE') return null
    }
    // Drive: metadata as JSON, or the first part of a multipart upload.
    const meta = path.startsWith('/upload/') ? JSON.parse(/\r\n\r\n(\{.*?\})\r\n--/s.exec(raw)?.[1] ?? '{}') : b
    const file = (fid: string) => ({ kind: 'drive#file', id: fid, name: meta.name ?? 'Notes', mimeType: meta.mimeType ?? 'text/plain' })
    if (method === 'POST' && (path === '/drive/v3/files' || path === '/upload/drive/v3/files')) return file(`f${n}`)
    if (method === 'PATCH' && (id = m(/^(?:\/upload)?\/drive\/v3\/files\/([\w-]+)$/))) return file(id)
  }
  if (provider === 'todoist') {
    const [, kind, id, verb] = /^\/(tasks|projects|sections|labels|comments|reminders)(?:\/([\w-]+))?(?:\/(\w+))?$/.exec(path) ?? []
    if (!kind || method === 'GET') return undefined
    if (method === 'POST' && !id) return { id: `${kind.slice(0, -1)}${n}`, ...TODOIST[kind], ...b }
    if (method === 'DELETE' && id && !verb) return null
    if (method === 'POST' && verb === undefined) return { id, ...TODOIST[kind], ...b }
    if (method === 'POST' && kind === 'tasks' && (verb === 'close' || verb === 'reopen')) return null
    if (method === 'POST' && kind === 'tasks' && verb === 'move') return { id, ...TODOIST.tasks, ...b }
    if (method === 'POST' && kind === 'projects' && (verb === 'archive' || verb === 'unarchive')) return { id, ...TODOIST.projects }
  }
  return undefined
}

const readBody = (req: IncomingMessage) =>
  new Promise<string>((ok) => {
    let b = ''
    req.on('data', (c) => (b += c)).on('end', () => ok(b))
  })

const consentPage = (provider: string, action: string, q: URLSearchParams) => {
  const hidden = [...q].map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('')
  return `<!doctype html><html lang="en"><title>Fake ${provider}</title>
<main><h1>Sign in to fake ${provider}</h1><p>Scopes: <code id="scopes">${esc(q.get('scope') ?? '')}</code></p>
<form method="post" action="${action}">${hidden}
<label for="account">Account</label> <input id="account" name="account" value="ada@example.com">
<button name="decision" value="allow">Allow</button> <button name="decision" value="deny">Deny</button></form></main></html>`
}

/** A remote MCP server with OAuth: MCP authorization (discovery, dynamic client registration, PKCE, resource
 *  indicators) and a streamable-HTTP endpoint with sessions. See the header for its routes. */
function fakeMcpServer() {
  const clients = new Map<string, string[]>() // client_id -> redirect_uris
  const codes = new Map<string, { account: string; challenge: string; redirect: string; client: string }>()
  const tokens = new Map<string, string>() // access token -> account
  const sessions = new Map<string, string>() // Mcp-Session-Id -> account
  let registrations = 0
  return (req: IncomingMessage, res: ServerResponse, url: URL, raw: string) => {
    const origin = `http://${req.headers.host}`
    const resource = `${origin}/mcp`
    const json = (status: number, body: object, headers: Record<string, string> = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
    const form = new URLSearchParams(raw)
    const p = url.pathname
    if (p === '/.well-known/oauth-protected-resource/mcp') return json(200, { resource, authorization_servers: [`${origin}/mcp-as`], scopes_supported: ['tools'], bearer_methods_supported: ['header'] })
    if (p === '/.well-known/oauth-authorization-server/mcp-as') {
      return json(200, {
        issuer: `${origin}/mcp-as`,
        authorization_endpoint: `${origin}/mcp-as/authorize`,
        token_endpoint: `${origin}/mcp-as/token`,
        registration_endpoint: `${origin}/mcp-as/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      })
    }
    if (p === '/mcp-as/stats') return json(200, { registrations, clients: clients.size, sessions: sessions.size })
    if (p === '/mcp-as/forget') return clients.clear(), json(200, { ok: true })
    if (req.method === 'POST' && p === '/mcp-as/register') {
      const b = (() => {
        try {
          return JSON.parse(raw) as { redirect_uris?: unknown; client_name?: string }
        } catch {
          return {}
        }
      })()
      if (!Array.isArray(b.redirect_uris) || !b.redirect_uris.every((u) => typeof u === 'string')) return json(400, { error: 'invalid_redirect_uri' })
      const id = `dcr-${randomBytes(6).toString('hex')}`
      clients.set(id, b.redirect_uris)
      registrations++
      return json(201, { client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: b.client_name, redirect_uris: b.redirect_uris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] })
    }
    if (req.method === 'GET' && p === '/mcp-as/authorize') {
      const q = url.searchParams
      const ok = clients.get(q.get('client_id') ?? '')?.includes(q.get('redirect_uri') ?? '') && q.get('code_challenge_method') === 'S256' && q.get('code_challenge') && q.get('resource') === resource
      if (!ok) return json(400, { error: 'invalid_request' })
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(consentPage('MCP', '/mcp-as/consent', q))
    }
    if (req.method === 'POST' && p === '/mcp-as/consent') {
      const to = new URL(form.get('redirect_uri') ?? '')
      to.searchParams.set('state', form.get('state') ?? '')
      if (form.get('decision') === 'deny') to.searchParams.set('error', 'access_denied')
      else {
        const code = randomBytes(16).toString('hex')
        codes.set(code, { account: form.get('account') ?? '', challenge: form.get('code_challenge') ?? '', redirect: to.origin + to.pathname, client: form.get('client_id') ?? '' })
        to.searchParams.set('code', code)
      }
      return res.writeHead(302, { location: to.toString() }).end()
    }
    if (req.method === 'POST' && p === '/mcp-as/token') {
      if (!clients.has(form.get('client_id') ?? '')) return json(401, { error: 'invalid_client' })
      if (form.get('resource') !== resource) return json(400, { error: 'invalid_target' })
      const issue = (account: string) => {
        const access = `mat-${randomBytes(8).toString('hex')}`
        tokens.set(access, account)
        return json(200, { access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: `mrt-${account}`, scope: 'tools' })
      }
      if (form.get('grant_type') === 'refresh_token') {
        const account = /^mrt-(.+)$/.exec(form.get('refresh_token') ?? '')?.[1]
        return account ? issue(account) : json(400, { error: 'invalid_grant' })
      }
      const c = codes.get(form.get('code') ?? '')
      codes.delete(form.get('code') ?? '')
      const verified = c && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === c.challenge
      if (!c || !verified || c.redirect !== form.get('redirect_uri') || c.client !== form.get('client_id')) return json(400, { error: 'invalid_grant' })
      return issue(c.account)
    }
    // The MCP endpoint (streamable HTTP).
    const account = tokens.get(req.headers.authorization?.replace(/^Bearer /, '') ?? '')
    if (!account) return json(401, { error: 'invalid_token' }, { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="tools"` })
    const sid = req.headers['mcp-session-id']
    const rpcError = (status: number, message: string) => json(status, { jsonrpc: '2.0', id: null, error: { code: -32000, message } })
    if (req.method === 'GET') return json(405, { error: 'method_not_allowed' }, { allow: 'POST, DELETE' })
    if (req.method === 'DELETE') return typeof sid === 'string' && sessions.delete(sid) ? res.writeHead(200).end() : rpcError(404, 'Session not found')
    let msg: { id?: number | string; method?: string; params?: { name?: string; arguments?: { text?: string }; protocolVersion?: string } }
    try {
      msg = JSON.parse(raw)
    } catch {
      return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    }
    if (msg.method === 'initialize') {
      const session = randomBytes(8).toString('hex')
      sessions.set(session, account)
      const result = { protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', title: 'Fake MCP', version: '1.0.0' } }
      return json(200, { jsonrpc: '2.0', id: msg.id, result }, { 'mcp-session-id': session })
    }
    if (typeof sid !== 'string') return rpcError(400, 'Bad Request: Mcp-Session-Id header is required')
    if (sessions.get(sid) !== account) return rpcError(404, 'Session not found')
    if (msg.id === undefined) return res.writeHead(202).end() // a notification
    if (msg.method === 'tools/list') {
      const tools = [
        { name: 'whoami', description: 'The signed-in account', inputSchema: { type: 'object', properties: {} } },
        { name: 'echo', description: 'Says the text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
        { name: 'slow', description: 'Reports progress, then answers a second later', inputSchema: { type: 'object', properties: {} } },
      ]
      return json(200, { jsonrpc: '2.0', id: msg.id, result: { tools } })
    }
    if (msg.method === 'tools/call') {
      const text = msg.params?.name === 'whoami' ? account : (msg.params?.arguments?.text ?? '')
      const event = (m: object) => `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', ...m })}\n\n`
      const result = event({ id: msg.id, result: { content: [{ type: 'text', text }] } })
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      if (msg.params?.name !== 'slow') return res.end(result)
      // slow: a progress notification at once, the result a second later, as a long-running tool's.
      res.write(event({ method: 'notifications/progress', params: { progress: 1, total: 2 } }))
      return void setTimeout(() => res.end(result), 1000)
    }
    return json(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
  }
}

export function startFakeUpstream(port = 0, host = '127.0.0.1') {
  const mcp = fakeMcpServer()
  const codes = new Map<string, { account: string; challenge: string | null; redirect: string; client: string }>()
  const tokens = new Map<string, string>() // access token -> account
  const calls = new Map<string, number>() // 'METHOD /provider/path' -> count, for GET /calls
  const last = new Map<string, { contentType: string; body: string; headerNames: string[] }>() // the last request per call, for GET /last

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://fake')
    const [, provider = '', ...rest] = url.pathname.split('/')
    const path = `/${rest.join('/')}`
    const json = (status: number, body: object) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    console.log(req.method, url.pathname)
    if (url.pathname === '/health') return json(200, { ok: true })
    if (url.pathname === '/calls') return json(200, Object.fromEntries(calls)) // how often each API path was called
    if (url.pathname === '/last') return json(200, last.get(url.searchParams.get('call') ?? '') ?? {}) // the last body sent to ?call=METHOD /provider/path
    // Any API call with ?fail=<status> (or q=fail:<status>) answers that status, to drive the gateway's upstream errors.
    const failWith = Number(url.searchParams.get('fail') ?? /^fail:(\d{3})$/.exec(url.searchParams.get('q') ?? url.searchParams.get('query') ?? '')?.[1] ?? 0)
    if (provider === 'karakeep') {
      const account = /^Bearer kk-([^.]+)/.exec(req.headers.authorization ?? '')?.[1]
      if (!account) return res.writeHead(401, { 'content-type': 'text/plain' }).end('Unauthorized')
      if (failWith) return json(failWith, { error: 'fake failure' })
      if (path === '/api/v1/users/me') {
        if (account === 'noid') return json(200, { name: 'noid', email: null, localUser: true }) // a 200 with no account id
        return json(200, { id: fakeAccountId(account), name: account, email: `${account}@karakeep.example`, image: null, localUser: true })
      }
      if (req.method === 'GET' && path === '/api/v1/bookmarks') return json(200, { bookmarks: [{ id: 'bm-1', title: `${account}'s bookmark` }], nextCursor: null })
      return json(404, { error: 'not_found' })
    }
    if (provider === 'echo') {
      // The "Test API key" connector (#24) at the instance address <upstream>/echo: a token "tk-<anything>"
      // sent all three ways (?key=<token>, X-Api-User: <user> and Basic <user>:<token>) is valid, anything else is 401.
      const user = req.headers['x-api-user']
      const key = url.searchParams.get('key') ?? ''
      const basic = `Basic ${Buffer.from(`${user}:${key}`).toString('base64')}`
      if (typeof user !== 'string' || !key.startsWith('tk-') || req.headers.authorization !== basic) return json(401, { error: 'unauthorized' })
      if (failWith) return json(failWith, { error: 'fake failure' })
      if (path === '/me') return json(200, { user })
      // Echoes what arrived: every query pair in order, and the two auth headers.
      if (req.method === 'GET' && path === '/received') return json(200, { query: [...url.searchParams], headers: { 'x-api-user': user, authorization: req.headers.authorization } })
      return json(404, { error: 'not_found' })
    }
    if (provider === 'mcp' || provider === 'mcp-as' || provider === '.well-known') return mcp(req, res, url, await readBody(req))
    if (provider !== 'google' && provider !== 'todoist') return json(404, { error: 'not_found' })

    if (req.method === 'GET' && path === '/authorize') {
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(consentPage(provider, `/${provider}/consent`, url.searchParams))
    }

    const raw = await readBody(req)
    const body = new URLSearchParams(raw)

    if (req.method === 'POST' && path === '/consent') {
      const to = new URL(body.get('redirect_uri') ?? '')
      to.searchParams.set('state', body.get('state') ?? '')
      if (body.get('decision') === 'deny') to.searchParams.set('error', 'access_denied')
      else {
        const code = randomBytes(16).toString('hex')
        codes.set(code, { account: body.get('account') ?? '', challenge: body.get('code_challenge'), redirect: to.origin + to.pathname, client: body.get('client_id') ?? '' })
        to.searchParams.set('code', code)
      }
      return res.writeHead(302, { location: to.toString() }).end()
    }

    if (req.method === 'POST' && path === '/token') {
      if (body.get('client_id') !== `fake-${provider}-client` || body.get('client_secret') !== `fake-${provider}-secret`) return json(401, { error: 'invalid_client' })
      const issue = (account: string) => {
        const access = `at-${randomBytes(8).toString('hex')}`
        tokens.set(access, account)
        if (provider === 'todoist') return { access_token: access, token_type: 'Bearer' }
        return { access_token: access, token_type: 'Bearer', expires_in: 3600, scope: 'openid email', ...(!account.startsWith('norefresh') && { refresh_token: `rt-${account}` }) }
      }
      if (body.get('grant_type') === 'refresh_token') {
        const account = /^rt-(.+)$/.exec(body.get('refresh_token') ?? '')?.[1]
        return account ? json(200, issue(account)) : json(400, { error: 'invalid_grant' })
      }
      const code = body.get('code') ?? ''
      const c = codes.get(code)
      codes.delete(code)
      if (!c || c.redirect !== body.get('redirect_uri') || c.client !== body.get('client_id')) return json(400, { error: 'invalid_grant' })
      const verifier = body.get('code_verifier')
      if (c.challenge && createHash('sha256').update(verifier ?? '').digest('base64url') !== c.challenge) return json(400, { error: 'invalid_grant' })
      if (!c.challenge && verifier) return json(400, { error: 'invalid_request' })
      return json(200, issue(c.account))
    }

    const account = tokens.get(req.headers.authorization?.replace(/^Bearer /, '') ?? '')
    if (!account) return json(401, { error: 'invalid_token' })
    calls.set(`${req.method} /${provider}${path}`, (calls.get(`${req.method} /${provider}${path}`) ?? 0) + 1)
    last.set(`${req.method} /${provider}${path}`, { contentType: req.headers['content-type'] ?? '', body: raw, headerNames: Object.keys(req.headers).sort() })
    // Todoist's 429 says how long to wait in its body (error_extra.retry_after), not a header.
    if (failWith === 429 && provider === 'todoist') return json(429, { error: 'Too many requests', error_extra: { retry_after: 30 } })
    if (failWith) return json(failWith, { error: 'fake failure' })
    // Google's conditional write: an If-Match that isn't the event's etag is 412, and nothing changes.
    const ifMatch = req.headers['if-match']
    if (provider === 'google' && ifMatch !== undefined && ifMatch !== FAKE_ETAG && /^\/calendar\/v3\/calendars\/primary\/events\/[\w-]+$/.test(path)) {
      return json(412, { error: { code: 412, message: 'Precondition Failed' } })
    }
    const written = write(provider, req.method!, path, raw)
    if (written === null) return res.writeHead(204).end()
    if (written) return json(200, written)
    if (provider === 'google' && path === '/oauth2/v3/userinfo') return json(200, { sub: fakeAccountId(account), email: account })
    if (provider === 'todoist' && path === '/user') return json(200, { id: fakeAccountId(account), email: account, inbox_project_id: 'inbox1' })
    const feed = syncFeed(provider, path, url.searchParams, body)
    if (feed && account.startsWith('syncfail')) return json(500, { error: 'backend_error' })
    if (feed) return json(...feed)
    if (req.method === 'GET' && provider === 'google' && path === '/gmail/v1/users/me/messages') return json(200, { messages: [{ id: 'm1', threadId: 't1' }], resultSizeEstimate: 1 })
    if (req.method === 'GET' && provider === 'google' && path === '/calendar/v3/calendars/primary/events') return json(200, { kind: 'calendar#events', items: [{ id: 'e1', etag: FAKE_ETAG, summary: `${account}'s event` }] })
    if (req.method === 'GET' && provider === 'google' && path === '/drive/v3/files') return json(200, { kind: 'drive#fileList', files: [{ id: 'f1', name: 'Notes', mimeType: 'text/plain' }] })
    let rid: string | undefined
    if (req.method === 'GET' && provider === 'google' && (rid = /^\/calendar\/v3\/calendars\/primary\/events\/([\w-]+)$/.exec(path)?.[1])) return json(200, { kind: 'calendar#event', etag: FAKE_ETAG, id: rid, status: 'confirmed', summary: 'Fake event' })
    if (req.method === 'GET' && provider === 'google' && (rid = /^\/drive\/v3\/files\/([\w-]+)$/.exec(path)?.[1])) {
      if (url.searchParams.get('alt') !== 'media') return json(200, { kind: 'drive#file', id: rid, name: 'photo.bin', mimeType: 'application/octet-stream' })
      return res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': 256, 'set-cookie': 'fake=1' }).end(Buffer.from(Array.from({ length: 256 }, (_, i) => i)))
    }
    if (req.method === 'GET' && provider === 'google' && (rid = /^\/gmail\/v1\/users\/me\/messages\/[\w-]+\/attachments\/([\w-]+)$/.exec(path)?.[1])) return json(200, { attachmentId: rid, size: 5, data: 'aGVsbG8' })
    if (req.method === 'GET' && provider === 'google' && (rid = /^\/gmail\/v1\/users\/me\/messages\/([\w-]+)$/.exec(path)?.[1])) {
      return json(200, url.searchParams.get('format') === 'raw' ? { id: rid, raw: 'U3ViamVjdDogSGkNCg0KSGVsbG8' } : { id: rid, threadId: 't1', labelIds: ['INBOX'], snippet: 'Hello' })
    }
    const read = req.method === 'GET' && provider === 'todoist' ? todoistRead(path) : undefined
    if (read) return json(200, read)
    json(404, { error: 'not_found' })
  })

  return new Promise<{ url: string; close: () => Promise<void> }>((ok) =>
    server.listen(port, host, () =>
      ok({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((done) => server.close(() => done())) }),
    ),
  )
}

/** The sync feeds: a [status, body] for a request shaped like a stream's (its query), else undefined. The
 *  gateway's actions hit some of the same paths without those parameters and fall through to their own handlers. */
function syncFeed(provider: string, path: string, q: URLSearchParams, body: URLSearchParams): [number, object] | undefined {
  const n = (token: string | null, prefix: string) => Number(token?.slice(prefix.length))
  const gmail = '/gmail/v1/users/me'
  const message = (id: string) => ({ id, threadId: id, labelIds: ['INBOX'], snippet: `Snippet of ${id}`, payload: { headers: [{ name: 'Subject', value: `Message ${id}` }] } })
  const file = (id: string) => ({ id, name: `File ${id}`, mimeType: 'text/plain', modifiedTime: '2026-12-01T00:00:00.000Z', trashed: false })
  if (provider === 'google') {
    if (path === `${gmail}/profile`) return [200, { historyId: '100' }]
    // Backfill: m1 and m2 on the first page, m3 on the second.
    if (path === `${gmail}/messages` && q.get('q') === 'newer_than:30d') return [200, q.get('pageToken') === 'p2' ? { messages: [{ id: 'm3' }] } : { messages: [{ id: 'm1' }, { id: 'm2' }], nextPageToken: 'p2' }]
    if (path.startsWith(`${gmail}/messages/`) && q.get('format') === 'metadata') return [200, message(path.slice(`${gmail}/messages/`.length))]
    if (path === `${gmail}/history`) {
      const h = Number(q.get('startHistoryId'))
      if (!(h >= 100)) return [404, { error: { code: 404, message: 'Requested entity was not found.' } }]
      return [200, { history: [{ messagesAdded: [{ message: { id: `m${h + 1}` } }] }, { messagesDeleted: [{ message: { id: `m${h - 99}` } }] }], historyId: String(h + 1) }]
    }
    if (path === '/calendar/v3/calendars/primary/events' && q.get('showDeleted') === 'true') {
      const sync = q.get('syncToken')
      if (sync === 'cs-expired') return [410, { error: { code: 410, message: 'Sync token is no longer valid, a full sync is required.' } }]
      // An incremental sync over two pages: the page token travels with the sync token.
      if (sync === 'cs-paged') return [200, q.get('pageToken') === 'p2' ? { items: [{ id: 'e9', status: 'cancelled' }], nextSyncToken: 'cs-9' } : { items: [{ id: 'e8', status: 'confirmed' }], nextPageToken: 'p2' }]
      if (sync) return [200, { items: [{ id: `e${n(sync, 'cs-') + 2}`, status: 'confirmed', summary: 'Added' }, { id: `e${n(sync, 'cs-')}`, status: 'cancelled' }], nextSyncToken: `cs-${n(sync, 'cs-') + 1}` }]
      if (q.get('pageToken') === 'p2') return [200, { items: [{ id: 'e2', status: 'confirmed', summary: 'Second' }], nextSyncToken: 'cs-1' }]
      return [200, { items: [{ id: 'e1', status: 'confirmed', summary: 'First' }], nextPageToken: 'p2' }]
    }
    if (path === '/drive/v3/changes/startPageToken') return [200, { startPageToken: 'dc-1' }]
    if (path === '/drive/v3/files' && q.has('fields')) return [200, { files: [file('f1'), file('f2')] }]
    if (path === '/drive/v3/changes') {
      const c = n(q.get('pageToken'), 'dc-')
      return [200, { changes: [{ fileId: `f${c + 2}`, removed: false, file: file(`f${c + 2}`) }, { fileId: `f${c}`, removed: true }], newStartPageToken: `dc-${c + 1}` }]
    }
  }
  if (provider === 'todoist' && path === '/sync') {
    const kind = (JSON.parse(body.get('resource_types') ?? '[]') as string[])[0] === 'projects' ? 'projects' : 'items'
    const p = kind === 'projects' ? 'p' : 't'
    const token = body.get('sync_token')
    const item = (i: number) => (kind === 'projects' ? { id: `${p}${i}`, name: `Project ${i}` } : { id: `${p}${i}`, content: `Task ${i}`, checked: false })
    if (!token || token === '*') return [200, { sync_token: 'st-1', full_sync: true, [kind]: [item(1), item(2), item(3)] }]
    const c = n(token, 'st-')
    return [200, { sync_token: `st-${c + 1}`, full_sync: false, [kind]: [item(c + 3), { ...item(c), is_deleted: true }] }]
  }
  return undefined
}

if (import.meta.main) {
  const { url } = await startFakeUpstream(Number(process.argv[2]), process.argv[3]) // host: 0.0.0.0 in prod-up's container
  console.log(`fake upstream listening on ${url}`)
}
