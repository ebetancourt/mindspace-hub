// A fake upstream standing in for Google and Todoist (OAuth) and Karakeep (API
// key), so connect round trips run with no real account. `verify.sh up` starts it (window fake-upstream)
// and points the connectors at it with MINDSPACE_<ID>_{CLIENT_ID,CLIENT_SECRET,
// AUTHORIZE_URL,TOKEN_URL,BASE_URL}. Karakeep is the instance address <upstream>/karakeep,
// which the dev-only MINDSPACE_SSRF_ALLOW lets through. apps/server's connect tests import it too.
//   GET  /<provider>/authorize   consent page: an Account field, Allow and Deny
//   POST /<provider>/token       authorization_code (client secret and PKCE checked) and refresh_token
//   GET  /google/oauth2/v3/userinfo, GET /todoist/user   identify(), by bearer token
//   GET  /google/{gmail/v1/users/me/messages,calendar/v3/calendars/primary/events,drive/v3/files},
//        /todoist/tasks, /karakeep/api/v1/bookmarks   the read actions, canned data
//   the write actions (#13): Gmail modify and drafts, Calendar events POST/PATCH/DELETE, Drive files
//        (metadata and multipart upload) POST/PATCH, Todoist tasks and projects; shaped like the docs
//   the raw proxy's reads (#20): GET /google/gmail/v1/users/me/messages/<id>[/attachments/<id>], and
//        GET /google/drive/v3/files/<id> (?alt=media: 256 bytes, every byte value, application/octet-stream)
//   ?fail=<status> or q=fail:<status> on any API call answers that status; GET /calls counts
//        Google and Todoist API calls per 'METHOD /provider/path', and GET /last?call=<that key>
//        returns the last request there (contentType, body, and the header names it carried).
// Google tokens expire in an hour and come with a refresh token, except for an
// account whose name starts with "norefresh". The fake's Todoist tokens never expire (real ones last an hour).
// Client ids are fake-<provider>-client, secrets fake-<provider>-secret.
//   GET  /karakeep/api/v1/users/me   identify() for an API key: a key "kk-<account>" (anything
//        after a dot is ignored, so kk-ada.2 is another key for ada) is valid (kk-noid answers 200 with no id); any other is 401.
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
/** A stable upstream account id for an account name. */
export const fakeAccountId = (account: string) => createHash('sha256').update(account).digest('hex').slice(0, 12)

let made = 0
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
    if (method === 'POST' && path === '/calendar/v3/calendars/primary/events') return { kind: 'calendar#event', id: `ev${n}`, status: 'confirmed', htmlLink: `https://calendar.example/ev${n}`, ...b }
    if ((id = m(/^\/calendar\/v3\/calendars\/primary\/events\/([\w-]+)$/))) {
      if (method === 'PATCH') return { kind: 'calendar#event', id, status: 'confirmed', summary: 'Fake event', ...b }
      if (method === 'DELETE') return null
    }
    // Drive: metadata as JSON, or the first part of a multipart upload.
    const meta = path.startsWith('/upload/') ? JSON.parse(/\r\n\r\n(\{.*?\})\r\n--/s.exec(raw)?.[1] ?? '{}') : b
    const file = (fid: string) => ({ kind: 'drive#file', id: fid, name: meta.name ?? 'Notes', mimeType: meta.mimeType ?? 'text/plain' })
    if (method === 'POST' && (path === '/drive/v3/files' || path === '/upload/drive/v3/files')) return file(`f${n}`)
    if (method === 'PATCH' && (id = m(/^(?:\/upload)?\/drive\/v3\/files\/([\w-]+)$/))) return file(id)
  }
  if (provider === 'todoist') {
    let id: string | undefined
    if (method === 'POST' && path === '/tasks') return { id: `task${n}`, content: '', description: '', checked: false, priority: 1, labels: [], due: null, ...b }
    if (method === 'POST' && m(/^\/tasks\/([\w-]+)\/close$/)) return null
    if ((id = m(/^\/tasks\/([\w-]+)$/))) {
      if (method === 'POST') return { id, content: 'Buy milk', checked: false, ...b }
      if (method === 'DELETE') return null
    }
    if (method === 'POST' && path === '/projects') return { id: `proj${n}`, name: '', color: 'charcoal', is_favorite: false, ...b }
    if ((id = m(/^\/projects\/([\w-]+)$/))) {
      if (method === 'POST') return { id, name: 'Inbox', color: 'charcoal', is_favorite: false, ...b }
      if (method === 'DELETE') return null
    }
  }
  return undefined
}

