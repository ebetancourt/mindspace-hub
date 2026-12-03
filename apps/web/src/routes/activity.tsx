// A route only fetches and wires handlers; the page itself is a ui template.
import { SyncActivityPage, type SyncConnectionView, toast } from '@mindspace-hub/ui'
import { useQueries, useQueryClient } from '@tanstack/react-query'
import { api } from '../api.ts'
import { useShellUser } from '../session.tsx'

const minute = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const LOAD_FAILED = 'Sync activity could not be loaded. Reload the page to try again.'
/** Runs change in the background; the page polls while it is open. */
const POLL_MS = 5000

/** Stream ids read as the data they hold: gmail → Gmail, tasks → Tasks. */
const streamName = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const seconds = (from: string, to: string) => {
  const s = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 1000))
  return `Took ${s} second${s === 1 ? '' : 's'}.`
}

export function ActivityRoute() {
  const catalogue = api.query.useQuery('get', '/v1/connectors')
  const list = api.query.useQuery('get', '/v1/connections', {}, { refetchInterval: POLL_MS })
  const queryClient = useQueryClient()
  const connections = list.data?.connections ?? []
  const runs = useQueries({
    queries: connections.map((c) => ({ ...api.query.queryOptions('get', '/v1/connections/{id}/sync-runs', { params: { path: { id: c.id } } }), refetchInterval: POLL_MS })),
  })

  const connectors = new Map(catalogue.data?.connectors.map((c) => [c.id, c]))
  const views: SyncConnectionView[] = connections.map((c, i) => ({
    id: c.id,
    connectorName: connectors.get(c.connectorId)?.name ?? c.connectorId,
    account: c.displayName,
    label: c.label ?? undefined,
    status: c.status,
    lastError: c.lastError ?? undefined,
    detail: c.lastSyncAt ? `Last synced ${minute.format(new Date(c.lastSyncAt))}.` : 'Not synced yet.',
    syncable: connectors.get(c.connectorId)?.surfaces.includes('streams'),
    runs: (runs[i]?.data?.runs ?? []).map((r) => ({
      id: r.id,
      stream: streamName(r.stream),
      status: r.status,
      records: r.recordCount,
      started: minute.format(new Date(r.startedAt)),
      detail: r.error ?? (r.finishedAt ? seconds(r.startedAt, r.finishedAt) : undefined),
    })),
  }))

  async function syncNow(id: string) {
    const res = await api.fetch.POST('/v1/connections/{id}/sync', { params: { path: { id } } }).catch(() => undefined)
    if (res?.response.status === 202) toast.success('Sync started. New runs appear here in a few seconds.')
    else toast.error(res?.error?.error === 'needs_reconnect' ? 'Reconnect the account on the Connections page first.' : 'The sync did not start. Try again.')
    await queryClient.invalidateQueries({ queryKey: ['get', '/v1/connections/{id}/sync-runs'] })
  }

  return (
    <SyncActivityPage
      connections={views}
      loading={list.isPending || catalogue.isPending}
      error={list.isError || catalogue.isError || runs.some((r) => r.isError) ? LOAD_FAILED : undefined}
      onSync={syncNow}
      user={useShellUser()}
    />
  )
}
