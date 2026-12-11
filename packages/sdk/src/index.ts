// The connector contract. A connector is a declaration: how to authenticate,
// how to tell which account a credential belongs to, and what it exposes
// (typed actions, synced streams, a raw passthrough, an MCP upstream).
// The server owns every flow that touches secrets. Connector code only ever
// gets a ctx whose fetch is already signed and refreshed.
import type { z } from 'zod'

export { z } from 'zod'

// ---- Auth strategies (closed set; a new kind = a constructor here + a
// strategy in apps/server/src/auth-strategies) -------------------------------

export type OAuth2Static = {
  kind: 'oauth2'
  authorizeUrl: string
  tokenUrl: string
  scopes: string[]
  scopeSeparator?: string // default ' '
  pkce?: boolean // default true
  authorizeParams?: Record<string, string>
}

/** MCP servers: discover the authorization server from the resource, register
 * a client dynamically, then run PKCE (MCP authorization spec). Needs `mcp`: discovery
 * starts at its URL. */
export type OAuth2Mcp = { kind: 'oauth2'; discover: 'mcp' }

export type OAuth2Auth = OAuth2Static | OAuth2Mcp

export type ApiKeyAuth = {
  kind: 'api_key'
  /** What the connect form asks for. Rendered by the web app from JSON Schema. */
  fields: z.ZodObject<Record<string, z.ZodString>>
  // Where the key goes: any of these, at least one. Every value is a template whose {field}
  // placeholders are filled from `fields`.
  /** One header to set on every upstream request, e.g. 'Authorization'. Needs `format`. */
  header?: string
  /** The header's value, e.g. 'Bearer {key}'. */
  format?: string
  /** Several headers, name -> value, e.g. { 'X-Api-Key': '{key}', 'X-Api-User': '{user}' }. */
  headers?: Record<string, string>
  /** Query parameters added to every upstream URL, name -> value, e.g. Trello's { key: '{key}', token: '{token}' }.
   * They replace a parameter of the same name in the URL, and a response's `url` is blank, so the hub never hands them to
   * connector code (an upstream that echoes its request URL in a body still can). */
  query?: Record<string, string>
  /** HTTP Basic: `Authorization: Basic base64(user:pass)`, e.g. { user: '{email}/token', pass: '{token}' }. */
  basic?: { user: string; pass: string }
}

/** Sites with no usable API: the person signs in inside a browser that runs on
 * the server, and the server keeps the resulting cookies, encrypted, as the
 * credential. See docs/adr/0005-browser-sessions.md. */
export type SessionAuth = {
  kind: 'session'
  /** Where sign-in starts. Must be https and on one of `domains`. With an `instance`,
   * a path (e.g. '/login') appended to the connection's base URL instead. */
  loginUrl: string
  /** Domains the session lives on, subdomains included, e.g. ['booksy.com'].
   * Cookies are kept for these only, and the browser may navigate only here, so
   * list the identity provider too if sign-in redirects to one. With an `instance`,
   * the instance's host joins them, and this list may be empty. */
  domains: string[]
  /** How the server tells a live session from a dead one, at sign-in and before
   * each use: a cookie that exists only when signed in, or a URL prefix the
   * browser lands on (instead of the login page) when it opens loginUrl. With an
   * `instance`, the URL may be a path, as loginUrl. */
  signedIn: { cookie: string } | { url: string }
  /** Optional unattended re-sign-in, for sites without MFA or captchas. The
   * person enters these fields once; they are encrypted with the cookies, and
   * the server (never connector code) types them into `selectors` and clicks
   * `submit` when the session has expired. */
  form?: {
    fields: z.ZodObject<Record<string, z.ZodString>>
    /** Field name -> CSS selector of its input. */
    selectors: Record<string, string>
    submit: string
  }
}

export type Auth = OAuth2Auth | ApiKeyAuth | SessionAuth

export const oauth2 = (config: Omit<OAuth2Static, 'kind'> | Omit<OAuth2Mcp, 'kind'>): OAuth2Auth =>
  ({ kind: 'oauth2', ...config }) as OAuth2Auth

export const apiKey = (config: Omit<ApiKeyAuth, 'kind'>): ApiKeyAuth => ({ kind: 'api_key', ...config })

export const session = (config: Omit<SessionAuth, 'kind'>): SessionAuth => ({ kind: 'session', ...config })

// ---- Runtime context --------------------------------------------------------

