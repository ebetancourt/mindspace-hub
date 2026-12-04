import { defineConnector, session, z } from '@mindspace-hub/sdk'

// Development and verification only: a session connector for the verify skill's fake cookie site
// (.claude/skills/verify-mindspace-hub/fake-cookie-site.ts), registered only with MINDSPACE_TEST_SITE=1.
// The person enters the site's address, as for a self-hosted service; production's SSRF guard would refuse a
// loopback one anyway.
export default defineConnector({
  id: 'test-site',
  name: 'Test site',
  auth: session({
    loginUrl: '/login',
    domains: [], // the instance's host only
    signedIn: { cookie: 'sid' },
    form: {
      fields: z.object({
        email: z.string().trim().min(1, 'Enter your email').meta({ title: 'Email' }),
        password: z.string().min(1, 'Enter your password').meta({ title: 'Password' }),
      }),
      selectors: { email: '#email', password: '#password' },
      submit: 'button[type=submit]',
    },
  }),
  instance: { label: 'Site address', example: 'https://site.example' },
  identify: async (ctx) => {
    const me = await ctx.json<{ user: string | null }>('/api/me')
    if (!me.user) throw new Error('test-site: not signed in')
    return { externalId: me.user, name: `${me.user}@example.com` }
  },
  scopes: {}, // no actions: it exists to be signed in to
})
