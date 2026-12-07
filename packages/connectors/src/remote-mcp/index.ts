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
  // MCP has no "who am I", so the account is the server (keyed by its address): connecting the same
  // server again replaces the earlier sign-in. ponytail: one account per server address; read the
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
    // A hostile server could answer without end: read at most 64 KiB.
    let text = ''
    const utf8 = new TextDecoder()
    for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
      text += utf8.decode(chunk, { stream: true })
      if (text.length > 65_536) throw new UpstreamError(502, 'remote-mcp: initialize answer over 64 KiB')
    }
    // A JSON body, or one server-sent event carrying it.
    const json = res.headers.get('content-type')?.includes('text/event-stream') ? /^data: ?(.*)$/m.exec(text)?.[1] : text
    const info = (JSON.parse(json ?? 'null') as { result?: { serverInfo?: { name?: string; title?: string } } } | null)?.result?.serverInfo
    const session = res.headers.get('mcp-session-id')
    if (session) await ctx.fetch('', { method: 'DELETE', headers: { 'mcp-session-id': session } }).catch(() => undefined)
    if (!info?.name) throw new Error('remote-mcp: initialize returned no serverInfo.name')
    return { externalId: info.name, name: info.title ?? info.name }
  },
  scopes: {
    'remote-mcp:mcp': 'Use the MCP server’s tools',
  },
})
