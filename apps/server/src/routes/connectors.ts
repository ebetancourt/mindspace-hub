import { connectors } from '@mindspace-hub/connectors'
import type { Auth } from '@mindspace-hub/sdk'
import { z } from 'zod'
import type { App } from '../app.ts'

const ConnectorSummary = z.object({
  id: z.string(),
  name: z.string(),
  auth: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('oauth2') }),
    /** fields: JSON Schema for the connect form. */
    z.object({ kind: z.literal('api_key'), fields: z.record(z.string(), z.unknown()) }),
    /** Sign in through a browser on the server. fields: JSON Schema of the optional
     * saved sign-in form; when present the user may save them for unattended re-sign-in. */
    z.object({ kind: z.literal('session'), fields: z.record(z.string(), z.unknown()).optional() }),
  ]),
  scopes: z.array(z.object({ id: z.string(), description: z.string() })),
  surfaces: z.array(z.enum(['actions', 'streams', 'proxy', 'mcp'])),
  /** The connect form asks for the service's address (self-hosted, per-tenant). */
  instance: z.object({ label: z.string(), example: z.string(), default: z.string().optional() }).optional(),
})

/** The catalogue the web app builds its connect screens from. */
export async function connectorRoutes(app: App) {
  app.get(
    '/v1/connectors',
    {
      schema: {
        operationId: 'listConnectors',
        tags: ['Connectors'],
        summary: 'List the connection types this server supports',
        response: { 200: z.object({ connectors: z.array(ConnectorSummary) }) },
      },
    },
    () => ({
      connectors: connectors.map((c) => ({
        id: c.id,
        name: c.name,
        auth: catalogueAuth(c.auth),
        scopes: Object.entries(c.scopes).map(([id, description]) => ({ id, description })),
        surfaces: (['actions', 'streams', 'proxy', 'mcp'] as const).filter((s) => c[s]),
        ...(c.instance && { instance: { label: c.instance.label, example: c.instance.example, ...(c.instance.default && { default: c.instance.default }) } }),
      })),
    }),
  )
}

const jsonSchema = (s: z.ZodType) => z.toJSONSchema(s) as Record<string, unknown>

function catalogueAuth(a: Auth) {
  switch (a.kind) {
    case 'api_key':
      return { kind: 'api_key' as const, fields: jsonSchema(a.fields) }
    case 'session':
      return { kind: 'session' as const, ...(a.form && { fields: jsonSchema(a.form.fields) }) }
    case 'oauth2':
      return { kind: 'oauth2' as const }
  }
}
