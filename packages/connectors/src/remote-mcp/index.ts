import { defineConnector, oauth2, UpstreamError } from '@mindspace-hub/sdk'

// Any remote MCP server with OAuth (Linear's, Notion's, a self-hosted one): the person enters its
// streamable-HTTP address, the server discovers its authorization server and registers a client
// there (MCP authorization), and MCP clients use it through /mcp/{connectionId}.
export default defineConnector({
  id: 'remote-mcp',
  name: 'MCP server',
  auth: oauth2({ discover: 'mcp' }),
  instance: { label: 'MCP server address', example: 'https://mcp.example.com/mcp' },
  mcp: {},
  // MCP has no "who am I", so the account is the server, keyed by its address alone: connecting the
  // same server again replaces the earlier sign-in. ponytail: one account per server address; read the
  // account from the server when MCP gains a way to ask.
  identify: async (ctx) => {
    const res = await ctx.fetch('', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Mindspace Hub', version: '0.1.0' } },
      }),
    })
    if (!res.ok) throw new UpstreamError(res.status, `remote-mcp: initialize returned ${res.status}`)
    // A JSON body, or the server-sent event that carries the answer (a stream may start with others, and stay open).
    type Answer = { id?: unknown; result?: { serverInfo?: { name?: string; title?: string } } }
    const parse = (s: string): Answer | null => {
      try {
        return JSON.parse(s) as Answer
      } catch {
        return null
      }
    }
    const sse = !!res.headers.get('content-type')?.includes('text/event-stream')
    const answerIn = (text: string) => (sse ? [...text.matchAll(/^data: ?(.*)$/gm)].map((m) => parse(m[1]!)).find((a) => a?.id !== undefined) : undefined)
    // A hostile server could answer without end: read at most 64 KiB.
    let text = ''
    let answer: Answer | null | undefined
    const utf8 = new TextDecoder()
    for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
      text += utf8.decode(chunk, { stream: true })
      if (text.length > 65_536) throw new UpstreamError(502, 'remote-mcp: initialize answer over 64 KiB')
      if ((answer = answerIn(text))) break
    }
    answer ??= sse ? answerIn(text) : parse(text)
    const info = answer?.result?.serverInfo
    const session = res.headers.get('mcp-session-id')
    if (session) await ctx.fetch('', { method: 'DELETE', headers: { 'mcp-session-id': session } }).catch(() => undefined)
    if (!info?.name) throw new Error('remote-mcp: initialize returned no serverInfo.name')
    // The address keys the account (one per server), so a server renaming itself is still the same connection.
    return { externalId: 'server', name: (info.title ?? info.name).slice(0, 200) }
  },
  scopes: {
    'remote-mcp:mcp': 'Use the MCP server’s tools',
  },
})
