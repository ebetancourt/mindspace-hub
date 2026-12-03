# Background sync and Sync activity

Connected accounts sync on a schedule into `records` (#14), and the **Sync activity** page shows whether that is working.

## Sub-features

- **Scheduling:** connecting or reconnecting an account (OAuth callback or API-key connect) upserts one BullMQ job scheduler per stream of its connector, id `<connectionId>:<stream>`, every `stream.every` (15 minutes for all of them). The first job runs straight away. Disconnecting removes them. Redis keeps the scheduler ids in the sorted set `bull:sync:repeat`. A scheduler whose job is refused (its connection is gone, e.g. with a deleted account) is dropped by the worker.
- **Worker** (`apps/server/src/worker.ts`, `jobs/sync.ts`): sets the tenant from the job's `workspaceId` and loads the connection under RLS; a job whose workspace doesn't own it is refused before anything else runs (no run row, no upstream call). `needs_reconnect` and `disabled` connections are skipped. A run of a stream already `running` (started within the hour) is skipped too; an older `running` row (a crashed worker) is closed as `failed` ("interrupted: …") and the stream runs. Otherwise it writes a `sync_runs` row (`running`), then calls `stream.run(ctx, cursor)` until `done`, building a fresh signed ctx per page. Each page's records upsert into `records` on `(connection_id, stream, external_id)` together with the cursor in `sync_state`, in one transaction. A deleted record becomes a tombstone (`deleted_at` set, last data kept); a record that comes back clears it. At the end the run is `ok` with its `record_count` and the connection gets `last_sync_at`. Health is per connection across its streams: it loses `last_error` and goes from `error` back to `active` only when no stream's latest finished run failed. A failure marks the run `failed` with `error`, and sets the connection's `last_error` and status `error` (unless it is `needs_reconnect` or `disabled`); the cursor stays at the last page that committed. After an ok run, the connection's runs older than 30 days are pruned. Concurrency is 5 jobs per worker, global.
- **Streams:** Google `gmail` (the last 30 days of messages with their headers and labels, then the history feed; an expired history id starts over), `calendar` (events on the primary calendar, then its sync token; cancelled events are tombstones; 410 starts over; an incremental sync that pages sends the sync token with each page token), `drive` (every file, then the changes feed); Todoist `tasks` and `projects` (the sync endpoint, each with its own sync token; `is_deleted` items are tombstones). Karakeep has no streams.
- **API** (web session only; a bearer token gets 401):
  - `GET /v1/connections/{id}/sync-runs`: **200** `{runs: [{id, stream, status: running|ok|failed, recordCount, error, startedAt, finishedAt}]}`, the 20 newest first. Another workspace's connection, or an unknown id: **404**.
  - `POST /v1/connections/{id}/sync` (CSRF): **202** `{streams}`, one job per stream; a stream still waiting or running from an earlier click is not queued again (BullMQ deduplication id `now:<connectionId>:<stream>`). **409** `{error: 'needs_reconnect' | 'disabled'}`, **400** `no_streams` (Karakeep), **404** for another workspace's connection, **403** `csrf` without the CSRF token.
- **Web:** `/activity` ("Sync activity" in the nav) polls every 5 seconds. One card per connection (`role=region`, named "<connector> (<account>)"), with a badge (Healthy, Sync failing, Reconnect needed, Paused), **Sync now** (named "Sync now <name>") (not for a connection that needs reconnecting or has no streams), and a table "Recent syncs of <name>": Data (the stream, capitalised), Status (Running, Done, Failed), Records, Started, Detail (the error, or how long it took). Failing shows a `role=alert` banner "The last sync failed" quoting `last_error`; needs reconnect shows a warning banner with **Go to Connections**. Nothing connected: the empty state "Nothing to sync yet". Sync now toasts "Sync started. New runs appear here in a few seconds." The Connections page's **Sync now** calls the same route and toasts "Sync started. Follow it on the Sync activity page."

## How to get to it (user POV)

Connect an account, then open **Sync activity** in the nav. Click **Sync now** on a card to sync it at once.

## Driving it with verify.sh

`fake-upstream.ts` serves each feed statelessly: every cursor encodes a counter, the first sync returns a fixed set (Gmail m1–m3 over two pages, Calendar e1–e2 over two pages (sync token `cs-paged` pages an incremental sync), Drive f1–f2, Todoist t1–t3 or p1–p3), and each incremental sync adds one item and deletes one. An account whose name starts with `syncfail` gets a 500 from every feed. The instance's worker runs the jobs for real.

```sh
.claude/skills/verify-mindspace-hub/verify.sh drive sync
.claude/skills/verify-mindspace-hub/verify.sh bru sync
```

The drive is [drives/sync.py](drives/sync.py). It shows the empty page, connects Todoist (schedulers for `tasks` and `projects` in Redis; two ok runs of 3 records, cursors `st-1` and three task records in Postgres; the page's table), clicks **Sync now** (four ok runs, cursors `st-2`, `t1` a tombstone and `t4` added, the table grows), connects Google `ada@example.com` (gmail, calendar and drive ok, with their cursors) and `syncfail@example.com` (three failed runs, status `error`, the failing card and its banner), seeds `needs_reconnect` on the first Google (no Sync now, a Go to Connections link, no protocol words) and disconnects Todoist (its schedulers and runs gone, Google's schedulers kept). Screenshots: `sync-empty.png`, `sync-healthy.png`, `sync-after-sync-now.png`, `sync-failing.png`, `sync-needs-reconnect.png`.

`bruno/sync/` connects Todoist through the fake consent page, waits for the first runs (`sync-runs`), clicks Sync now (202), waits for the second runs and checks the cursor and tombstone in Postgres, then the refusals: 409 for a paused connection, 400 for Karakeep, 404 for another workspace's connection (both routes) and 401 signed out.

`apps/server/src/jobs/sync.test.ts` proves the cursor persisting across runs (and pages committing with their records), tombstones, a failure writing a failed run and `last_error` and keeping the last good cursor, a failing stream keeping the connection failing while a sibling succeeds, a stale `running` row closed as failed, the worker refusing a job whose workspace doesn't own the connection, skipping a paused connection or a running stream, one scheduler per stream upserted on reconnect and removed on disconnect, and the routes (Sync now's jobs, and a second click deduplicated). `connect.test.ts` checks that an OAuth connect schedules Google's three streams. `packages/connectors/src/streams.test.ts` runs each stream against the fake upstream: full sync, incremental (Calendar's paged too), an expired cursor, and an upstream failure.

## Gotchas

- The worker doesn't reload: after changing a connector or `jobs/sync.ts`, `down` then `up`.
- Server tests pass `Deps.syncQueue` a queue of their own (`testQueue()` in `apps/server/src/testing.ts`). With the default `sync` queue, a verify instance's worker (another `SECRETS_KEY`) would run their connections' jobs and mark them `error` mid-test.
- A run left `running` by a crashed worker shows as Running until it is an hour old; the stream's next job then closes it as Failed ("interrupted: the worker stopped during this sync") and runs.
- Real providers are `verified-unreachable` here: Gmail, Calendar and Drive need a Google account with the restricted scopes, Todoist a real account (owner checklist in the PR).
