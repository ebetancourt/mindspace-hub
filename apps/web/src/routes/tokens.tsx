// A route only fetches and wires handlers; the page itself is a ui template.
import type { operations } from '@mindspace-hub/client'
import { ApiTokensPage, type TokenView } from '@mindspace-hub/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../api.ts'
import { signOut, useMe } from '../session.tsx'

const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })
const minute = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
/** The catalogue's scope ids; the picker offers only those. */
type Scopes = operations['createToken']['requestBody']['content']['application/json']['scopes']
const fallback = 'Mindspace Hub could not be reached. Try again.'

export function TokensRoute() {
  const me = useMe()
  const catalogue = api.query.useQuery('get', '/v1/connectors')
  const tokens = api.query.useQuery('get', '/v1/tokens')
  const queryClient = useQueryClient()
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['get', '/v1/tokens'] })
  const [state, setState] = useState<{ pending?: boolean; error?: string; created?: { name: string; secret: string } }>({})

  const now = Date.now()
  const views: TokenView[] = (tokens.data?.tokens ?? []).map((t) => ({
    id: t.id,
    name: t.name,
    scopes: t.scopes,
    status: t.revokedAt ? 'revoked' : t.expiresAt && Date.parse(t.expiresAt) <= now ? 'expired' : 'active',
    created: day.format(new Date(t.createdAt)),
    lastUsed: t.lastUsedAt ? minute.format(new Date(t.lastUsedAt)) : 'Never',
    expires: t.expiresAt ? day.format(new Date(t.expiresAt)) : 'Never',
  }))

  return (
    <ApiTokensPage
      tokens={views}
      scopeGroups={(catalogue.data?.connectors ?? []).map((c) => ({ connectorName: c.name, scopes: c.scopes }))}
      created={state.created}
      pending={state.pending}
      error={state.error}
      onDismissSecret={() => setState({})}
      onCreate={async ({ name, scopes, expiresInDays }) => {
        setState({ pending: true })
        const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 864e5).toISOString() : undefined
        const res = await api.fetch.POST('/v1/tokens', { body: { name, scopes: scopes as Scopes, expiresAt } }).catch(() => undefined)
        if (!res?.data) return setState({ error: fallback })
        setState({ created: { name: res.data.token.name, secret: res.data.secret } })
        await refresh()
      }}
      onRevoke={async (id) => {
        const res = await api.fetch.DELETE('/v1/tokens/{id}', { params: { path: { id } } }).catch(() => undefined)
        if (!res?.response.ok) alert('The token was not revoked. Try again.')
        await refresh()
      }}
      user={me.data && { email: me.data.user.email, onSignOut: signOut }}
    />
  )
}
