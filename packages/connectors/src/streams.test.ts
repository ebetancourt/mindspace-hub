// The Google and Todoist streams against the verify skill's fake upstream: a full
// sync, then an incremental one from the saved cursor, then an expired cursor.
import type { Ctx, Stream, SyncRecord } from '@mindspace-hub/sdk'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { startFakeUpstream } from '../../../.claude/skills/verify-mindspace-hub/fake-upstream.ts'
import google from './google/index.ts'
import todoist from './todoist/index.ts'

let fake: Awaited<ReturnType<typeof startFakeUpstream>>
beforeAll(async () => {
  fake = await startFakeUpstream()
})
afterAll(() => fake.close())

/** A token from the fake's OAuth flow, and a ctx that signs with it, as the server's would. */
async function ctxFor(provider: 'google' | 'todoist', account = 'ada@example.com'): Promise<Ctx> {
  const redirect = 'http://app.test/cb'
  const consent = await fetch(`${fake.url}/${provider}/consent`, {
    method: 'POST',
    body: new URLSearchParams({ decision: 'allow', account, redirect_uri: redirect, client_id: `fake-${provider}-client`, state: 's' }),
    redirect: 'manual',
  })
  const code = new URL(consent.headers.get('location')!).searchParams.get('code')!
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: `fake-${provider}-client`, client_secret: `fake-${provider}-secret` })
  const { access_token } = (await (await fetch(`${fake.url}/${provider}/token`, { method: 'POST', body })).json()) as { access_token: string }
  const signed = (url: string, init?: RequestInit) => fetch(`${fake.url}/${provider}${url}`, { ...init, headers: { authorization: `Bearer ${access_token}` } })
  return {
    connectionId: 'c',
    workspaceId: 'w',
    fetch: signed,
    json: async (url, init) => {
      const res = await signed(url, init)
      if (!res.ok) throw new Error(`${url} returned ${res.status}`)
      return res.json()
    },
    browser: () => Promise.reject(new Error('no browser')),
  }
}

/** What the worker does: run until done, collecting records. */
async function drain(stream: Stream, ctx: Ctx, cursor: unknown) {
  const records: SyncRecord[] = []
  for (let page = 0; page < 10; page++) {
    const r = await stream.run(ctx, cursor)
    records.push(...r.records)
    cursor = r.cursor
    if (r.done) return { cursor, records: records.map((x) => (x.deleted ? `-${x.externalId}` : x.externalId)) }
  }
  throw new Error('never done')
}

describe('google', () => {
  test('gmail: 30 days of messages, then the history feed; an expired history id starts over', async () => {
    const ctx = await ctxFor('google')
    const full = await drain(google.streams.gmail, ctx, null)
    expect(full).toEqual({ cursor: { historyId: '100' }, records: ['m1', 'm2', 'm3'] })
    expect(await drain(google.streams.gmail, ctx, full.cursor)).toEqual({ cursor: { historyId: '101' }, records: ['m101', '-m1'] })
    expect(await google.streams.gmail.run(ctx, { historyId: '5' })).toEqual({ records: [], cursor: null, done: false })
  })

  test('calendar: events, then the sync token; cancelled events are tombstones; an expired token starts over', async () => {
    const ctx = await ctxFor('google')
    const full = await drain(google.streams.calendar, ctx, null)
    expect(full).toEqual({ cursor: { syncToken: 'cs-1' }, records: ['e1', 'e2'] })
    expect(await drain(google.streams.calendar, ctx, full.cursor)).toEqual({ cursor: { syncToken: 'cs-2' }, records: ['e3', '-e1'] })
    expect(await google.streams.calendar.run(ctx, { syncToken: 'cs-expired' })).toEqual({ records: [], cursor: null, done: false })
    expect(await drain(google.streams.calendar, ctx, { syncToken: 'cs-paged' })).toEqual({ cursor: { syncToken: 'cs-9' }, records: ['e8', '-e9'] })
  })

  test('drive: every file, then the changes feed from the token taken first', async () => {
    const ctx = await ctxFor('google')
    const full = await drain(google.streams.drive, ctx, null)
    expect(full).toEqual({ cursor: { changes: 'dc-1' }, records: ['f1', 'f2'] })
    expect(await drain(google.streams.drive, ctx, full.cursor)).toEqual({ cursor: { changes: 'dc-2' }, records: ['f3', '-f1'] })
  })

  test('an upstream failure throws, naming the request but not the token', async () => {
    const ctx = await ctxFor('google', 'syncfail@example.com')
    await expect(google.streams.calendar.run(ctx, null)).rejects.toThrow('google: GET /calendar/v3/calendars/primary/events returned 500')
  })
})

test('todoist: tasks and projects from their own sync tokens, deletions as tombstones', async () => {
  const ctx = await ctxFor('todoist')
  const tasks = await drain(todoist.streams.tasks, ctx, null)
  expect(tasks).toEqual({ cursor: { syncToken: 'st-1' }, records: ['t1', 't2', 't3'] })
  expect(await drain(todoist.streams.tasks, ctx, tasks.cursor)).toEqual({ cursor: { syncToken: 'st-2' }, records: ['t4', '-t1'] })
  expect((await drain(todoist.streams.projects, ctx, null)).records).toEqual(['p1', 'p2', 'p3'])
})