export interface Ctx {
  connectionId: string
  workspaceId: string
  /** Signed fetch. Relative URLs resolve against the connector's baseUrl. For
   * session auth it sends the session's cookies and keeps any the site sets. */
  fetch(url: string, init?: RequestInit): Promise<Response>
  /** fetch + throw UpstreamError on non-2xx + parse JSON. An empty body (a 204) is null. */
  json<T = unknown>(url: string, init?: RequestInit): Promise<T>
  /** Session auth only (throws otherwise): run `fn` in a signed-in browser page
   * on the server. Prefer `fetch` when the site works without JavaScript; it is
   * far cheaper. */
  browser<T>(fn: (page: BrowserPage) => Promise<T>): Promise<T>
  /** Actions with `revision: true` only: the revision the caller read (its If-Match header), when it sent one.
   * The action must not write if the item's current revision differs: it throws RevisionMismatch instead. */
  ifMatch?: string
}

/** A page in the connection's own browser context, already signed in. It is
 * narrow on purpose: no cookies, storage, script evaluation or CDP, and any URL
 * outside the connector's `domains` is refused. */
export interface BrowserPage {
  goto(url: string): Promise<void>
  url(): string
  click(selector: string): Promise<void>
  fill(selector: string, value: string): Promise<void>
  /** The element's text content; waits for it to appear. */
  text(selector: string): Promise<string>
  /** Runs `trigger`, then returns the JSON body of the first response whose URL
   * starts with `urlPrefix`. For single-page apps whose data arrives over XHR. */
  json<T = unknown>(urlPrefix: string, trigger: () => Promise<void>): Promise<T>
}

/** The upstream answered with a non-2xx status. ctx.json throws it; a connector that
 * reads ctx.fetch itself throws it too, so the gateway can answer in the same status class. */
export class UpstreamError extends Error {
  status: number
  /** On a 429: the seconds the upstream asked us to wait, when it said. */
  retryAfter?: number
  constructor(status: number, message: string, retryAfter?: number) {
    super(message)
    this.status = status
    if (retryAfter !== undefined) this.retryAfter = retryAfter
  }
}

/** The item changed since the revision the caller sent (ctx.ifMatch). The gateway answers 412
 * revision_mismatch with `current`, and nothing may have been written upstream. */
export class RevisionMismatch extends Error {
  current: string
  constructor(current: string) {
    super('The item changed since that revision.')
    this.current = current
  }
}

export type Identity = { externalId: string; name: string }

// ---- What a connector exposes ---------------------------------------------

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface Action<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> {
  method: Method
  /** Mounted at /v1/{connectorId}/{connectionId}{path}. */
  path: string
  /** A Mindspace token scope this connector declares, e.g. 'gmail:read'. */
  scope: string
  summary?: string
  /** Query string for GET, JSON body otherwise. */
  input?: I
  output?: O
  /** Writes: the caller must send Idempotency-Key. Default true for non-GET. */
  idempotent?: boolean
  /** Deletes: the caller must send Confirm: true. */
  confirm?: boolean
  /** Writes to an existing item: honours If-Match. The gateway hands the header to run() as ctx.ifMatch;
   * a request with If-Match to an action without this gets 400 revision_not_supported. */
  revision?: boolean
  run(ctx: Ctx, input: z.infer<I>): Promise<z.infer<O>>
}

export const action = <I extends z.ZodType, O extends z.ZodType>(a: Action<I, O>) => a

export type SyncRecord = { externalId: string; data: unknown; deleted?: boolean }

export interface Stream {
  /** The Mindspace token scope that reads its records (GET /v1/connections/{id}/records/{stream}), e.g. 'gmail:read'. */
  scope: string
  /** How often the worker runs it: a number and s, m, h or d, e.g. '15m'. At least a minute. */
  every: string
  /** One page. Return done: false to be called again straight away with the new cursor.
   * The cursor is saved with each page's records, and null starts a full sync again. */
  run(ctx: Ctx, cursor: unknown): Promise<{ records: SyncRecord[]; cursor: unknown; done: boolean }>
}

export const stream = (s: Stream) => s

/** A stream's `every` in milliseconds, or NaN if it isn't one. */
export function everyMs(every: string): number {
  const [, n, unit] = /^(\d+)(s|m|h|d)$/.exec(every) ?? []
  return n ? Number(n) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit as 's'] : NaN
}

/** The person supplies the service's address: self-hosted apps, per-tenant sites.
 * The connect form asks for it, the server checks it (https, a public address)
 * and it becomes the connection's base URL: the address plus `path`. */
export type Instance = {
  /** The form field's label, e.g. 'Karakeep address'. */
  label: string
  /** A sample address shown as a hint, e.g. 'https://karakeep.example.com'. */
  example: string
  /** Prefilled, e.g. the vendor's hosted service. */
  default?: string
  /** Appended to the address to make the base URL, e.g. '/api/v1'. */
  path?: string
}

