import { action, apiKey, defineConnector, session, validateConnector, z } from '@mindspace-hub/sdk'
import { expect, test } from 'vitest'
import template from './_template/index.ts'
import testKey from './test-key/index.ts'
import testSite from './test-site/index.ts'
import { connectors } from './registry.ts'

test.each([...connectors, template, testSite, testKey].map((c) => [c.id, c] as const))('%s satisfies the connector contract', (_, c) => {
  expect(validateConnector(c)).toEqual([])
})

test('connector ids are unique', () => {
  const ids = connectors.map((c) => c.id)
  expect(new Set(ids).size).toBe(ids.length)
})

test('writes use write or delete scopes, and a DELETE a delete scope with confirm', () => {
  const run = template.actions.listThings.run
  const scopes = { 'example:read': 'r', 'example:write': 'w', 'example:delete': 'd' }
  const bad = { ...template, scopes, actions: { a: { method: 'POST' as const, path: '/a', scope: 'example:read', run }, b: { method: 'DELETE' as const, path: '/b', scope: 'example:write', run } } }
  expect(validateConnector(bad)).toEqual([
    'example: action a is a write and must use a write or delete scope',
    'example: action b is a DELETE and must set confirm: true',
    'example: action b is a DELETE and must use a delete scope',
  ])
})

test('validation catches an undeclared scope', () => {
  const bad = { ...template, actions: { x: { ...template.actions.listThings, scope: 'example:write' } } }
  expect(validateConnector(bad)).toEqual(['example: action x uses undeclared scope "example:write"'])
})

const salon = defineConnector({
  id: 'salon',
  name: 'Salon',
  auth: session({
    loginUrl: 'https://booking.salon.example/login',
    domains: ['salon.example', 'id.example'],
    signedIn: { cookie: 'sid' },
    form: {
      fields: z.object({ email: z.string(), password: z.string() }),
      selectors: { email: '#email', password: '#password' },
      submit: 'button[type=submit]',
    },
  }),
  baseUrl: 'https://api.salon.example',
  identify: async (ctx) => ({ externalId: await ctx.browser((p) => p.text('[data-user-id]')), name: 'me' }),
  scopes: { 'salon:read': 'Read appointments' },
  actions: {
    listAppointments: action({ method: 'GET', path: '/appointments', scope: 'salon:read', run: (ctx) => ctx.json('/appointments') }),
  },
})

test('a session connector satisfies the contract', () => {
  expect(validateConnector(salon)).toEqual([])
})

test('session validation keeps sign-in and cookies on the declared domains', () => {
  const auth = {
    ...salon.auth,
    domains: ['salon.example', 'Bad.Example'],
    loginUrl: 'http://salon.example/login',
    signedIn: { url: 'https://evil.example/home' },
    form: { ...salon.auth.form!, selectors: { email: '#email' } },
  }
  expect(validateConnector({ ...salon, auth, baseUrl: 'https://api.other.example' })).toEqual([
    'salon: session domain "Bad.Example" must be a bare lowercase hostname',
    'salon: session loginUrl must be https and on one of its domains',
    'salon: baseUrl must be https and on one of the session domains',
    'salon: signedIn.url must be on one of the session domains',
    'salon: session form needs exactly one selector per field',
  ])
})

test('instance validation: https samples, a clean path, no static baseUrl, API keys and sessions only', () => {
  const ok = { ...template, baseUrl: undefined, instance: { label: 'Address', example: 'https://x.example', path: '/api' } }
  expect(validateConnector(ok)).toEqual([])
  const bad = { ...template, instance: { label: ' ', example: 'http://x.example', default: 'https://x.example?q=1', path: 'api/' } }
  expect(validateConnector(bad)).toEqual([
    'example: instance needs a label',
    'example: instance.example must be an https URL',
    'example: instance.default must be an https URL',
    'example: instance.path must start with / and not end with /',
    'example: a connector with an instance takes its base URL from it: drop baseUrl',
  ])
  // A session on an instance: the instance's host joins domains, and loginUrl and signedIn.url may be paths on it.
  const onInstance = { ...salon, baseUrl: undefined, instance: ok.instance, auth: { ...salon.auth, domains: [], loginUrl: '/login', signedIn: { url: '/home' } } }
  expect(validateConnector(onInstance)).toEqual([])
  expect(validateConnector({ ...onInstance, auth: { ...onInstance.auth, loginUrl: '//evil.example/login', signedIn: { url: 'https://evil.example/' } } })).toEqual([
    'salon: session loginUrl must be https and on one of its domains, or a path on the instance',
    'salon: signedIn.url must be on one of the session domains',
  ])
  expect(validateConnector({ ...salon, baseUrl: undefined, auth: { ...salon.auth, domains: [], loginUrl: '/login' } })).toEqual([
    'salon: session auth needs at least one domain',
    'salon: session loginUrl must be https and on one of its domains',
  ])
  const oauthInstance = { ...ok, auth: { kind: 'oauth2' as const, authorizeUrl: 'https://a.example', tokenUrl: 'https://a.example', scopes: [] } }
  expect(validateConnector(oauthInstance)).toEqual(["example: instance is supported for api_key, session and oauth2({ discover: 'mcp' }) auth only so far"])
  const clash = { ...ok, auth: apiKey({ fields: z.object({ instance: z.string() }), header: 'X', format: '{instance}' }) }
  expect(validateConnector(clash)).toEqual(['example: a field named "instance" would clash with the instance address'])
})

