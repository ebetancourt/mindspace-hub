import { action, type Ctx, defineConnector, oauth2, RevisionMismatch, stream, type SyncRecord, UpstreamError, z } from '@mindspace-hub/sdk'

// IDs go into upstream paths, so only URL-safe characters: an id like "../x" must not reach another endpoint.
const Id = z.string().regex(/^[\w-]{1,256}$/, 'letters, digits, _ and - only')
/** A header value: no line breaks, so it can't add headers. */
const HeaderText = z.string().max(998).regex(/^[^\r\n]*$/, 'no line breaks')

const MessageRef = () => z.looseObject({ id: z.string(), threadId: z.string().optional() })
const Message = () => z.looseObject({ id: z.string(), threadId: z.string().optional(), labelIds: z.array(z.string()).optional() })
/** Exactly one of dateTime (timed) or date (all-day). */
const EventTime = z
  .object({ dateTime: z.iso.datetime({ offset: true }).optional(), date: z.iso.date().optional(), timeZone: z.string().optional() })
  .refine((t) => (t.dateTime === undefined) !== (t.date === undefined), 'set exactly one of dateTime or date')
/** A media type such as text/markdown: it goes into a multipart part header. */
const MimeType = z.string().max(255).regex(/^[\w.+-]+\/[\w.+-]+$/, 'a media type like text/plain')
const eventFields = {
  summary: z.string().max(1024).optional(),
  description: z.string().max(8192).optional(),
  location: z.string().max(1024).optional(),
  attendees: z.array(z.object({ email: z.email() })).max(100).optional(),
}
const Event = () =>
  z.looseObject({
    id: z.string(),
    etag: z.string().optional(),
    /** The event's etag. Send it as If-Match to write only if the event is unchanged since this read. */
    revision: z.string().optional(),
    status: z.string().optional(),
    summary: z.string().optional(),
    htmlLink: z.string().optional(),
    start: z.looseObject({}).optional(),
    end: z.looseObject({}).optional(),
  })
const File = () => z.looseObject({ id: z.string(), name: z.string().optional(), mimeType: z.string().optional() })
const Deleted = z.object({ id: z.string(), deleted: z.literal(true) })

const withEtag = <T,>(e: T): T => ({ ...e, revision: (e as { etag?: string }).etag })
/** A write to one event, with Google's own If-Match (atomic). A 412 becomes RevisionMismatch with the event's current etag. */
async function eventWrite<T>(ctx: Ctx, id: string, init: RequestInit): Promise<T> {
  const url = `/calendar/v3/calendars/primary/events/${id}`
  const headers = new Headers(init.headers)
  if (ctx.ifMatch !== undefined) headers.set('if-match', ctx.ifMatch)
  try {
    return await ctx.json<T>(url, { ...init, headers })
  } catch (e) {
    if (!(e instanceof UpstreamError && e.status === 412 && ctx.ifMatch !== undefined)) throw e
    throw new RevisionMismatch((await ctx.json<{ etag?: string }>(url)).etag ?? '')
  }
}

const clean = (o: Record<string, string | undefined>) =>
  Object.fromEntries(Object.entries(o).filter((e): e is [string, string] => e[1] !== undefined))

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

/** RFC 2822, plain text, UTF-8. Non-ASCII subjects use RFC 2047 encoded words. */
export function rfc2822(m: { to: string[]; cc?: string[]; subject: string; body: string }): string {
  const subject = /^[\x20-\x7e]*$/.test(m.subject) ? m.subject : `=?UTF-8?B?${Buffer.from(m.subject).toString('base64')}?=`
  const lines = [
    `To: ${m.to.join(', ')}`,
    ...(m.cc?.length ? [`Cc: ${m.cc.join(', ')}`] : []),
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    ...(Buffer.from(m.body).toString('base64').match(/.{1,76}/g) ?? []),
  ]
  return Buffer.from(lines.join('\r\n')).toString('base64url')
}

