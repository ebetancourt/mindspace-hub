import { chromium } from 'playwright-core'
import { startFakeCookieSite } from '../../../../.claude/skills/verify-mindspace-hub/fake-cookie-site.ts'
import { sessionCtx } from './session.ts'
const t0 = Date.now(); const lap = (m: string) => console.log(String(Date.now() - t0).padStart(6), m)
const site = await startFakeCookieSite(); lap('site')
const server = await chromium.launchServer(); lap('launchServer')
const s = sessionCtx({ connectorId: 'x', connectionId: 'c', auth: { kind: 'session', loginUrl: `${site.origin}/login`, domains: ['127.0.0.1'], signedIn: { cookie: 'sid' } },
  state: { cookies: [{ name: 'sid', value: 'sid-alice', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }], origins: [] },
  save: async (_b, a) => a, resolve: (u) => new URL(u, site.origin), browserWsUrl: server.wsEndpoint() })
for (let i = 0; i < 3; i++) { await s.browser(async (p) => { lap('  in fn'); await p.goto('/account'); lap('  goto'); return p.text('#who') }).then((w) => lap(`browser call ${i}: ${w}`)) }
await server.kill(); await site.close(); lap('done')