test('mcp: an https url, or the instance address; discovery needs mcp', () => {
  const scopes = { ...template.scopes, 'example:mcp': 'm' }
  const discover = { kind: 'oauth2' as const, discover: 'mcp' as const }
  expect(validateConnector({ ...template, scopes, auth: discover, mcp: { url: 'https://mcp.example/mcp' } })).toEqual([])
  expect(validateConnector({ ...template, scopes, auth: discover, baseUrl: undefined, instance: { label: 'Address', example: 'https://mcp.example' }, mcp: {} })).toEqual([])
  expect(validateConnector({ ...template, scopes, mcp: { url: 'http://mcp.example/mcp' } })).toEqual(['example: mcp.url must be an https URL'])
  expect(validateConnector({ ...template, scopes, mcp: {} })).toEqual(['example: mcp.url must be an https URL'])
  expect(validateConnector({ ...template, scopes, baseUrl: undefined, instance: { label: 'Address', example: 'https://mcp.example' }, mcp: { url: 'https://mcp.example' } })).toEqual([
    'example: mcp.url comes from the instance address: drop it',
  ])
  expect(validateConnector({ ...template, mcp: { url: 'https://mcp.example' } })).toEqual(['example: mcp needs the "example:mcp" scope'])
  expect(validateConnector({ ...template, auth: discover })).toEqual(["example: oauth2({ discover: 'mcp' }) needs mcp: discovery starts at its URL"])
})

test('proxy.allow takes GET patterns of URL-safe segments only', () => {
  const scopes = { ...template.scopes, 'example:proxy': 'p' }
  const bad = { ...template, scopes, proxy: { allow: ['GET /ok/*/x', 'POST /a', 'GET /a/../b', 'GET /a/**', 'GET /a?x=1'] } }
  expect(validateConnector(bad)).toEqual([
    'example: proxy.allow "POST /a" must match /^GET (\\/([\\w~-][\\w.~-]*|\\*))+$/',
    'example: proxy.allow "GET /a/../b" must match /^GET (\\/([\\w~-][\\w.~-]*|\\*))+$/',
    'example: proxy.allow "GET /a/**" must match /^GET (\\/([\\w~-][\\w.~-]*|\\*))+$/',
    'example: proxy.allow "GET /a?x=1" must match /^GET (\\/([\\w~-][\\w.~-]*|\\*))+$/',
  ])
})

test('api_key validation: where the key goes, and which fields it uses', () => {
  const fields = z.object({ email: z.string(), token: z.string() })
  const at = (auth: Parameters<typeof apiKey>[0]) => validateConnector({ ...template, auth: apiKey(auth) })
  // Trello (two query parameters), Twilio and Jira (Basic), a header map: all fine.
  expect(at({ fields, query: { key: '{email}', token: '{token}' } })).toEqual([])
  expect(at({ fields, basic: { user: '{email}/token', pass: '{token}' } })).toEqual([])
  expect(at({ fields, headers: { 'X-Api-Key': '{token}', 'X-Api-User': '{email}' }, query: { v: '2' } })).toEqual([])
  expect(at({ fields })).toEqual(['example: api_key auth needs header, headers, query or basic'])
  expect(at({ fields, header: 'X-Key', query: { k: '{token}' } })).toEqual(['example: api_key header and format go together'])
  expect(at({ fields, headers: { 'Bad Name': '{token}' } })).toEqual(['example: api_key header "bad name" is not a valid header name'])
  expect(at({ fields, header: 'X-Key', format: '{token}', headers: { 'x-key': '{email}' } })).toEqual(['example: api_key sets a header twice'])
  expect(at({ fields, headers: { Authorization: 'x {token}' }, basic: { user: '{email}', pass: '{token}' } })).toEqual([
    'example: api_key basic sets Authorization: drop the Authorization header',
  ])
  expect(at({ fields, basic: { user: 'a:{email}', pass: '{token}' } })).toEqual(['example: api_key basic user may not contain ":"'])
  expect(at({ fields, query: { '': '{token}' } })).toEqual(['example: api_key query parameter names may not be empty'])
  expect(at({ fields, query: {} })).toEqual(['example: api_key auth sends no {field}: no key would reach the upstream'])
  expect(at({ fields, headers: { 'X-Version': '2' } })).toEqual(['example: api_key auth sends no {field}: no key would reach the upstream'])
  expect(at({ fields, query: { key: '{secret}' } })).toEqual(['example: api_key template "{secret}" uses undeclared field "secret"'])
})
