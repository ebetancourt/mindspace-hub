import { action, apiKey, defineConnector, z } from '@mindspace-hub/sdk'

// Development and verification only: an API key placed every way at once (a query parameter, a header map
// and HTTP Basic), against the verify skill's fake upstream, which echoes what it received
// (.claude/skills/verify-mindspace-hub/fake-upstream.ts, /echo). Registered only with MINDSPACE_TEST_SITE=1.
export default defineConnector({
  id: 'test-key',
  name: 'Test API key',
  auth: apiKey({
    fields: z.object({
      user: z.string().trim().min(1, 'Enter a user').meta({ title: 'User' }),
      token: z.string().min(1, 'Enter a token').meta({ title: 'Token' }),
    }),
    query: { key: '{token}' },
    headers: { 'X-Api-User': '{user}' },
    basic: { user: '{user}', pass: '{token}' },
  }),
  instance: { label: 'Echo address', example: 'https://echo.example' },
  identify: async (ctx) => {
    const me = await ctx.json<{ user: string }>('/me')
    return { externalId: me.user, name: me.user }
  },
  scopes: { 'test-key:read': 'Read what the upstream received', 'test-key:proxy': 'Raw reads' },
  actions: {
    received: action({
      method: 'GET',
      path: '/received',
      scope: 'test-key:read',
      summary: 'What the upstream received',
      input: z.object({ fail: z.string().optional() }),
      run: (ctx, input) => ctx.json(`/received?${new URLSearchParams(input)}`),
    }),
  },
  proxy: { allow: ['GET /received'] },
})