/** Drive's multipart upload: a JSON metadata part, then the media part. */
function multipart(meta: { mimeType?: string }, content: string): RequestInit {
  const boundary = `mshub-${crypto.randomUUID()}`
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(meta),
    `--${boundary}`,
    `Content-Type: ${meta.mimeType ?? 'text/plain'}; charset=UTF-8`,
    '',
    content,
    `--${boundary}--`,
    '',
  ].join('\r\n')
  return { method: 'POST', headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body }
}

// One Google connection = one Google account, covering Gmail, Calendar and Drive.
// gmail.modify and drive are restricted scopes: see docs/scope-v0.md (Provider constraints).
export default defineConnector({
  id: 'google',
  name: 'Google',
  auth: oauth2({
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: [
      'openid',
      'email',
      'profile',
      'https://www.googleapis.com/auth/gmail.modify',
      'https://www.googleapis.com/auth/calendar',
      'https://www.googleapis.com/auth/drive',
    ],
    // offline: get a refresh token. select_account: a second connect offers the
    // account chooser instead of silently reusing the signed-in account.
    authorizeParams: { access_type: 'offline', prompt: 'consent select_account' },
  }),
  // Every URL is relative, so MINDSPACE_GOOGLE_BASE_URL can point the connector at a fake upstream.
  // www.googleapis.com serves Gmail, Calendar and Drive alike under their service paths (Gmail's reference
  // uses gmail.googleapis.com; www.googleapis.com/gmail/v1 routes to the same API).
  baseUrl: 'https://www.googleapis.com',
  identify: async (ctx) => {
    const me = await ctx.json<{ sub: string; email: string }>('/oauth2/v3/userinfo')
    return { externalId: me.sub, name: me.email }
  },
  scopes: {
    'gmail:read': 'Read Gmail messages and labels',
    'gmail:write': 'Label, archive and draft Gmail messages',
    'calendar:read': 'Read Calendar events',
    'calendar:write': 'Create and change Calendar events',
    'calendar:delete': 'Delete Calendar events',
    'drive:read': 'Read Drive files',
    'drive:write': 'Create and change Drive files',
    'google:proxy': 'Raw read access: Gmail messages and attachments, Drive files and their content',
  },
  // Endpoints with no typed action, read-only: users.messages.get (?format=raw too), users.messages.attachments.get,
  // files.get (?alt=media downloads the content, binary included).
  // https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/get
  // https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages.attachments/get
  // https://developers.google.com/workspace/drive/api/reference/rest/v3/files/get
  proxy: { allow: ['GET /gmail/v1/users/me/messages/*', 'GET /gmail/v1/users/me/messages/*/attachments/*', 'GET /drive/v3/files/*'] },
  actions: {
    // ---- Gmail: https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list
    listMessages: action({
      method: 'GET',
      path: '/gmail/messages',
      scope: 'gmail:read',
      summary: 'Search Gmail messages',
      input: z.object({ q: z.string().optional(), pageToken: z.string().optional() }),
      output: z.looseObject({ messages: z.array(MessageRef()).optional(), nextPageToken: z.string().optional(), resultSizeEstimate: z.number().optional() }),
      run: (ctx, input) => ctx.json(`/gmail/v1/users/me/messages?${new URLSearchParams(clean(input))}`),
    }),
    // https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/modify
    labelMessage: action({
      method: 'POST',
      path: '/gmail/messages/labels',
      scope: 'gmail:write',
      summary: 'Add or remove labels on a message',
      input: z
        .object({ id: Id, addLabelIds: z.array(z.string()).max(100).optional(), removeLabelIds: z.array(z.string()).max(100).optional() })
        .refine((l) => l.addLabelIds?.length || l.removeLabelIds?.length, 'add or remove at least one label'),
      output: Message(),
      run: (ctx, { id, ...labels }) => ctx.json(`/gmail/v1/users/me/messages/${id}/modify`, post(labels)),
    }),
    // Archiving is removing the INBOX label (users.messages.modify).
    archiveMessage: action({
      method: 'POST',
      path: '/gmail/messages/archive',
      scope: 'gmail:write',
      summary: 'Archive a message (remove it from the inbox)',
      input: z.object({ id: Id }),
      output: Message(),
      run: (ctx, { id }) => ctx.json(`/gmail/v1/users/me/messages/${id}/modify`, post({ removeLabelIds: ['INBOX'] })),
    }),
    // https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/create
    // message.raw is the whole RFC 2822 message, base64url-encoded.
    createDraft: action({
      method: 'POST',
      path: '/gmail/drafts',
      scope: 'gmail:write',
      summary: 'Create a draft (plain text)',
      input: z.object({
        to: z.array(z.email()).min(1).max(100),
        cc: z.array(z.email()).max(100).optional(),
        subject: HeaderText,
        body: z.string().max(1_000_000),
        /** Reply in this thread. */
        threadId: Id.optional(),
      }),
      output: z.looseObject({ id: z.string(), message: MessageRef() }),
      run: (ctx, { threadId, ...m }) => ctx.json('/gmail/v1/users/me/drafts', post({ message: { raw: rfc2822(m), ...(threadId && { threadId }) } })),
    }),

    // ---- Calendar (primary calendar): https://developers.google.com/workspace/calendar/api/v3/reference/events/list
    listEvents: action({
      method: 'GET',
      path: '/calendar/events',
      scope: 'calendar:read',
      summary: 'List events on the primary calendar',
      input: z.object({ timeMin: z.iso.datetime().optional(), pageToken: z.string().optional() }),
      output: z.looseObject({ items: z.array(Event()), nextPageToken: z.string().optional(), nextSyncToken: z.string().optional() }),
      run: async (ctx, input) => {
        const page = await ctx.json<{ items: z.infer<ReturnType<typeof Event>>[] }>(`/calendar/v3/calendars/primary/events?${new URLSearchParams(clean(input))}`)
        return Array.isArray(page?.items) ? { ...page, items: page.items.map(withEtag) } : page // a malformed page: the output schema answers 502
      },
    }),
    // https://developers.google.com/workspace/calendar/api/v3/reference/events/insert
    createEvent: action({
      method: 'POST',
      path: '/calendar/events',
      scope: 'calendar:write',
      summary: 'Create an event on the primary calendar',
      input: z.object({ ...eventFields, start: EventTime, end: EventTime }),
      output: Event(),
      run: async (ctx, event) => withEtag(await ctx.json('/calendar/v3/calendars/primary/events', post(event))),
    }),
    // https://developers.google.com/workspace/calendar/api/v3/reference/events/patch
    updateEvent: action({
      method: 'PATCH',
      path: '/calendar/events',
      scope: 'calendar:write',
      summary: 'Change an event on the primary calendar (only the fields sent)',
      revision: true,
      input: z.object({ id: Id, ...eventFields, start: EventTime.optional(), end: EventTime.optional() }),
      output: Event(),
      run: async (ctx, { id, ...event }) => withEtag(await eventWrite(ctx, id, { ...post(event), method: 'PATCH' })),
    }),
    // https://developers.google.com/workspace/calendar/api/v3/reference/events/delete (empty body on success)
    deleteEvent: action({
      method: 'DELETE',
      path: '/calendar/events',
      scope: 'calendar:delete',
      confirm: true,
      summary: 'Delete an event from the primary calendar',
      revision: true,
      input: z.object({ id: Id }),
      output: Deleted,
      run: async (ctx, { id }) => {
        await eventWrite(ctx, id, { method: 'DELETE' })
        return { id, deleted: true as const }
      },
    }),

    // ---- Drive: https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list
    listFiles: action({
      method: 'GET',
      path: '/drive/files',
      scope: 'drive:read',
      summary: 'Search Drive files',
      input: z.object({ q: z.string().optional(), pageToken: z.string().optional() }),
      output: z.looseObject({ files: z.array(File()), nextPageToken: z.string().optional(), incompleteSearch: z.boolean().optional() }),
      run: (ctx, input) => ctx.json(`/drive/v3/files?${new URLSearchParams(clean(input))}`),
    }),
    // https://developers.google.com/workspace/drive/api/reference/rest/v3/files/create
    // With content: a multipart upload (/upload/drive/v3/files?uploadType=multipart), metadata then media.
    createFile: action({
      method: 'POST',
      path: '/drive/files',
      scope: 'drive:write',
      summary: 'Create a file (a text file with `content`, or a folder or empty file without)',
      input: z.object({
        name: z.string().min(1).max(1000),
        mimeType: MimeType.optional(),
        parents: z.array(Id).max(1).optional(),
        /** Text content; omit for a folder or an empty file. */
        content: z.string().max(5_000_000).optional(),
      }),
      output: File(),
      run: (ctx, { content, ...meta }) =>
        content === undefined ? ctx.json('/drive/v3/files', post(meta)) : ctx.json('/upload/drive/v3/files?uploadType=multipart', multipart(meta, content)),
    }),
    // https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update (PATCH)
    updateFile: action({
      method: 'PATCH',
      path: '/drive/files',
      scope: 'drive:write',
      summary: 'Rename a file or replace its text content',
      input: z.object({ id: Id, name: z.string().min(1).max(1000).optional(), mimeType: MimeType.optional(), content: z.string().max(5_000_000).optional() }),
      output: File(),
      run: (ctx, { id, content, ...meta }) =>
        content === undefined
          ? ctx.json(`/drive/v3/files/${id}`, { ...post(meta), method: 'PATCH' })
          : ctx.json(`/upload/drive/v3/files/${id}?uploadType=multipart`, { ...multipart(meta, content), method: 'PATCH' }),
    }),
  },
  streams: {
    // Gmail: the last 30 days first, then the history feed from the history id taken before that.
    gmail: stream({
      scope: 'gmail:read',
      every: '15m',
      run: async (ctx, cursor) => {
        const c = cursor as { historyId: string; pageToken?: string; backfill?: true } | null
        if (!c || c.backfill) {
          const historyId = c?.historyId ?? (await ctx.json<{ historyId: string }>(`${GMAIL}/profile`)).historyId
          const q = new URLSearchParams({ q: 'newer_than:30d', maxResults: '100', ...(c?.pageToken && { pageToken: c.pageToken }) })
          const page = await ctx.json<{ messages?: { id: string }[]; nextPageToken?: string }>(`${GMAIL}/messages?${q}`)
          const records = await messages(ctx, (page.messages ?? []).map((m) => m.id))
          if (page.nextPageToken) return { records, cursor: { historyId, pageToken: page.nextPageToken, backfill: true }, done: false }
          return { records, cursor: { historyId }, done: true }
        }
        const q = new URLSearchParams({ startHistoryId: c.historyId, ...(c.pageToken && { pageToken: c.pageToken }) })
        for (const t of ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved']) q.append('historyTypes', t)
        type Change = { message: { id: string } }[] | undefined
        const page = await json<{ history?: Record<'messagesAdded' | 'messagesDeleted' | 'labelsAdded' | 'labelsRemoved', Change>[]; nextPageToken?: string; historyId: string }>(
          ctx,
          `${GMAIL}/history?${q}`,
          404, // the history id is too old
        )
        // ponytail: a restarted full sync can't see what was deleted during the gap, so those records stay live.
        // Tombstone what the full sync didn't return, if stale records show up.
        if (!page) return { records: [], cursor: null, done: false }
        const deleted = new Set<string>()
        const changed = new Set<string>()
        for (const h of page.history ?? []) {
          for (const m of h.messagesDeleted ?? []) deleted.add(m.message.id)
          for (const m of [...(h.messagesAdded ?? []), ...(h.labelsAdded ?? []), ...(h.labelsRemoved ?? [])]) changed.add(m.message.id)
        }
        const records = [...(await messages(ctx, [...changed].filter((id) => !deleted.has(id)))), ...[...deleted].map(tombstone)]
        if (page.nextPageToken) return { records, cursor: { historyId: c.historyId, pageToken: page.nextPageToken }, done: false }
        return { records, cursor: { historyId: page.historyId }, done: true }
      },
    }),
    // Calendar: events on the primary calendar, then its sync token. Cancelled events are tombstones.
    // ponytail: primary calendar only; list calendarList and sync each when someone needs the others.
    calendar: stream({
      scope: 'calendar:read',
      every: '15m',
      run: async (ctx, cursor) => {
        const c = cursor as { syncToken?: string; pageToken?: string } | null
        // An incremental sync pages with its sync token and the page token together.
        const q = new URLSearchParams({ maxResults: '250', showDeleted: 'true', ...(c?.syncToken && { syncToken: c.syncToken }), ...(c?.pageToken && { pageToken: c.pageToken }) })
        const page = await json<{ items?: { id: string; status?: string }[]; nextPageToken?: string; nextSyncToken?: string }>(
          ctx,
          `/calendar/v3/calendars/primary/events?${q}`,
          410, // the sync token expired
        )
        if (!page) return { records: [], cursor: null, done: false }
        const records = (page.items ?? []).map((e) => ({ externalId: e.id, data: e, deleted: e.status === 'cancelled' }))
        if (page.nextPageToken) return { records, cursor: { syncToken: c?.syncToken, pageToken: page.nextPageToken }, done: false }
        return { records, cursor: { syncToken: page.nextSyncToken }, done: true }
      },
    }),
    // Drive: every file first, then the changes feed from the token taken before that.
    drive: stream({
      scope: 'drive:read',
      every: '15m',
      run: async (ctx, cursor) => {
        const c = cursor as { changes: string } | { start: string; list?: string } | null
        if (!c || 'start' in c) {
          const start = c?.start ?? (await ctx.json<{ startPageToken: string }>('/drive/v3/changes/startPageToken')).startPageToken
          const q = new URLSearchParams({ pageSize: '100', fields: `nextPageToken,files(${FILE})`, ...(c?.list && { pageToken: c.list }) })
          const page = await ctx.json<{ files?: { id: string }[]; nextPageToken?: string }>(`/drive/v3/files?${q}`)
          const records = (page.files ?? []).map((f) => ({ externalId: f.id, data: f }))
          if (page.nextPageToken) return { records, cursor: { start, list: page.nextPageToken }, done: false }
          return { records, cursor: { changes: start }, done: true }
        }
        const q = new URLSearchParams({ pageToken: c.changes, pageSize: '100', includeRemoved: 'true', fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE}))` })
        const page = await ctx.json<{ changes?: { fileId?: string; removed?: boolean; file?: object }[]; nextPageToken?: string; newStartPageToken?: string }>(`/drive/v3/changes?${q}`)
        const records = (page.changes ?? [])
          .filter((ch) => ch.fileId) // shared-drive changes carry no file
          .map((ch) => (ch.removed ? tombstone(ch.fileId!) : { externalId: ch.fileId!, data: ch.file ?? { id: ch.fileId } }))
        return { records, cursor: { changes: page.nextPageToken ?? page.newStartPageToken }, done: !page.nextPageToken }
      },
    }),
  },
})

const GMAIL = '/gmail/v1/users/me'
const FILE = 'id,name,mimeType,modifiedTime,trashed,parents,webViewLink'
const tombstone = (id: string): SyncRecord => ({ externalId: id, data: { id }, deleted: true })

/** ctx.json, except that `gone` (an expired sync cursor) returns undefined. */
async function json<T>(ctx: Ctx, url: string, gone: number): Promise<T | undefined> {
  const res = await ctx.fetch(url)
  if (res.status === gone) return undefined
  if (!res.ok) throw new Error(`google: GET ${url.split('?')[0]} returned ${res.status}`)
  return (await res.json()) as T
}

/** Each message's headers and labels, ten requests at a time. A message deleted since it was listed is a tombstone. */
async function messages(ctx: Ctx, ids: string[]): Promise<SyncRecord[]> {
  const out: SyncRecord[] = []
  for (let i = 0; i < ids.length; i += 10) {
    const batch = ids.slice(i, i + 10).map(async (id) => {
      const msg = await json<object>(ctx, `${GMAIL}/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date`, 404)
      return msg ? { externalId: id, data: msg } : tombstone(id)
    })
    out.push(...(await Promise.all(batch)))
  }
  return out
}
