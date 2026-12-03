import { Activity, RefreshCw } from 'lucide-react'
import { StatusBadge, type Tone } from '../../atoms/StatusBadge/StatusBadge.tsx'
import { Banner } from '../../blocks/Banner/Banner.tsx'
import { PageHeader } from '../../blocks/PageHeader/PageHeader.tsx'
import { Button, buttonVariants } from '../../components/ui/button.tsx'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card.tsx'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../../components/ui/empty.tsx'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table.tsx'
import { AppShell, type ShellUser } from '../AppShell/AppShell.tsx'
import type { ConnectionStatus } from '../ConnectionsPage/ConnectionsPage.tsx'

export type SyncRunView = {
  id: string
  /** e.g. "Gmail", "Tasks". */
  stream: string
  status: 'running' | 'ok' | 'failed'
  records: number
  /** e.g. "3 Dec, 14:03". */
  started: string
  /** The error for a failed run, or how long a finished one took. */
  detail?: string
}

export type SyncConnectionView = {
  id: string
  connectorName: string
  account: string
  label?: string
  status: ConnectionStatus
  /** The latest sync error, shown while the connection is failing. */
  lastError?: string
  /** e.g. "Last synced 3 Dec, 14:03." or "Not synced yet." */
  detail: string
  /** Newest first. */
  runs: SyncRunView[]
  /** False for a connection with nothing to sync: no Sync now button. */
  syncable?: boolean
}

export type SyncActivityPageProps = {
  connections: SyncConnectionView[]
  onSync: (connectionId: string) => void
  loading?: boolean
  error?: string
  user?: ShellUser
}

const health: Record<ConnectionStatus, [Tone, string]> = {
  active: ['ok', 'Healthy'],
  needs_reconnect: ['warning', 'Reconnect needed'],
  disabled: ['neutral', 'Paused'],
  error: ['error', 'Sync failing'],
}
const runStatus: Record<SyncRunView['status'], [Tone, string]> = { running: ['neutral', 'Running'], ok: ['ok', 'Done'], failed: ['error', 'Failed'] }
const title = (c: SyncConnectionView) => (c.label ? `${c.connectorName} · ${c.label}` : c.connectorName)

/** Is sync working? One card per connection: its health, then its recent runs. */
export function SyncActivityPage({ connections, onSync, loading, error, user }: SyncActivityPageProps) {
  return (
    <AppShell current="activity" user={user}>
      <PageHeader title="Sync activity" description="Mindspace Hub syncs each account every 15 minutes. Recent runs are listed newest first." />
      <div className="flex flex-col gap-4">
        {error && <Banner tone="error" title={error} />}
        {loading ? (
          <p role="status" className="text-muted-foreground">
            Loading sync activity…
          </p>
        ) : connections.length === 0 ? (
          !error && (
            <Empty className="border">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Activity aria-hidden />
                </EmptyMedia>
                <EmptyTitle>Nothing to sync yet</EmptyTitle>
                <EmptyDescription>Connect an account and its first sync starts straight away.</EmptyDescription>
              </EmptyHeader>
              <a href="/" className={buttonVariants({ variant: 'outline' })}>
                Go to Connections
              </a>
            </Empty>
          )
        ) : (
          connections.map((c) => {
            const [tone, text] = health[c.status]
            const name = `${title(c)} (${c.account})`
            return (
              <Card key={c.id} aria-label={name} role="region">
                <CardHeader>
                  <CardTitle>
                    <h2>{title(c)}</h2>
                  </CardTitle>
                  <CardDescription>
                    {c.account}. {c.detail}
                  </CardDescription>
                  <CardAction className="flex items-center gap-2">
                    <StatusBadge tone={tone}>{text}</StatusBadge>
                    {c.syncable !== false && c.status !== 'needs_reconnect' && c.status !== 'disabled' && (
                      <Button size="sm" variant="outline" aria-label={`Sync now ${name}`} onClick={() => onSync(c.id)}>
                        <RefreshCw aria-hidden />
                        Sync now
                      </Button>
                    )}
                  </CardAction>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                  {c.status === 'needs_reconnect' && (
                    <Banner tone="warning" title="Sync is paused until you reconnect" actions={<a href="/" className={buttonVariants({ size: 'sm', variant: 'outline' })}>Go to Connections</a>}>
                      {c.connectorName} stopped accepting Mindspace Hub's access. Reconnect it on the Connections page.
                    </Banner>
                  )}
                  {c.status === 'error' && (
                    <Banner tone="error" title="The last sync failed">
                      {c.lastError && `${c.lastError}. `}Mindspace Hub tries again at the next scheduled sync.
                    </Banner>
                  )}
                  {c.runs.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{c.syncable === false ? 'This account has nothing to sync. Apps use it through the API.' : 'No syncs yet.'}</p>
                  ) : (
                    <Table aria-label={`Recent syncs of ${name}`}>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Data</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead className="text-right">Records</TableHead>
                          <TableHead>Started</TableHead>
                          <TableHead>Detail</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {c.runs.map((r) => {
                          const [rTone, rText] = runStatus[r.status]
                          return (
                            <TableRow key={r.id}>
                              <TableCell>{r.stream}</TableCell>
                              <TableCell>
                                <StatusBadge tone={rTone}>{rText}</StatusBadge>
                              </TableCell>
                              <TableCell className="text-right tabular-nums">{r.records.toLocaleString()}</TableCell>
                              <TableCell>{r.started}</TableCell>
                              <TableCell className="max-w-md whitespace-normal text-muted-foreground">{r.detail}</TableCell>
                            </TableRow>
                          )
                        })}
                      </TableBody>
                    </Table>
                  )}
                </CardContent>
              </Card>
            )
          })
        )}
      </div>
    </AppShell>
  )
}
