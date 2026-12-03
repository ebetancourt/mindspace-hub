// A route only fetches and wires handlers; the page itself is a ui template.
import { ConnectionsPage, type ConnectionView, toast } from '@mindspace-hub/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api } from '../api.ts'
import { useShellUser } from '../session.tsx'

const LOAD_FAILED = 'Connections could not be loaded. Reload the page to try again.'
/** Set by the OAuth callback's redirect: /?connect_error=<reason>. */
const connectErrors: Record<string, string> = {
  denied: 'The connection was cancelled.',
  state: 'That connect link expired or was already used. Try again.',
  no_refresh_token: 'The provider did not allow offline access. Try again and approve every permission.',
}
const CONNECT_FAILED = 'The account could not be connected. Try again.'

export function ConnectionsRoute() {
  const catalogue = api.query.useQuery('get', '/v1/connectors')
  const list = api.query.useQuery('get', '/v1/connections')
  const queryClient = useQueryClient()
  const [actionError, setActionError] = useState<string>()
  const todo = (what: string) => () => alert(`${what}: not built yet (docs/build-plan.md)`)

  // Back from the provider: say how it went, once, and drop the query.
  const catalogueData = catalogue.data
  useEffect(() => {
    const q = new URLSearchParams(location.search)
    const connected = q.get('connected')
    const error = q.get('connect_error')
    if (!catalogueData || (!connected && !error)) return
    if (connected) toast.success(`${catalogueData.connectors.find((c) => c.id === connected)?.name ?? connected} connected.`)
    else toast.error(connectErrors[error!] ?? CONNECT_FAILED)
    history.replaceState(null, '', '/')
  }, [catalogueData])

  /** Connect and reconnect are one flow: the provider sends the person back to /v1/oauth/callback. */
  async function connect(connectorId: string) {
    setActionError(undefined)
    const res = await api.fetch.POST('/v1/connections', { body: { connectorId } }).catch(() => undefined)
    if (res?.data) location.assign(res.data.authorizeUrl)
    else setActionError(res?.response.status === 404 && res.error?.error === 'not_configured' ? 'This server has no OAuth client for that service yet.' : CONNECT_FAILED)
  }

  const names = new Map(catalogue.data?.connectors.map((c) => [c.id, c.name]))
  const connections: ConnectionView[] = (list.data?.connections ?? []).map((c) => ({
    id: c.id,
    connectorName: names.get(c.connectorId) ?? c.connectorId,
    account: c.displayName,
    label: c.label ?? undefined,
    status: c.status,
    detail: c.lastError ?? (c.lastSyncAt ? `Last synced ${new Date(c.lastSyncAt).toLocaleString()}.` : 'Not synced yet.'),
  }))

  /** Runs a write, then refetches the list; a failure shows a banner. */
  async function write(failed: string, run: () => Promise<{ response: Response }>) {
    setActionError(undefined)
    const res = await run().catch(() => undefined)
    if (!res?.response.ok) setActionError(failed)
    await queryClient.invalidateQueries({ queryKey: ['get', '/v1/connections'] })
  }

  return (
    <ConnectionsPage
      connectors={catalogue.data?.connectors ?? []}
      connections={connections}
      loading={list.isPending || catalogue.isPending}
      error={list.isError || catalogue.isError ? LOAD_FAILED : actionError}
      onConnect={connect}
      onReconnect={(id) => {
        const c = list.data?.connections.find((c) => c.id === id)
        if (c) void connect(c.connectorId)
      }}
      onRename={(id, label) =>
        write('The label was not saved. Try again.', () => api.fetch.PATCH('/v1/connections/{id}', { params: { path: { id } }, body: { label } }))
      }
      onDisconnect={(id) =>
        write('The account was not disconnected. Try again.', () =>
          api.fetch.DELETE('/v1/connections/{id}', { params: { path: { id }, header: { confirm: 'true' } } }),
        )
      }
      onSync={todo('Sync')}
      user={useShellUser()}
    />
  )
}
