// Contract-test helper: a ctx that records each request and answers with a recorded
// response shaped like the provider's docs. No network, no server.
import type { Action, Ctx } from '@mindspace-hub/sdk'

export type Sent = { method: string; url: string; body?: unknown; contentType?: string; ifMatch?: string }

export function recordingCtx(answer: (req: Sent) => unknown, ifMatch?: string) {
  const sent: Sent[] = []
  const record = (url: string, init?: RequestInit): Sent => {
    const contentType = new Headers(init?.headers).get('content-type') ?? undefined
    const raw = init?.body as string | undefined
    const ifMatchSent = new Headers(init?.headers).get('if-match') ?? undefined
    const req = { method: init?.method ?? 'GET', url, ...(raw !== undefined && { body: contentType?.startsWith('application/json') ? JSON.parse(raw) : raw }), ...(contentType && { contentType }), ...(ifMatchSent && { ifMatch: ifMatchSent }) }
    sent.push(req)
    return req
  }
  const ctx: Ctx = {
    connectionId: 'c',
    workspaceId: 'w',
    fetch: async (url, init) => Response.json(answer(record(url, init))),
    json: async <T,>(url: string, init?: RequestInit) => (answer(record(url, init)) ?? null) as T,
    browser: () => Promise.reject(new Error('no browser')),
    ...(ifMatch !== undefined && { ifMatch }),
  }
  return { ctx, sent }
}

/** Run an action as the gateway does: parse the input, run, check the output schema. `ifMatch` is the caller's If-Match. */
export async function runAction(a: Action, input: unknown, answer: (req: Sent) => unknown, ifMatch?: string) {
  const { ctx, sent } = recordingCtx(answer, ifMatch)
  const out = await a.run(ctx, a.input ? a.input.parse(input) : input)
  return { out: a.output ? a.output.parse(out) : out, sent }
}
