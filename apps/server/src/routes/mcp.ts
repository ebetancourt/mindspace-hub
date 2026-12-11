// Mindspace Hub as one MCP server (#23): POST /mcp, streamable HTTP, stateless, JSON responses.
// Every connector action the token may call is a tool `<connectorId>.<action>` with a `connectionId`
// argument. A tool call is the gateway route itself, run through app.inject with the caller's own
// bearer token, so scope, the connection allowlist, validation, Confirm, Idempotency-Key and the audit
// row are exactly the REST gateway's: MCP cannot do anything the token couldn't do over /v1.
import { connectors } from '@mindspace-hub/connectors'
import { schema, withTenant } from '@mindspace-hub/db'
import type { Action, Connector } from '@mindspace-hub/sdk'
import { z } from 'zod'
import type { App, Deps } from '../app.ts'
import { type Bearer, bearer } from './tokens.ts'

/** Newest first. A client asking for another gets the newest and decides (MCP lifecycle). No JSON-RPC batches, so no 2025-03-26. */
const VERSIONS = ['2025-11-25', '2025-06-18']
const INSTRUCTIONS =
  'Each tool is one action on a connected account. Pass connectionId (the tool lists the ones this token may use). ' +
  'Writes need an idempotencyKey: a new one per write, the same one when retrying it. ' +
  'Deletions also need confirm: true, which you set only after the person has confirmed.'

type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

export async function mcpRoutes(app: App, deps: Deps) {
  const { authenticate } = bearer(deps)
  // Stateless: no SSE stream to open (GET) and no session to end (DELETE).
  app.route({
    method: ['GET', 'DELETE'],
    url: '/mcp',
    config: { bearerOnly: true },
    schema: { hide: true },
    handler: (_req, reply) => reply.code(405).header('allow', 'POST').send({ error: 'method_not_allowed' }),
  })
  app.post('/mcp', {
    config: { bearerOnly: true },
    schema: { hide: true },
    onRequest: authenticate(), // any live token; each tool checks its own scope
    // A body Fastify couldn't parse (400: -32700) or take (415, 413: -32600); anything else is ours (500, never its message).
    errorHandler: (err: { statusCode?: number }, req, reply) => {
      const status = err.statusCode ?? 500
      if (status < 500) return reply.code(status).send(rpcError(null, status === 400 ? -32700 : -32600, 'Send one JSON-RPC message as application/json.'))
      req.log.error({ err }, 'mcp: unexpected error')
      return reply.code(500).send(rpcError(null, -32603, 'Internal error.'))
    },
    handler: async (req, reply) => {
      const msg = req.body as Rpc
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') return reply.code(400).send(rpcError(null, -32600, 'Send one JSON-RPC 2.0 message.'))
      if (typeof msg.method !== 'string' || msg.id === undefined) return reply.code(202).send() // a notification or a response: nothing to answer
      const id = msg.id
      const params = (msg.params ?? {}) as Record<string, unknown>
      const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result })
      switch (msg.method) {
        case 'initialize': {
          const asked = params.protocolVersion as string
          return ok({
            protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'mindspace-hub', title: 'Mindspace Hub', version: '0.0.0' },
            instructions: INSTRUCTIONS,
          })
        }
        case 'ping':
          return ok({})
        case 'tools/list':
          return ok({ tools: await toolsFor(deps, req.bearer!) })
        case 'tools/call': {
          const [connectorId, actionName] = splitName(params.name)
          const c = connectors.find((x) => x.id === connectorId)
          const a = c?.actions && Object.hasOwn(c.actions, actionName) ? c.actions[actionName] : undefined
          if (!c || !a) return rpcError(id, -32602, `Unknown tool: ${typeof params.name === 'string' ? params.name : typeof params.name}`)
          return ok(await call(app, req.headers.authorization!, req.ip, c, a, params.arguments))
        }
        default:
          return rpcError(id, -32601, `Unknown method: ${msg.method}`)
      }
    },
  })
}

const splitName = (name: unknown): [string, string] => {
  const s = typeof name === 'string' ? name : ''
  const dot = s.indexOf('.')
  return dot < 0 ? [s, ''] : [s.slice(0, dot), s.slice(dot + 1)]
}