export interface Connector {
  /** Lowercase slug; becomes the URL segment and the scope namespace. */
  id: string
  name: string
  auth: Auth
  /** Where relative ctx.fetch URLs go. Not with `instance`, which supplies it per connection. */
  baseUrl?: string
  instance?: Instance
  /** Required: which upstream account is this? Drives multi-account dedupe. */
  identify(ctx: Ctx): Promise<Identity>
  /** Mindspace token scopes, 'area:read|write|delete|proxy|mcp' -> description. */
  scopes: Record<string, string>
  actions?: Record<string, Action<any, any>>
  streams?: Record<string, Stream>
  /**
   * Raw passthrough under /v1/{id}/{connectionId}/proxy/*. Opt-in, allowlisted: each pattern is
   * 'GET /path', where * matches one path segment. The query string passes through. Only GET for now:
   * a proxied write would need idempotency for a streamed response.
   */
  proxy?: { allow: string[] }
  /** MCP upstream (streamable HTTP) proxied at /mcp/{connectionId}. With an `instance`, omit `url`:
   * the address the person enters is the MCP endpoint. */
  mcp?: { url?: string }
}

export const defineConnector = <C extends Connector>(c: C) => c

// ---- Validation (run by the registry test and at server start) -------------

const ID = /^[a-z][a-z0-9-]*$/
const SCOPE = /^[a-z][a-z0-9-]*:(read|write|delete|proxy|mcp)$/
// 'GET /a/<star>/b': GET only, and segments of URL-safe characters (not starting with a dot) or a lone star.
const PROXY_ALLOW = /^GET (\/([\w~-][\w.~-]*|\*))+$/

export function validateConnector(c: Connector): string[] {
  const errors: string[] = []
  const at = (msg: string) => errors.push(`${c.id}: ${msg}`)
  if (!ID.test(c.id)) at(`id must match ${ID}`)
  for (const s of Object.keys(c.scopes)) if (!SCOPE.test(s)) at(`scope "${s}" must match ${SCOPE}`)
  const seen = new Set<string>()
  for (const [name, a] of Object.entries(c.actions ?? {})) {
    if (!(a.scope in c.scopes)) at(`action ${name} uses undeclared scope "${a.scope}"`)
    if (!a.path.startsWith('/')) at(`action ${name} path must start with /`)
    if (a.path.startsWith('/proxy')) at(`action ${name} path /proxy is reserved`)
    if (a.path.includes(':')) at(`action ${name}: path parameters are not supported yet; pass ids in input`)
    const key = `${a.method} ${a.path}`
    if (seen.has(key)) at(`duplicate route ${key}`)
    seen.add(key)
    if (a.revision && a.method === 'GET') at(`action ${name}: revision is for writes`)
    if (a.method === 'DELETE' && !a.confirm) at(`action ${name} is a DELETE and must set confirm: true`)
    if (a.method === 'DELETE' && !a.scope.endsWith(':delete')) at(`action ${name} is a DELETE and must use a delete scope`)
    else if (a.method !== 'GET' && !/:(write|delete)$/.test(a.scope)) at(`action ${name} is a write and must use a write or delete scope`)
  }
  for (const [name, s] of Object.entries(c.streams ?? {})) {
    if (!ID.test(name)) at(`stream ${name}: name must match ${ID}`)
    if (!Object.hasOwn(c.scopes, s.scope)) at(`stream ${name} uses undeclared scope "${s.scope}"`)
    if (!(everyMs(s.every) >= 60_000)) at(`stream ${name}: every must be like '15m' and at least a minute`)
  }
  if (c.instance) errors.push(...validateInstance(c).map((e) => `${c.id}: ${e}`))
  if (c.auth.kind === 'api_key') errors.push(...validateApiKey(c.auth).map((e) => `${c.id}: ${e}`))
  if (c.auth.kind === 'session') errors.push(...validateSession(c.auth, c.baseUrl, !!c.instance).map((e) => `${c.id}: ${e}`))
  if (c.proxy && !(`${c.id}:proxy` in c.scopes)) at(`proxy needs the "${c.id}:proxy" scope`)
  for (const p of c.proxy?.allow ?? []) if (!PROXY_ALLOW.test(p)) at(`proxy.allow "${p}" must match ${PROXY_ALLOW}`)
  if (c.mcp && !(`${c.id}:mcp` in c.scopes)) at(`mcp needs the "${c.id}:mcp" scope`)
  if (c.mcp && !c.instance && !httpsUrl(c.mcp.url)) at('mcp.url must be an https URL')
  if (c.mcp?.url !== undefined && c.instance) at('mcp.url comes from the instance address: drop it')
  if (c.auth.kind === 'oauth2' && 'discover' in c.auth && !c.mcp) at("oauth2({ discover: 'mcp' }) needs mcp: discovery starts at its URL")
  return errors
}

