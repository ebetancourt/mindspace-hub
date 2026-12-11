# 0007. v2: the Mindspace suite, and moving off the JARVIS Connector Hub

Status: accepted, 2026-12-11. Wave 6 filed as #66, #67 and #68.

## Context

The owner's JARVIS Connector Hub (`~/Sites/jarvis-connectors`) runs his own apps today: Chief of Staff, Compass, Inbox Sweep, the Specialists and Pepper. An audit on 2026-12-11 compared it with Mindspace Hub as of Wave 5 (#59, #60, #63, #64). The goal is for Mindspace to replace it.

The JARVIS Hub is more than a connector gateway. It is a single-user, loopback-only process on the owner's Mac, with these parts:

| Part | What it does |
| --- | --- |
| Connectors | Gmail, Calendar, Docs, Todoist, Karakeep, YNAB, Synci, Hardcover, Trakt, Linear (through Linear's hosted MCP), Readwise, Booksy, Every, Cora, PRONOTE. Writes go through prepare → commit → reconcile tickets bound to an approval digest. |
| Job kernel | Job types with a list of who may submit each, schedules, external workers, retries, quarantine, an event stream. SQLite is the record and BullMQ only dispatches. |
| Attention | Items raised by producers, read by consumers and handled by the owner: acknowledge, snooze, resolve. |
| Projections | YNAB and Synci (the finance layer), PRONOTE, Cora, calendar mirror. |
| Local-only parts | Keychain bridge, 1Password, stdio MCP servers, Cora's CLI session, PRONOTE's Python runtime, the Control Centre UI and Fitz. |

Mindspace already does the gateway part as well or better: many workspaces with RLS, encrypted credentials, multi-account everywhere, typed actions with idempotency and confirm, background sync into records, a generated client, a hub MCP server and an MCP proxy. It has no job kernel, no Attention and no projections layer, and it cannot reach anything that only exists on the owner's Mac.

## Decision

Mindspace grows from one product into a suite. The suite stays in this monorepo, because every service needs the same users, workspaces, tokens, scopes, audit log and web app; separate repos would build tenancy and auth again for each.

| Service | Owns | Does not own |
| --- | --- | --- |
| **Gateway** (today's `apps/server`, renamed when the second service lands) | Connections, credentials, typed actions, sync and records, the raw proxy, MCP | Any decision about what to do |
| **Jobs** | Job types, submitter allowlists, schedules, runs, external workers, retries, quarantine, the event stream | Provider access. A job calls the Gateway with a scoped token like any other client. |
| **Attention** | Items, producers, consumer reads, the owner's actions | Jobs and connectors |
| **Local** | Things only a person's own machine can do: its keychain, stdio MCP servers, desktop CLIs (Cora), runtimes the server can't host (PRONOTE's Python), cookies from a desktop browser | State beyond its own pairing |

"Mindspace Hub" names the suite and its single web app.

Rules that hold across the suite:

- **Services talk through public APIs with scoped tokens,** never through each other's tables. The Gateway's safety rules (scopes, confirm, idempotency, audit) stay in one place.
- **Each service owns its tables** under the same tenancy rules (`workspace_id`, a tenant policy, `withTenant`) and shares Postgres and Redis.
- **Local dials out.** It is a small agent on the person's Mac that keeps an outbound connection to the Gateway after a one-time pairing. The Gateway treats it as one more connection kind, `local`, so scopes, the audit log and MCP apply unchanged, and the Mac never opens a port. ADR 0005 rejected importing desktop cookies into a multi-tenant server. Local keeps them on the person's own machine, which is where that ADR wanted them.
- **Build a service when moving a consumer needs it,** not ahead of it.

## Moving off the JARVIS Hub without a big switch

The JARVIS Hub's job kernel and Attention do not depend on its connectors:

- The job kernel (`src/core/job-*.ts`, `src/job-worker.ts`) imports no provider code. Its handlers are pinned executables speaking JSON over stdin and stdout, so a handler can call any HTTP API.
- Attention (`apps/hub-control-centre/src/attention`) imports only its own domain and the shared contracts, SQLite and app-runtime packages.

Only these parts are tied to the JARVIS connectors:

| Coupled part | What changes |
| --- | --- |
| Built-in jobs that call providers in-process: YNAB and Synci projections, Linear→Todoist sync, provider health, Cora refresh, PRONOTE sync | Each keeps its JARVIS connector until its handler is rewritten to call the Gateway |
| Provider health, which feeds Attention | Reads connection status from the Gateway's `GET /v1/connections` instead |
| The clients and grants tables, shared by the Hub and the Control Centre | Unchanged. JARVIS tokens keep guarding jobs and Attention. Consumers hold a Mindspace token as well while they move. |
| Consumers hardcoding ports `:4319` and `:4320` through `hub-client` | Each consumer moves its provider calls to Mindspace's generated client, one provider at a time |

So the move is gradual: JARVIS keeps running as **JARVIS Core** (jobs, Attention, Control Centre, Fitz and the local-only parts) while provider traffic moves to the Mindspace Gateway, one provider and one consumer at a time. A JARVIS connector retires when no consumer and no built-in job still uses it. Jobs, Attention and Local move into Mindspace later, or never, depending on whether anyone other than the owner needs them.

**Where the Gateway runs for this:** on the owner's Mac, from `deploy/compose.yaml`, bound to loopback. The same data then stays where it is today. Hosting it elsewhere is the data-residency question in [scope-v0.md](../scope-v0.md) and is not decided here.

## What the Gateway needs first

1. **Depth on the shared connectors** (all within the current connector model):
   - **Gmail:** search, a single message or thread, attachments, original HTML, labels. Reply and send, new and updated drafts, label create.
   - **Calendar:** every calendar, not only the primary one; recurring-event instances, free/busy, import, move, RSVP, the `sendUpdates` setting.
   - **Docs:** read a document's text.
   - **Todoist:** sections, labels, comments, reminders, completed tasks, activity, filtered lists.
   - **Karakeep:** writes, search, tags, lists.
2. **The write model JARVIS consumers rely on:**
   - an `expectedRevision` check on writes;
   - a reconcile step for results that came back uncertain;
   - the approval gate from #27, for sending mail, calendar invitations and finance writes.
3. **New connectors:**
   - Linear, through the MCP proxy (#63);
   - YNAB, Synci, Hardcover and Readwise;
   - Trakt, once device flow is built (#26);
   - Booksy and Every, once the first session connector is built (#19).
4. **Operations:** pause calls to a provider after it answers 429; health checks; audit retention and pruning (#49, #54).

## Waves

| Wave | Work | Consumer it unlocks |
| --- | --- | --- |
| 6 | `If-Match` revision checks (#66), Todoist depth (#67), Calendar depth (#68) | Compass |
| 7 | Gmail reads, Docs, Linear through the MCP proxy | Specialists (except PRONOTE and Readwise) |
| 8 | Gmail writes plus the approval gate (#27), Karakeep, Hardcover, Trakt (#26), Readwise | Chief of Staff (except Booksy), Inbox Sweep v1 and v2 (except Cora) |
| 9 | YNAB, Synci, reconcile; JARVIS's finance projections rewritten to call the Gateway | Pepper |
| 10 | Local: pairing, the `local` connection kind, PRONOTE and Cora behind it | The rest of Specialists, Inbox Sweep v2 |
| Later | Jobs and Attention as Mindspace services, if anyone else needs them | Retires JARVIS Core |

The first session connector (#19) can land in any wave once the owner picks a site. It unlocks Booksy for Chief of Staff.

## Consequences

- The owner runs two systems for a while, and the consumers being moved hold two tokens.
- Every JARVIS write consumer must be checked against Mindspace's write model before it moves. Approval digests have no equivalent until #27.
- Renaming `apps/server` to `apps/gateway` waits until a second service exists.
- The JARVIS coordination docs (`docs/coordination/` in that repo) should record which consumer has moved to which Gateway provider.

## Open questions

1. Where the Gateway runs after the move: the owner's Mac, a private host, or the public service.
2. Whether Jobs and Attention ever leave JARVIS Core, or are useful only to the owner.
3. PRONOTE: keep `pronotepy` behind Local, or rewrite it as a browser session in the Gateway.
4. The first session connector's site (#19).
