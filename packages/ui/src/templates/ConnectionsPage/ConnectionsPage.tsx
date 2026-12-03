import { Plug, Plus, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { StatusBadge, type Tone } from '../../atoms/StatusBadge/StatusBadge.tsx'
import { Banner } from '../../blocks/Banner/Banner.tsx'
import { PageHeader } from '../../blocks/PageHeader/PageHeader.tsx'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../../components/ui/alert-dialog.tsx'
import { Button } from '../../components/ui/button.tsx'
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../../components/ui/card.tsx'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog.tsx'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../../components/ui/empty.tsx'
import { Field, FieldDescription, FieldLabel } from '../../components/ui/field.tsx'
import { Input } from '../../components/ui/input.tsx'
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
  /** Called after the person confirms in the dialog. */
  onDisconnect: (connectionId: string) => void
  /** null clears the label. */
  onRename: (connectionId: string, label: string | null) => void
  onSync: (connectionId: string) => void
  /** Connections are still loading: no list, no empty state. */
  loading?: boolean
  /** A page-level error, e.g. the list could not be loaded or a rename failed. */
  error?: string
  /** The signed-in person, for the shell's sign-out. */
  user?: ShellUser
}

const badge: Record<ConnectionStatus, [Tone, string]> = {
  active: ['ok', 'Healthy'],
  needs_reconnect: ['warning', 'Reconnect needed'],
  disabled: ['neutral', 'Paused'],
  error: ['error', 'Sync failed'],
}

const title = (c: ConnectionView) => (c.label ? `${c.connectorName} · ${c.label}` : c.connectorName)

export function ConnectionsPage({ connections, connectors, onConnect, onReconnect, onDisconnect, onRename, onSync, loading, error, user }: ConnectionsPageProps) {
  const broken = connections.filter((c) => c.status === 'needs_reconnect')
  // The connection stays set while its dialog fades out, so the text doesn't blank mid-fade.
  const [renaming, setRenaming] = useState<ConnectionView>()
  const [disconnecting, setDisconnecting] = useState<ConnectionView>()
  const [open, setOpen] = useState<'rename' | 'disconnect'>()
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
        {error && <Banner tone="error" title={error} />}
        {broken.map((c) => (
          <Banner key={c.id} tone="warning" title={`${c.connectorName} (${c.account}) needs reconnecting`}>
            Sync is paused until you reconnect.
          </Banner>
        ))}
        {loading ? (
          <p role="status" className="text-muted-foreground">
            Loading connections…
          </p>
        ) : connections.length === 0 ? (
          !error && (
            <Empty className="border">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Plug aria-hidden />
                </EmptyMedia>
                <EmptyTitle>No connections yet</EmptyTitle>
                <EmptyDescription>Connect an account to start syncing it.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )
        ) : (
          <div className="grid gap-4 sm:grid-cols-[repeat(auto-fill,minmax(20rem,1fr))]">
            {connections.map((c) => {
              const [tone, text] = badge[c.status]
              return (
                <Card key={c.id}>
                  <CardHeader>
                    <CardTitle>
                      <h2>{title(c)}</h2>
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
                    <Button size="sm" variant="ghost" aria-label={`Rename ${title(c)} (${c.account})`} onClick={() => (setRenaming(c), setOpen('rename'))}>
                      Rename
                    </Button>
                    <Button size="sm" variant="ghost" aria-label={`Disconnect ${title(c)} (${c.account})`} onClick={() => (setDisconnecting(c), setOpen('disconnect'))}>
                      Disconnect
                    </Button>
                  </CardFooter>
                </Card>
              )
            })}
          </div>
        )}
      </div>

      <Dialog open={open === 'rename'} onOpenChange={(o) => !o && setOpen(undefined)}>
        <DialogContent>
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              const label = String(new FormData(e.currentTarget).get('label')).trim()
              onRename(renaming!.id, label || null)
              setOpen(undefined)
            }}
          >
            <DialogHeader>
              <DialogTitle>Rename connection</DialogTitle>
              <DialogDescription>
                {renaming?.connectorName} ({renaming?.account})
              </DialogDescription>
            </DialogHeader>
            <Field>
              <FieldLabel htmlFor="connection-label">Label</FieldLabel>
              <Input id="connection-label" name="label" defaultValue={renaming?.label ?? ''} maxLength={100} placeholder="Work" aria-describedby="connection-label-help" />
              <FieldDescription id="connection-label-help">Leave it empty to remove the label.</FieldDescription>
            </Field>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button type="submit">Save</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog open={open === 'disconnect'} onOpenChange={(o) => !o && setOpen(undefined)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Disconnect {disconnecting && title(disconnecting)} ({disconnecting?.account})?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This deletes its credentials and synced data, and apps using it stop working. You can connect the account again later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                onDisconnect(disconnecting!.id)
                setOpen(undefined)
              }}
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  )
}