/** The token's tools: an action is listed when the token holds its scope and may use at least one of its connector's connections. */
async function toolsFor({ db }: Deps, t: Bearer) {
  const { connections } = schema
  const rows = await withTenant(db, t.workspaceId, (tx) =>
    tx.select({ id: connections.id, connectorId: connections.connectorId, displayName: connections.displayName, label: connections.label }).from(connections).orderBy(connections.createdAt),
  )
  const usable = rows.filter((r) => !t.connectionIds || t.connectionIds.includes(r.id))
  return connectors.flatMap((c) => {
    const conns = usable.filter((r) => r.connectorId === c.id)
    if (!conns.length) return []
    return Object.entries(c.actions ?? {})
      .filter(([, a]) => t.scopes.includes(a.scope))
      .map(([name, a]) => {
        const write = a.method !== 'GET'
        const idempotent = write && a.idempotent !== false
        const input = a.input && (({ $schema: _, ...s }) => s)(z.toJSONSchema(a.input, { io: 'input', unrepresentable: 'any' }))
        return {
          name: `${c.id}.${name}`,
          title: `${c.name}: ${a.summary}`,
          description: [`${a.summary}.`, idempotent && 'Send an idempotencyKey.', a.confirm && 'Destructive: needs confirm: true, set only after the person confirmed.'].filter(Boolean).join(' '),
          inputSchema: {
            type: 'object',
            properties: {
              connectionId: { type: 'string', enum: conns.map((r) => r.id), description: `The ${c.name} account: ${conns.map((r) => `${r.id} is ${r.label ? `${r.label} (${r.displayName})` : r.displayName}`).join('; ')}.` },
              ...(input && { input }),
              ...(idempotent && { idempotencyKey: { type: 'string', minLength: 1, maxLength: 255, description: 'A new key per write; the same key when retrying it returns the stored result instead of writing twice.' } }),
              ...(a.confirm && { confirm: { type: 'boolean', description: 'true only after the person confirmed this.' } }),
              ...(a.revision && { expectedRevision: { type: 'string', minLength: 1, maxLength: 255, description: "The item's revision from your last read (an argument of its own, not inside input): the write is refused if the item has changed since." } }),
            },
            required: ['connectionId', ...(idempotent ? ['idempotencyKey'] : [])],
            additionalProperties: false,
          },
          annotations: { readOnlyHint: !write, destructiveHint: write && !!a.confirm, idempotentHint: !write || idempotent, openWorldHint: true },
        }
      })
  })
}

const Args = z.strictObject({ // as advertised (additionalProperties: false): a field outside `input` is an error, not silently dropped
  connectionId: z.uuid(),
  input: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().optional(),
  confirm: z.boolean().optional(),
  expectedRevision: z.string().optional(),
})

/** One tool call: the gateway route, injected with the caller's token. Its JSON body is the tool result; a 4xx or 5xx is an error result. */
async function call(app: App, authorization: string, ip: string, c: Connector, a: Action, raw: unknown) {
  const args = Args.safeParse(raw ?? {})
  if (!args.success) return refused({ error: 'invalid_request', message: z.prettifyError(args.error) })
  const { connectionId, input = {}, idempotencyKey, confirm, expectedRevision } = args.data
  // Misplaced inside `input` (or an item's `revision` sent back in it), the action's schema would strip it and the write
  // would land unconditionally.
  if (Object.hasOwn(input, 'expectedRevision') || (a.revision && Object.hasOwn(input, 'revision'))) {
    return refused({ error: 'invalid_request', message: 'Pass the revision as expectedRevision, beside input, not inside it.' })
  }
  const get = a.method === 'GET'
  // ponytail: GET inputs are flat strings today; an array or object field would need its own query encoding.
  const query = get ? new URLSearchParams(Object.entries(input).flatMap(([k, v]) => (v == null ? [] : [[k, String(v)]]))).toString() : ''
  // ponytail: the injected call counts against the client's request budget again (same address), so an MCP client gets half of it.
  const res = await app.inject({
    method: a.method,
    url: `/v1/${c.id}/${connectionId}${a.path}${query && `?${query}`}`,
    remoteAddress: ip,
    headers: {
      authorization,
      ...(idempotencyKey !== undefined && { 'idempotency-key': idempotencyKey }),
      ...(confirm === true && { confirm: 'true' }),
      ...(expectedRevision !== undefined && { 'if-match': expectedRevision }),
    },
    ...(!get && { payload: input }),
  })
  if (res.statusCode < 400) return { content: [{ type: 'text', text: res.body || 'null' }] }
  const err = JSON.parse(res.body) as { error: string; message?: string }
  return refused({ ...err, message: ARG_HINTS[err.error] ?? err.message })
}

/** The gateway's messages name its headers; over MCP they are arguments. */
const ARG_HINTS: Record<string, string> = {
  confirmation_required: 'This deletes data. Ask the person, then call again with confirm: true.',
  idempotency_key_required: 'Send an idempotencyKey (1-255 characters).',
  revision_not_supported: 'This tool does not take expectedRevision.',
  upstream_rate_limited: 'The service is rate limiting this account. Wait retryAfter seconds before calling it again.',
  revision_mismatch: 'The item changed since that revision: read it again (its current revision is in this result), then decide. A retry with the new revision needs a new idempotencyKey.',
}

const refused = (body: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(body) }], isError: true })
