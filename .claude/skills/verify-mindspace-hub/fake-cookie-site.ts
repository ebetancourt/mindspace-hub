// A fake cookie-only site for browser sessions (ADR 0005, #16). The session tests start it in-process;
// run it by hand with `node fake-cookie-site.ts [port]`. Serve it as 127.0.0.1 (the session's domain):
// `localhost` on the same port is the "off-domain" host, so a request that escapes the allowlist shows up
// in `offDomainHits` instead of silently going nowhere.
//
//   GET  /login            signed in (cookie sid) -> 302 /account; otherwise a sign-in form (#email, #password)
//   POST /login            email + password (PASSWORD): sets sid and 302 /account; carol@example.com gets 302 /mfa
//                          first (MFA); anything else shows the form again with "Wrong email or password"
//   GET  /mfa, POST /mfa   a code form (#code at the same place as #email); MFA_CODE finishes carol's sign-in
//   GET  /account          <h1 id="who">{user}</h1>, or 302 /login
//   GET  /api/me           {"user", "cookie"}: echoes the Cookie header it received
//   GET  /set?name=&value= sets that cookie (a session cookie) and answers {"ok":true}
//   GET  /spa              a button that loads /api/me over XHR into #out
//   GET  /links            links to the off-domain host: direct (#off), by redirect (#off-redirect), in a popup (#popup)
//   GET  /down             503, as a site under maintenance answers
//   GET  /reset            drops the connection without answering
//   GET  /redirect-off     302 to the off-domain host
//   GET  /landing          the page every off-domain link points at
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export type FakeCookieSite = { origin: string; offOrigin: string; offDomainHits: string[]; close(): Promise<void> }

/** Cookie value -> signed-in user. Any other sid is a dead session. */
export const USERS: Record<string, string> = { 'sid-alice': 'alice', 'sid-bob': 'bob', 'sid-carol': 'carol' }
/** Every account's password at POST /login, and carol's MFA code. */
export const PASSWORD = 'open sesame'
export const MFA_CODE = '424242'

// Fixed boxes, so a live sign-in test can click them on the streamed page: email at (100,100), password at
// (100,160) and the button at (100,220), each 300×40 CSS pixels.
const box = (top: number) => `style="position:absolute;left:100px;top:${top}px;width:300px;height:40px;box-sizing:border-box"`
const LOGIN_FORM = (error = '') =>
  `<h1>Sign in to Fake</h1>${error && `<p role="alert">${error}</p>`}<form method="post" action="/login">` +
  `<input id="email" name="email" type="email" aria-label="Email" ${box(100)}><input id="password" name="password" type="password" aria-label="Password" ${box(160)}>` +
  `<button type="submit" ${box(220)}>Sign in</button></form>`
const form = async (req: import('node:http').IncomingMessage) => {
  let body = ''
  for await (const chunk of req) body += chunk
  return new URLSearchParams(body)
}

export async function startFakeCookieSite(port = 0): Promise<FakeCookieSite> {
  const offDomainHits: string[] = []
  const handler: RequestListener = async (req, res) => {
    const host = req.headers.host ?? ''
    const url = new URL(req.url ?? '/', `http://${host}`)
    const off = `http://localhost:${url.port}`
    if (url.hostname !== '127.0.0.1') {
      offDomainHits.push(url.pathname)
      return void res.writeHead(200, { 'content-type': 'text/html' }).end('<h1 id="who">off-domain</h1>')
    }
    const cookie = req.headers.cookie ?? ''
    const user = USERS[/(?:^|;\s*)sid=([^;]*)/.exec(cookie)?.[1] ?? '']
    const html = (body: string) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Fake</title>${body}`)
    const json = (body: object, headers: Record<string, string> = {}) =>
      res.writeHead(200, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
    switch (url.pathname) {
      case '/login': {
        if (req.method !== 'POST') return user ? void res.writeHead(302, { location: '/account' }).end() : html(LOGIN_FORM())
        const f = await form(req)
        const name = /^(alice|bob|carol)@example\.com$/.exec(f.get('email') ?? '')?.[1]
        if (!name || f.get('password') !== PASSWORD) return html(LOGIN_FORM('Wrong email or password'))
        if (name === 'carol') return void res.writeHead(302, { location: '/mfa', 'set-cookie': 'mfa=carol; Path=/; HttpOnly' }).end()
        return void res.writeHead(302, { location: '/account', 'set-cookie': `sid=sid-${name}; Path=/; HttpOnly` }).end()
      }
      case '/mfa': {
        const pending = /(?:^|;\s*)mfa=carol(?:;|$)/.test(cookie)
        if (req.method !== 'POST') return html(`<h1>Enter your code</h1><form method="post" action="/mfa"><input id="code" name="code" aria-label="Code" ${box(100)}><button type="submit" ${box(160)}>Verify</button></form>`)
        if (!pending || (await form(req)).get('code') !== MFA_CODE) return html('<p role="alert">Wrong code</p>')
        return void res.writeHead(302, { location: '/account', 'set-cookie': 'sid=sid-carol; Path=/; HttpOnly' }).end()
      }
      case '/account':
        return user ? html(`<h1 id="who">${user}</h1>`) : void res.writeHead(302, { location: '/login' }).end()
      case '/api/me':
        return json({ user: user ?? null, cookie })
      case '/set': {
        const name = url.searchParams.get('name') ?? ''
        const value = url.searchParams.get('value') ?? ''
        // Slow enough that concurrent callers all hold the old state before the first one saves.
        return void setTimeout(() => json({ ok: true }, { 'set-cookie': `${name}=${value}; Path=/` }), 100)
      }
      case '/spa':
        return html(`<button id="load" onclick="fetch('/api/me').then(r => r.json()).then(j => { out.textContent = j.user })">Load</button><p id="out"></p>`)
      case '/links':
        return html(`<a id="off" href="${off}/landing">off</a> <a id="off-redirect" href="/redirect-off">redirect</a> <a id="popup" href="${off}/landing" target="_blank">popup</a>`)
      case '/down':
        return void res.writeHead(503).end('maintenance')
      case '/reset':
        return void req.socket.destroy()
      case '/redirect-off':
        return void res.writeHead(302, { location: `${off}/landing` }).end()
      default:
        return void res.writeHead(404).end()
    }
  }
  const listen = (s: Server, p: number, host: string) =>
    new Promise<Server | null>((r) => s.once('error', () => r(null)).listen(p, host, () => r(s)))
  const v4 = (await listen(createServer(handler), port, '127.0.0.1'))!
  const p = (v4.address() as AddressInfo).port
  // `localhost` may resolve to ::1 first: listen there too, so an escaped request is counted, not refused.
  const v6 = await listen(createServer(handler), p, '::1')
  const servers = [v4, v6].filter((s) => s !== null)
  // closeAllConnections: a browser's keep-alive sockets would hold close() open.
  const close = () => Promise.all(servers.map((s) => new Promise((r) => s.close(r).closeAllConnections()))).then(() => {})
  return { origin: `http://127.0.0.1:${p}`, offOrigin: `http://localhost:${p}`, offDomainHits, close }
}

if (import.meta.main) {
  const site = await startFakeCookieSite(Number(process.argv[2] ?? 0))
  console.log(`fake cookie site on ${site.origin} (off-domain: ${site.offOrigin})`)
}
