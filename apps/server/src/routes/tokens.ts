// API tokens (ADR 0006, question 3). A token is msh_<workspace id, 32 hex>_<secret>:
// the bearer middleware reads the workspace from it, opens withTenant, and finds
// the SHA-256 of the whole token under RLS. The web session manages tokens;
// apps and agents send them as `Authorization: Bearer`.
import { connectors } from '@mindspace-hub/connectors'
import { schema, withTenant } from '@mindspace-hub/db'
import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { App, Deps } from '../app.ts'
import { Err, ipKey, limiter, newToken, sessionOf, sha256 } from './auth.ts'

const { apiTokens, connections } = schema

/** What the bearer middleware hands the gateway. */
export type Bearer = { id: string; workspaceId: string; scopes: string[]; connectionIds: string[] | null }

/** The route's connection, as the gateway needs it. */
export type GatewayConnection = Pick<typeof connections.$inferSelect, 'id' | 'connectorId' | 'status' | 'settings' | 'lastError'>

declare module 'fastify' {
  interface FastifyRequest {
    bearer?: Bearer
    gatewayConnection?: GatewayConnection
  }
}

const TOKEN = /^msh_([0-9a-f]{32})_[\w-]{43}$/
/** 32 hex → the UUID's canonical form; any 32 hex digits are a valid Postgres uuid. */
const uuidOf = (hex: string) => hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
const FAILED_LOOKUPS = 10 // a minute, per IP

const unauthenticated = (reply: FastifyReply) => reply.code(401).header('www-authenticate', 'Bearer').send({ error: 'unauthenticated' })

/** Route hooks for anything a token may call. `authenticate` runs before
 * validation (onRequest), `connection` after it (preHandler). */
export function bearer({ db, redis }: Pick<Deps, 'db' | 'redis'>) {
  const allow = limiter(redis)
  return {
    /** A live token holding `scope`: 401 if missing, unknown, revoked or expired; 403 without the scope.
     * Without `scope`, the route checks one itself (the records API: it depends on the stream). */
    authenticate: (scope?: string) => async (req: FastifyRequest, reply: FastifyReply) => {
      const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? ''
      const workspace = TOKEN.exec(token)?.[1]
      if (!workspace) return unauthenticated(reply) // malformed: never reaches the database
      const failKey = `bearer:ip:${ipKey(req.ip)}`
      if (Number(await redis.get(`ratelimit:${failKey}`)) >= FAILED_LOOKUPS) {
        return reply.code(429).header('retry-after', 60).send({ error: 'rate_limited' })
      }
      const workspaceId = uuidOf(workspace)
      // A prefix naming the wrong workspace finds no row: RLS hides the real one.
      const [t] = await withTenant(db, workspaceId, (tx) =>
        tx
          .update(apiTokens)
          .set({ lastUsedAt: new Date() })
          .where(and(eq(apiTokens.tokenHash, sha256(token)), isNull(apiTokens.revokedAt), or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, new Date()))))
          .returning({ id: apiTokens.id, scopes: apiTokens.scopes, connectionIds: apiTokens.connectionIds }),
      )
      if (!t) {
        await allow(failKey, FAILED_LOOKUPS)
        return unauthenticated(reply)
      }
      if (scope && !t.scopes.includes(scope)) return reply.code(403).send({ error: 'insufficient_scope' })
      req.bearer = { ...t, workspaceId }
    },
    /** The route's connection: in the token's allowlist, in its workspace (RLS), of this connector (any, without one). Else 404. */
    connection: (connectorId?: string) => async (req: FastifyRequest, reply: FastifyReply) => {
      const { connectionId } = req.params as { connectionId: string }
      const t = req.bearer!
      const allowed = !t.connectionIds || t.connectionIds.includes(connectionId)
      const [found] = allowed
        ? await withTenant(db, t.workspaceId, (tx) =>
            tx
              .select({ id: connections.id, connectorId: connections.connectorId, status: connections.status, settings: connections.settings, lastError: connections.lastError })
              .from(connections)
              .where(and(eq(connections.id, connectionId), connectorId ? eq(connections.connectorId, connectorId) : undefined)),
          )
        : []
      if (!found) return reply.code(404).send({ error: 'not_found' })
      req.gatewayConnection = found
    },
  }
}

// ---- Managing tokens: web session only ---------------------------------------

