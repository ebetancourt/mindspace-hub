// The models. Tables, constraints and RLS policies live together.
// Tenant = workspace. Every tenant-owned table carries workspace_id and a policy
// that matches it against the transaction's app.workspace_id (see withTenant).
import { sql } from 'drizzle-orm'
import {
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgRole,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core'

/** The role the app connects as. Created outside migrations (docker/postgres/init.sql). */
export const appRole = pgRole('mindspace_app').existing()

const currentWorkspace = sql`nullif(current_setting('app.workspace_id', true), '')::uuid`

const tenantPolicy = (table: string) =>
  pgPolicy(`${table}_tenant_isolation`, {
    for: 'all',
    to: appRole,
    using: sql`workspace_id = ${currentWorkspace}`,
    withCheck: sql`workspace_id = ${currentWorkspace}`,
  })

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date())

// ---- Identity (not tenant-scoped: read before a workspace is chosen) --------
// Queries on these tables must filter by the signed-in user. See ADR 0006.

export const users = pgTable('users', {
  id: uuid().primaryKey().defaultRandom(),
  /** Lowercased at the API boundary. */
  email: text().notNull().unique(),
  name: text(),
  /** scrypt, see apps/server/src/routes/auth.ts. Null for Google-only accounts. */
  passwordHash: text('password_hash'),
  /** Google's stable account id (the ID token's `sub`). */
  googleSub: text('google_sub').unique(),
  createdAt: createdAt(),
})

export const workspaces = pgTable('workspaces', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  createdAt: createdAt(),
})

export const memberships = pgTable(
  'memberships',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text().notNull().default('owner'),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] })],
)

/** Web sessions. Belongs to a user, not a workspace: read before the workspace is known. */
export const sessions = pgTable('sessions', {
  /** SHA-256 of the cookie's token; the token itself is never stored. */
  idHash: text('id_hash').primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** Checked against memberships on every request. */
  activeWorkspaceId: uuid('active_workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: createdAt(),
})

// ---- Connections: one row per connected upstream account --------------------

export const connections = pgTable(
  'connections',
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Connector id from packages/connectors (code, not a table). */
    connectorId: text('connector_id').notNull(),
    /** From connector.identify(): the upstream account's stable id. */
    externalAccountId: text('external_account_id').notNull(),
    /** From connector.identify(): e.g. the account email. */
    displayName: text('display_name').notNull(),
    /** User-editable, e.g. "Work". */
    label: text(),
    status: text({ enum: ['active', 'needs_reconnect', 'disabled', 'error'] })
      .notNull()
      .default('active'),
    /** Upstream scopes actually granted. */
    grantedScopes: text('granted_scopes').array().notNull().default(sql`'{}'`),
    settings: jsonb().notNull().default({}),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Reconnecting the same account updates it; another account is a new row.
    unique('connections_account').on(t.workspaceId, t.connectorId, t.externalAccountId),
    // Target for the composite FKs below, so a child row can never point at
    // another workspace's connection.
    unique('connections_id_workspace').on(t.id, t.workspaceId),
    tenantPolicy('connections'),
  ],
)

const connectionFk = (table: string, t: { connectionId: any; workspaceId: any }) =>
  foreignKey({
    name: `${table}_connection_fk`,
    columns: [t.connectionId, t.workspaceId],
    foreignColumns: [connections.id, connections.workspaceId],
  }).onDelete('cascade')

/** Encrypted secrets, apart from connections so listing never touches them. */
export const credentials = pgTable(
  'credentials',
  {
    connectionId: uuid('connection_id').primaryKey(),
    workspaceId: uuid('workspace_id').notNull(),
    /** AES-256-GCM, base64(iv | tag | ciphertext) of the JSON secret. */
    ciphertext: text().notNull(),
    keyVersion: integer('key_version').notNull(),
    /** Access-token expiry; refresh takes SELECT ... FOR UPDATE on this row. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [connectionFk('credentials', t), tenantPolicy('credentials')],
)

/** OAuth clients the hub registered with an MCP server's authorization server (dynamic client
 * registration), reused by later connects to the same server. One per workspace, issuer and redirect URI. */
export const oauthClients = pgTable(
  'oauth_clients',
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The authorization server's issuer, from its metadata. */
    issuer: text().notNull(),
    redirectUri: text('redirect_uri').notNull(),
    clientId: text('client_id').notNull(),
    /** AES-256-GCM of {clientSecret}, when the server issued one; null for a public client. */
    ciphertext: text(),
    keyVersion: integer('key_version'),
    createdAt: createdAt(),
  },
  (t) => [unique('oauth_clients_issuer').on(t.workspaceId, t.issuer, t.redirectUri), tenantPolicy('oauth_clients')],
)

// ---- API tokens ------------------------------------------------------------

export const apiTokens = pgTable(
  'api_tokens',
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    /** SHA-256 of the whole token (msh_…). It is shown once and never stored. */
    tokenHash: text('token_hash').notNull().unique(),
    /** Mindspace scopes, e.g. gmail:read, todoist:write. */
    scopes: text().array().notNull(),
    /** null = every connection in the workspace. */
    connectionIds: uuid('connection_ids').array(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [tenantPolicy('api_tokens')],
)

// ---- Sync ------------------------------------------------------------------

export const syncState = pgTable(
  'sync_state',
  {
    connectionId: uuid('connection_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    stream: text().notNull(),
    cursor: jsonb(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.stream] }), connectionFk('sync_state', t), tenantPolicy('sync_state')],
)

export const syncRuns = pgTable(
  'sync_runs',
  {
    id: uuid().primaryKey().defaultRandom(),
    connectionId: uuid('connection_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    stream: text().notNull(),
    status: text({ enum: ['running', 'ok', 'failed'] }).notNull(),
    recordCount: integer('record_count').notNull().default(0),
    error: text(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [index('sync_runs_recent').on(t.connectionId, t.startedAt.desc()), connectionFk('sync_runs', t), tenantPolicy('sync_runs')],
)

/** Synced upstream records. ponytail: one jsonb table for every stream; give a
 * connector its own tables when it needs real queries over its data. */
export const records = pgTable(
  'records',
  {
    connectionId: uuid('connection_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    stream: text().notNull(),
    externalId: text('external_id').notNull(),
    data: jsonb().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.stream, t.externalId] }), connectionFk('records', t), tenantPolicy('records')],
)

// ---- Audit -----------------------------------------------------------------

/** One row per gateway call that reached a connection: who called what, the
 * outcome and how long it took. Never the input or output. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    connectionId: uuid('connection_id').notNull(),
    /** The API token that made the call. */
    tokenId: uuid('token_id').notNull(),
    /** `<connectorId>.<action>`, e.g. google.listMessages. */
    action: text().notNull(),
    /** The HTTP status the caller got. */
    status: integer().notNull(),
    latencyMs: integer('latency_ms').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('audit_log_recent').on(t.connectionId, t.createdAt.desc()), connectionFk('audit_log', t), tenantPolicy('audit_log')],
)
