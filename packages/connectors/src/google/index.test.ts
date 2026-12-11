// Contract tests: each action sends the request Google's reference documents (cited in index.ts)
// and its output schema accepts a response shaped like the reference's examples.
import { RevisionMismatch, UpstreamError } from '@mindspace-hub/sdk'
import { describe, expect, test } from 'vitest'
import { runAction } from '../testing.ts'
import google, { rfc2822 } from './index.ts'

const a = google.actions!
const message = { id: '18c1', threadId: '18c0', labelIds: ['UNREAD', 'Label_1'], snippet: 'Hi' }
const event = { kind: 'calendar#event', id: 'evt1', status: 'confirmed', htmlLink: 'https://www.google.com/calendar/event?eid=x', summary: 'Standup', start: { dateTime: '2026-12-04T09:00:00Z' }, end: { dateTime: '2026-12-04T09:15:00Z' } }
const file = { kind: 'drive#file', id: '1AbC_d-E', name: 'Notes', mimeType: 'text/plain' }

describe('Gmail', () => {
  test('listMessages: GET users/me/messages with the query', async () => {
    const r = await runAction(a.listMessages!, { q: 'is:unread' }, () => ({ messages: [{ id: '1', threadId: '1' }], nextPageToken: 'p2', resultSizeEstimate: 1 }))
    expect(r.sent).toEqual([{ method: 'GET', url: '/gmail/v1/users/me/messages?q=is%3Aunread' }])
    expect(r.out).toMatchObject({ nextPageToken: 'p2' })
    // An empty mailbox has no `messages` key.
    expect((await runAction(a.listMessages!, {}, () => ({ resultSizeEstimate: 0 }))).out).toEqual({ resultSizeEstimate: 0 })
  })

  test('labelMessage: POST messages/{id}/modify with the label ids', async () => {
    const r = await runAction(a.labelMessage!, { id: '18c1', addLabelIds: ['Label_1'], removeLabelIds: ['UNREAD'] }, () => message)
    expect(r.sent).toEqual([{ method: 'POST', url: '/gmail/v1/users/me/messages/18c1/modify', contentType: 'application/json', body: { addLabelIds: ['Label_1'], removeLabelIds: ['UNREAD'] } }])
    expect(r.out).toMatchObject({ id: '18c1', labelIds: ['UNREAD', 'Label_1'] })
  })

  test('archiveMessage: removes INBOX', async () => {
    const r = await runAction(a.archiveMessage!, { id: '18c1' }, () => message)
    expect(r.sent[0]).toMatchObject({ method: 'POST', url: '/gmail/v1/users/me/messages/18c1/modify', body: { removeLabelIds: ['INBOX'] } })
  })

  test('createDraft: POST drafts with a base64url RFC 2822 message', async () => {
    const r = await runAction(a.createDraft!, { to: ['ada@example.com'], cc: ['bob@example.com'], subject: 'Café at 3', body: 'See you\nthere', threadId: '18c0' }, () => ({ id: 'r-1', message: { id: '18c2', threadId: '18c0', labelIds: ['DRAFT'] } }))
    const sent = r.sent[0]!
    expect(sent).toMatchObject({ method: 'POST', url: '/gmail/v1/users/me/drafts', body: { message: { threadId: '18c0' } } })
    const raw = Buffer.from((sent.body as { message: { raw: string } }).message.raw, 'base64url').toString()
    const [head, b64] = raw.split('\r\n\r\n')
    expect(head!.split('\r\n')).toEqual(['To: ada@example.com', 'Cc: bob@example.com', `Subject: =?UTF-8?B?${Buffer.from('Café at 3').toString('base64')}?=`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64'])
    expect(Buffer.from(b64!.replaceAll('\r\n', ''), 'base64').toString()).toBe('See you\nthere')
    expect(r.out).toMatchObject({ id: 'r-1', message: { id: '18c2' } })
  })

  test('createDraft refuses a subject that would add a header', () => {
    expect(a.createDraft!.input!.safeParse({ to: ['a@example.com'], subject: 'x\r\nBcc: evil@example.com', body: '' }).success).toBe(false)
    expect(rfc2822({ to: ['a@example.com'], subject: 'plain', body: '' })).not.toMatch(/[+/=]/) // base64url
  })
})

describe('Calendar', () => {
  test('listEvents: GET the primary calendar', async () => {
    const r = await runAction(a.listEvents!, { timeMin: '2026-12-01T00:00:00Z' }, () => ({ kind: 'calendar#events', items: [event], nextSyncToken: 's' }))
    expect(r.sent[0]!.url).toBe('/calendar/v3/calendars/primary/events?timeMin=2026-12-01T00%3A00%3A00Z')
    expect(r.out).toMatchObject({ items: [{ id: 'evt1' }] })
  })

  test('createEvent: POST events with the event', async () => {
    const input = { summary: 'Standup', start: { dateTime: '2026-12-04T09:00:00+01:00' }, end: { dateTime: '2026-12-04T09:15:00+01:00' }, attendees: [{ email: 'ada@example.com' }] }
    const r = await runAction(a.createEvent!, input, () => event)
    expect(r.sent).toEqual([{ method: 'POST', url: '/calendar/v3/calendars/primary/events', contentType: 'application/json', body: input }])
    expect(r.out).toMatchObject({ id: 'evt1', status: 'confirmed' })
  })

  test('updateEvent: PATCH events/{id} with only the fields sent', async () => {
    const r = await runAction(a.updateEvent!, { id: 'evt1', summary: 'Retro' }, () => ({ ...event, summary: 'Retro' }))
    expect(r.sent).toEqual([{ method: 'PATCH', url: '/calendar/v3/calendars/primary/events/evt1', contentType: 'application/json', body: { summary: 'Retro' } }])
  })

  test('deleteEvent: DELETE events/{id}; Google answers with an empty body', async () => {
    const r = await runAction(a.deleteEvent!, { id: 'evt1' }, () => null)
    expect(r.sent).toEqual([{ method: 'DELETE', url: '/calendar/v3/calendars/primary/events/evt1' }])
    expect(r.out).toEqual({ id: 'evt1', deleted: true })
    expect(a.deleteEvent).toMatchObject({ confirm: true, scope: 'calendar:delete' })
  })

  test("revisions are etags: reads carry them; If-Match goes to Google, whose 412 becomes RevisionMismatch with the current etag", async () => {
    const etag = '"3181161784712000"'
    const list = await runAction(a.listEvents!, {}, () => ({ items: [{ ...event, etag }] }))
    expect(list.out).toMatchObject({ items: [{ id: 'evt1', revision: etag }] })
    const ok = await runAction(a.updateEvent!, { id: 'evt1', summary: 'Retro' }, () => ({ ...event, etag }), etag)
    expect(ok.sent[0]).toMatchObject({ method: 'PATCH', ifMatch: etag })
    expect(ok.out).toMatchObject({ revision: etag })
    for (const [name, input] of [['updateEvent', { id: 'evt1', summary: 'Retro' }], ['deleteEvent', { id: 'evt1' }]] as const) {
      const stale = runAction(a[name]!, input, (req) => {
        if (req.method !== 'GET') throw new UpstreamError(412, 'precondition failed')
        return { ...event, etag }
      }, '"old"')
      await expect(stale).rejects.toBeInstanceOf(RevisionMismatch)
      await expect(stale).rejects.toMatchObject({ current: etag })
    }
    expect(a.updateEvent!.revision && a.deleteEvent!.revision).toBe(true)
  })
})

describe('Drive', () => {
  test('listFiles: GET files with the query', async () => {
    const r = await runAction(a.listFiles!, { q: "name contains 'notes'" }, () => ({ kind: 'drive#fileList', files: [file], incompleteSearch: false }))
    expect(r.sent[0]!.url).toBe('/drive/v3/files?q=name+contains+%27notes%27')
    expect(r.out).toMatchObject({ files: [{ id: '1AbC_d-E' }] })
  })

  test('createFile without content: POST files with the metadata', async () => {
    const r = await runAction(a.createFile!, { name: 'Folder', mimeType: 'application/vnd.google-apps.folder' }, () => file)
    expect(r.sent).toEqual([{ method: 'POST', url: '/drive/v3/files', contentType: 'application/json', body: { name: 'Folder', mimeType: 'application/vnd.google-apps.folder' } }])
  })

  test('createFile with content: a multipart upload, metadata then media', async () => {
    const r = await runAction(a.createFile!, { name: 'notes.txt', parents: ['root'], content: 'hello' }, () => file)
    const sent = r.sent[0]!
    expect(sent.url).toBe('/upload/drive/v3/files?uploadType=multipart')
    const boundary = /boundary=(\S+)$/.exec(sent.contentType!)![1]!
    expect(sent.contentType).toBe(`multipart/related; boundary=${boundary}`)
    const parts = (sent.body as string).split(`--${boundary}`)
    expect(parts[1]).toBe(`\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: 'notes.txt', parents: ['root'] })}\r\n`)
    expect(parts[2]).toBe('\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nhello\r\n')
    expect(parts[3]).toBe('--\r\n')
  })

  test('updateFile: PATCH files/{id}, or the upload endpoint with content', async () => {
    const rename = await runAction(a.updateFile!, { id: '1AbC_d-E', name: 'Renamed' }, () => file)
    expect(rename.sent[0]).toMatchObject({ method: 'PATCH', url: '/drive/v3/files/1AbC_d-E', body: { name: 'Renamed' } })
    const rewrite = await runAction(a.updateFile!, { id: '1AbC_d-E', content: 'v2' }, () => file)
    expect(rewrite.sent[0]).toMatchObject({ method: 'PATCH', url: '/upload/drive/v3/files/1AbC_d-E?uploadType=multipart' })
  })
})

test('an id that would reach another endpoint is refused', () => {
  for (const name of ['labelMessage', 'updateEvent', 'deleteEvent', 'updateFile'] as const) {
    expect(a[name]!.input!.safeParse({ id: '../../drive/v3/files/x' }).success).toBe(false)
    expect(a[name]!.input!.safeParse({ id: 'a?alt=media' }).success).toBe(false)
  }
})

test('inputs Google would reject with a 400 are refused before the call', () => {
  const ok = (name: keyof typeof a, input: unknown) => a[name]!.input!.safeParse(input).success
  expect(ok('labelMessage', { id: '18c1' })).toBe(false) // no labels to change
  const at = '2026-12-04T09:00:00Z'
  expect(ok('createEvent', { start: {}, end: { dateTime: at } })).toBe(false)
  expect(ok('createEvent', { start: { dateTime: at, date: '2026-12-04' }, end: { dateTime: at } })).toBe(false)
  expect(ok('createEvent', { start: { date: '2026-12-04' }, end: { date: '2026-12-05' } })).toBe(true)
  // mimeType goes into a multipart part header: no line breaks
  expect(ok('createFile', { name: 'n', mimeType: 'text/plain\r\nX-Injected: 1', content: 'x' })).toBe(false)
  expect(ok('updateFile', { id: '1AbC', mimeType: 'text/markdown', content: 'x' })).toBe(true)
})
