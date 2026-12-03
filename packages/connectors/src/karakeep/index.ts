import { action, apiKey, defineConnector, z } from '@mindspace-hub/sdk'

// Karakeep (formerly Hoarder), the bookmark manager: the hosted cloud by default,
// or any self-hosted Karakeep at the address the person enters.
// API: https://github.com/karakeep-app/karakeep/blob/main/packages/open-api/karakeep-openapi-spec.json
export default defineConnector({
  id: 'karakeep',
  name: 'Karakeep',
  auth: apiKey({
    fields: z.object({
      apiKey: z.string({ error: 'Enter your API key' }).trim().min(1, 'Enter your API key').max(512, 'That key is too long').meta({ title: 'API key', description: 'In Karakeep: Settings → API Keys' }),
    }),
    header: 'Authorization',
    format: 'Bearer {apiKey}',
  }),
  instance: { label: 'Karakeep address', example: 'https://karakeep.example.com', default: 'https://cloud.karakeep.com', path: '/api/v1' },
  identify: async (ctx) => {
    const me = await ctx.json<{ id: string; name: string | null; email: string | null }>('/users/me')
    return { externalId: me.id, name: me.email ?? me.name ?? me.id }
  },
  scopes: {
    'karakeep:read': 'Read bookmarks',
  },
  actions: {
    listBookmarks: action({
      method: 'GET',
      path: '/bookmarks',
      scope: 'karakeep:read',
      summary: 'List bookmarks, newest first',
      input: z.object({ cursor: z.string().optional() }),
      run: (ctx, input) => ctx.json(`/bookmarks${input.cursor ? `?cursor=${encodeURIComponent(input.cursor)}` : ''}`),
    }),
  },
})
