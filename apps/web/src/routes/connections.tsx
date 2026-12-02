// A route only fetches and wires handlers; the page itself is a ui template.
import { ConnectionsPage, type ConnectionView } from '@mindspace-hub/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../api.ts'
import { useShellUser } from '../session.tsx'

const LOAD_FAILED = 'Connections could not be loaded. Reload the page to try again.'

export function ConnectionsRoute() {
  const catalogue = api.query.useQuery('get', '/v1/connectors')
  const list = api.query.useQuery('get', '/v1/connections')
  const queryClient = useQueryClient()
  const [actionError, setActionError] = useState<string>()
  const todo = (what: string) => () => alert(`${what}: not built yet (docs/build-plan.md)`)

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
      onConnect={todo('Connect')}
      onReconnect={todo('Reconnect')}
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