export function startFakeUpstream(port = 0) {
  const codes = new Map<string, { account: string; challenge: string | null; redirect: string; client: string }>()
  const tokens = new Map<string, string>() // access token -> account
  const calls = new Map<string, number>() // 'METHOD /provider/path' -> count, for GET /calls
  const last = new Map<string, { contentType: string; body: string; headerNames: string[] }>() // the last request body per call, for GET /last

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
    const failWith = Number(url.searchParams.get('fail') ?? /^fail:(\d{3})$/.exec(url.searchParams.get('q') ?? '')?.[1] ?? 0)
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
    if (provider !== 'google' && provider !== 'todoist') return json(404, { error: 'not_found' })

    if (req.method === 'GET' && path === '/authorize') {
      const hidden = [...url.searchParams].map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('')
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><html lang="en"><title>Fake ${provider}</title>
<main><h1>Sign in to fake ${provider}</h1><p>Scopes: <code id="scopes">${esc(url.searchParams.get('scope') ?? '')}</code></p>
<form method="post" action="/${provider}/consent">${hidden}
<label for="account">Account</label> <input id="account" name="account" value="ada@example.com">
<button name="decision" value="allow">Allow</button> <button name="decision" value="deny">Deny</button></form></main></html>`)
    }

    const raw = await new Promise<string>((ok) => {
      let b = ''
      req.on('data', (c) => (b += c)).on('end', () => ok(b))
    })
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
    if (failWith) return json(failWith, { error: 'fake failure' })
    const written = write(provider, req.method!, path, raw)
    if (written === null) return res.writeHead(204).end()
    if (written) return json(200, written)
    if (provider === 'google' && path === '/oauth2/v3/userinfo') return json(200, { sub: fakeAccountId(account), email: account })
    if (provider === 'todoist' && path === '/user') return json(200, { id: fakeAccountId(account), email: account })
    if (req.method === 'GET' && provider === 'google' && path === '/gmail/v1/users/me/messages') return json(200, { messages: [{ id: 'm1', threadId: 't1' }], resultSizeEstimate: 1 })
    if (req.method === 'GET' && provider === 'google' && path === '/calendar/v3/calendars/primary/events') return json(200, { kind: 'calendar#events', items: [{ id: 'e1', summary: `${account}'s event` }] })
    if (req.method === 'GET' && provider === 'google' && path === '/drive/v3/files') return json(200, { kind: 'drive#fileList', files: [{ id: 'f1', name: 'Notes', mimeType: 'text/plain' }] })
    let rid: string | undefined
    if (req.method === 'GET' && provider === 'google' && (rid = /^\/drive\/v3\/files\/([\w-]+)$/.exec(path)?.[1])) {
      if (url.searchParams.get('alt') !== 'media') return json(200, { kind: 'drive#file', id: rid, name: 'photo.bin', mimeType: 'application/octet-stream' })
      return res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': 256, 'set-cookie': 'fake=1' }).end(Buffer.from(Array.from({ length: 256 }, (_, i) => i)))
    }
    if (req.method === 'GET' && provider === 'google' && (rid = /^\/gmail\/v1\/users\/me\/messages\/[\w-]+\/attachments\/([\w-]+)$/.exec(path)?.[1])) return json(200, { attachmentId: rid, size: 5, data: 'aGVsbG8' })
    if (req.method === 'GET' && provider === 'google' && (rid = /^\/gmail\/v1\/users\/me\/messages\/([\w-]+)$/.exec(path)?.[1])) {
      return json(200, url.searchParams.get('format') === 'raw' ? { id: rid, raw: 'U3ViamVjdDogSGkNCg0KSGVsbG8' } : { id: rid, threadId: 't1', labelIds: ['INBOX'], snippet: 'Hello' })
    }
    if (req.method === 'GET' && provider === 'todoist' && path === '/tasks') return json(200, { results: [{ id: 't1', content: 'Buy milk' }], next_cursor: null })
    json(404, { error: 'not_found' })
  })

  return new Promise<{ url: string; close: () => Promise<void> }>((ok) =>
    server.listen(port, '127.0.0.1', () =>
      ok({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((done) => server.close(() => done())) }),
    ),
  )
}

if (import.meta.main) {
  const { url } = await startFakeUpstream(Number(process.argv[2]))
  console.log(`fake upstream listening on ${url}`)
}
