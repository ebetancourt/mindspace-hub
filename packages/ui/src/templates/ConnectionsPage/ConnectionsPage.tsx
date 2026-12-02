import { Plug, Plus, RefreshCw } from 'lucide-react'
import { StatusBadge, type Tone } from '../../atoms/StatusBadge/StatusBadge.tsx'
import { Banner } from '../../blocks/Banner/Banner.tsx'
import { PageHeader } from '../../blocks/PageHeader/PageHeader.tsx'
import { Button } from '../../components/ui/button.tsx'
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../../components/ui/card.tsx'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../../components/ui/empty.tsx'
import { AppShell, type ShellUser } from '../AppShell/AppShell.tsx'

export type ConnectionStatus = 'active' | 'needs_reconnect' | 'disabled' | 'error'

export type ConnectionView = {
  id: string
  connectorName: string
  /** The upstream account, e.g. an email address. */
  account: string
  /** User-chosen, e.g. "Work". */
  label?: string
  status: ConnectionStatus
  /** e.g. "Last synced 4 minutes ago." */
  detail: string
}

export type ConnectionsPageProps = {
  connections: ConnectionView[]
  /** Connection types the user can add. Every type allows more than one account. */
  connectors: { id: string; name: string }[]
  onConnect: (connectorId: string) => void
  onReconnect: (connectionId: string) => void
  onDisconnect: (connectionId: string) => void
  onSync: (connectionId: string) => void
  /** The signed-in person, for the shell's sign-out. */
  user?: ShellUser
}

const badge: Record<ConnectionStatus, [Tone, string]> = {
  active: ['ok', 'Healthy'],
  needs_reconnect: ['warning', 'Reconnect needed'],
  disabled: ['neutral', 'Paused'],
  error: ['error', 'Sync failed'],
}

export function ConnectionsPage({ connections, connectors, onConnect, onReconnect, onDisconnect, onSync, user }: ConnectionsPageProps) {
  const broken = connections.filter((c) => c.status === 'needs_reconnect')
  return (
    <AppShell current="connections" user={user}>
      <PageHeader
        title="Connections"
        description="Accounts Mindspace Hub syncs for you. Connect as many accounts of each type as you need."
        actions={connectors.map((c) => (
          <Button key={c.id} onClick={() => onConnect(c.id)}>
            <Plus aria-hidden />
            Connect {c.name}
          </Button>
        ))}
      />
      <div className="flex flex-col gap-4">
        {broken.map((c) => (
          <Banner key={c.id} tone="warning" title={`${c.connectorName} (${c.account}) needs reconnecting`}>
            Sync is paused until you reconnect.
          </Banner>
        ))}
        {connections.length === 0 ? (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Plug aria-hidden />
              </EmptyMedia>
              <EmptyTitle>No connections yet</EmptyTitle>
              <EmptyDescription>Connect an account to start syncing it.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="grid gap-4 sm:grid-cols-[repeat(auto-fill,minmax(20rem,1fr))]">
            {connections.map((c) => {
              const [tone, text] = badge[c.status]
              return (
                <Card key={c.id}>
                  <CardHeader>
                    <CardTitle>
                      <h2>{c.label ? `${c.connectorName} · ${c.label}` : c.connectorName}</h2>
                    </CardTitle>
                    <CardDescription>{c.account}</CardDescription>
                    <CardAction>
                      <StatusBadge tone={tone}>{text}</StatusBadge>
                    </CardAction>
                  </CardHeader>
                  <CardContent className="text-muted-foreground">{c.detail}</CardContent>
                  <CardFooter className="gap-2">
                    {c.status === 'needs_reconnect' ? (
                      <Button size="sm" variant="outline" onClick={() => onReconnect(c.id)}>
                        Reconnect {c.connectorName}
                      </Button>
                    ) : (
                      <Button size="sm" variant="outline" onClick={() => onSync(c.id)}>
                        <RefreshCw aria-hidden />
                        Sync now
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => onDisconnect(c.id)}>
                      Disconnect
                    </Button>
                  </CardFooter>
                </Card>
              )
            })}
          </div>
        )}
      </div>
    </AppShell>
  )
}