const scopes = connectors.flatMap((c) => Object.keys(c.scopes))
const Scope = z.enum(scopes as [string, ...string[]])

const Token = z.object({
  id: z.uuid(),
  name: z.string(),
  scopes: z.array(z.string()),
  /** null = every connection in the workspace. */
  connectionIds: z.array(z.uuid()).nullable(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
})

const view = (t: typeof apiTokens.$inferSelect): z.infer<typeof Token> => ({
  id: t.id,
  name: t.name,
  scopes: t.scopes,
  connectionIds: t.connectionIds,
  createdAt: t.createdAt.toISOString(),
  lastUsedAt: t.lastUsedAt?.toISOString() ?? null,
  expiresAt: t.expiresAt?.toISOString() ?? null,
  revokedAt: t.revokedAt?.toISOString() ?? null,
})

export async function tokenRoutes(app: App, deps: Deps) {
  const { db } = deps
  const tags = ['API tokens']

  /** The session's workspace, or a 401 already sent. */
  async function workspaceOf(req: FastifyRequest, reply: FastifyReply) {
    const me = await sessionOf(deps, req)
    if (!me) reply.code(401).send({ error: 'unauthenticated' })
    return me?.workspace.id
  }

  app.get(
    '/v1/tokens',
    { schema: { operationId: 'listTokens', tags, summary: "This workspace's API tokens, newest first, revoked ones included", response: { 200: z.object({ tokens: z.array(Token) }), 401: Err } } },
    async (req, reply) => {
      const ws = await workspaceOf(req, reply)
      if (!ws) return reply
      const rows = await withTenant(db, ws, (tx) => tx.select().from(apiTokens).orderBy(desc(apiTokens.createdAt)))
      return { tokens: rows.map(view) }
    },
  )

  app.post(
    '/v1/tokens',
    {
      schema: {
        operationId: 'createToken',
        tags,
        summary: 'Create an API token. The response is the only time its secret is shown.',
        body: z.object({
          name: z.string().trim().min(1).max(100),
          scopes: z.array(Scope).min(1).max(scopes.length),
          /** Omit for every connection in the workspace. */
          connectionIds: z.array(z.uuid()).min(1).max(100).optional(),
          /** Omit for a token that never expires. */
          expiresAt: z.iso.datetime().refine((s) => Date.parse(s) > Date.now(), 'must be in the future').optional(),
        }),
        response: { 201: z.object({ token: Token, secret: z.string() }), 400: Err, 401: Err, 403: Err },
      },
    },
    async (req, reply) => {
      const ws = await workspaceOf(req, reply)
      if (!ws) return reply
      const { name, scopes, connectionIds, expiresAt } = req.body
      const secret = `msh_${ws.replaceAll('-', '')}_${newToken()}`
      const row = await withTenant(db, ws, async (tx) => {
        if (connectionIds) {
          const found = await tx.select({ id: connections.id }).from(connections).where(inArray(connections.id, connectionIds))
          if (found.length !== new Set(connectionIds).size) return undefined // another workspace's, or none
        }
        const [t] = await tx
          .insert(apiTokens)
          .values({ workspaceId: ws, name, scopes: [...new Set(scopes)], connectionIds: connectionIds && [...new Set(connectionIds)], expiresAt: expiresAt ? new Date(expiresAt) : null, tokenHash: sha256(secret) })
          .returning()
        return t
      })
      if (!row) return reply.code(400).send({ error: 'unknown_connection' })
      return reply.code(201).send({ token: view(row), secret })
    },
  )

  app.delete(
    '/v1/tokens/:id',
    {
      schema: {
        operationId: 'revokeToken',
        tags,
        summary: 'Revoke an API token. It stops working at once; revoking twice is a no-op.',
        params: z.object({ id: z.uuid() }),
        response: { 204: z.null(), 401: Err, 403: Err, 404: Err },
      },
    },
    async (req, reply) => {
      const ws = await workspaceOf(req, reply)
      if (!ws) return reply
      const done = await withTenant(db, ws, (tx) =>
        tx.update(apiTokens).set({ revokedAt: sql`coalesce(${apiTokens.revokedAt}, now())` }).where(eq(apiTokens.id, req.params.id)).returning({ id: apiTokens.id }),
      )
      if (!done.length) return reply.code(404).send({ error: 'not_found' })
      return reply.code(204).send(null)
    },
  )
}