const httpsUrl = (s: string | undefined) => {
  try {
    const u = new URL(s ?? '')
    return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash
  } catch {
    return false
  }
}

function validateInstance(c: Connector): string[] {
  const i = c.instance!
  const errors: string[] = []
  if (!i.label.trim()) errors.push('instance needs a label')
  if (!httpsUrl(i.example)) errors.push('instance.example must be an https URL')
  if (i.default !== undefined && !httpsUrl(i.default)) errors.push('instance.default must be an https URL')
  if (i.path !== undefined && !/^\/[^?#]*[^/?#]$/.test(i.path)) errors.push('instance.path must start with / and not end with /')
  if (c.baseUrl) errors.push('a connector with an instance takes its base URL from it: drop baseUrl')
  if (c.auth.kind === 'api_key' && 'instance' in c.auth.fields.shape) errors.push('a field named "instance" would clash with the instance address')
  // MCP discovery registers a client per server, so it works with an instance. ponytail: instance + static
  // OAuth (per-instance app registration) waits for its first connector.
  if (c.auth.kind === 'oauth2' && !('discover' in c.auth)) errors.push("instance is supported for api_key, session and oauth2({ discover: 'mcp' }) auth only so far")
  return errors
}

const TOKEN = /^[!#$%&'*+.^_`|~\w-]+$/ // an HTTP header name

function validateApiKey(a: ApiKeyAuth): string[] {
  const errors: string[] = []
  const headers: [string, string][] = [...(a.header !== undefined ? [[a.header, a.format ?? ''] as [string, string]] : []), ...Object.entries(a.headers ?? {})]
  const templates = [...headers.map(([, v]) => v), ...Object.values(a.query ?? {}), ...(a.basic ? [a.basic.user, a.basic.pass] : [])]
  if (!headers.length && !a.query && !a.basic) errors.push('api_key auth needs header, headers, query or basic')
  else if (!templates.some((t) => /\{\w+\}/.test(t))) errors.push('api_key auth sends no {field}: no key would reach the upstream')
  if ((a.header === undefined) !== (a.format === undefined)) errors.push('api_key header and format go together')
  const names = headers.map(([n]) => n.toLowerCase())
  for (const n of names) if (!TOKEN.test(n)) errors.push(`api_key header "${n}" is not a valid header name`)
  if (new Set(names).size < names.length) errors.push('api_key sets a header twice')
  if (a.basic && names.includes('authorization')) errors.push('api_key basic sets Authorization: drop the Authorization header')
  if (a.basic?.user.replace(/\{\w+\}/g, '').includes(':')) errors.push('api_key basic user may not contain ":"')
  for (const n of Object.keys(a.query ?? {})) if (!n) errors.push('api_key query parameter names may not be empty')
  for (const t of templates) for (const [, f] of t.matchAll(/\{(\w+)\}/g)) if (!Object.hasOwn(a.fields.shape, f!)) errors.push(`api_key template "${t}" uses undeclared field "${f}"`)
  return errors
}

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/

/** Is `url` https and on one of `domains` (subdomains included)? */
export function inSessionDomains(url: string, domains: string[]): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  return u.protocol === 'https:' && domains.some((d) => u.hostname === d || u.hostname.endsWith(`.${d}`))
}

/** With an instance, the instance's host joins `domains` and URLs may be paths on it. */
function validateSession(a: SessionAuth, baseUrl: string | undefined, instance: boolean): string[] {
  const errors: string[] = []
  const ok = (url: string) => inSessionDomains(url, a.domains) || (instance && /^\/(?!\/)/.test(url))
  if (a.domains.length === 0 && !instance) errors.push('session auth needs at least one domain')
  for (const d of a.domains) if (!DOMAIN.test(d)) errors.push(`session domain "${d}" must be a bare lowercase hostname`)
  if (!ok(a.loginUrl)) errors.push(`session loginUrl must be https and on one of its domains${instance ? ', or a path on the instance' : ''}`)
  if (baseUrl && !inSessionDomains(baseUrl, a.domains)) errors.push('baseUrl must be https and on one of the session domains')
  if ('url' in a.signedIn && !ok(a.signedIn.url)) errors.push('signedIn.url must be on one of the session domains')
  if (a.form) {
    const fields = Object.keys(a.form.fields.shape).sort().join()
    if (Object.keys(a.form.selectors).sort().join() !== fields) errors.push('session form needs exactly one selector per field')
  }
  return errors
}
