import { KeyRound, Plus } from 'lucide-react'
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
import { Checkbox } from '../../components/ui/checkbox.tsx'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog.tsx'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../../components/ui/empty.tsx'
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '../../components/ui/field.tsx'
import { Input } from '../../components/ui/input.tsx'
import { NativeSelect, NativeSelectOption } from '../../components/ui/native-select.tsx'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table.tsx'
import { AppShell, type ShellUser } from '../AppShell/AppShell.tsx'

export type TokenStatus = 'active' | 'revoked' | 'expired'

export type TokenView = {
  id: string
  name: string
  scopes: string[]
  status: TokenStatus
  /** Already formatted, e.g. "2 Dec 2026". */
  created: string
  /** e.g. "2 Dec 2026, 14:03" or "Never". */
  lastUsed: string
  /** e.g. "2 Mar 2027" or "Never". */
  expires: string
}

/** The scope picker: one group per connector, from GET /v1/connectors. */
export type ScopeGroup = { connectorName: string; scopes: { id: string; description: string }[] }

export type NewToken = { name: string; scopes: string[]; expiresInDays: number | null }

export type ApiTokensPageProps = {
  tokens: TokenView[]
  scopeGroups: ScopeGroup[]
  onCreate: (token: NewToken) => void
  onRevoke: (tokenId: string) => void
  /** Set once a token is created: the only time its secret is shown. */
  created?: { name: string; secret: string }
  /** The create dialog closed; forget the secret and any error. */
  onDismissSecret: () => void
  /** Creating is in flight. */
  pending?: boolean
  /** Shown in the create dialog, e.g. "Mindspace Hub could not be reached. Try again." */
  error?: string
  /** Opens the create dialog on first render (stories). */
  defaultCreateOpen?: boolean
  user?: ShellUser
}

const badge: Record<TokenStatus, [Tone, string]> = {
  active: ['ok', 'Active'],
  revoked: ['neutral', 'Revoked'],
  expired: ['neutral', 'Expired'],
}

const expiries = [
  ['30', 'In 30 days'],
  ['90', 'In 90 days'],
  ['365', 'In 1 year'],
  ['', 'Never'],
] as const

export function ApiTokensPage(p: ApiTokensPageProps) {
  const [open, setOpen] = useState(p.defaultCreateOpen ?? false)
  const [revoking, setRevoking] = useState<TokenView>()
  const close = () => {
    setOpen(false)
    p.onDismissSecret()
  }

  return (
    <AppShell current="tokens" user={p.user}>
      <PageHeader
        title="API tokens"
        description="Apps and agents use a token to call Mindspace Hub. Each token can do only what its scopes allow."
        actions={
          <Button onClick={() => setOpen(true)}>
            <Plus aria-hidden />
            Create token
          </Button>
        }
      />
      {p.tokens.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <KeyRound aria-hidden />
            </EmptyMedia>
            <EmptyTitle>No API tokens yet</EmptyTitle>
            <EmptyDescription>Create a token to let an app or agent use your connections.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Scopes</TableHead>
              <TableHead>Created</TableHead>
              <TableHead>Last used</TableHead>
              <TableHead>Expires</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {p.tokens.map((t) => {
              const [tone, text] = badge[t.status]
              return (
                <TableRow key={t.id}>
                  <TableCell className="font-medium">{t.name}</TableCell>
                  <TableCell className="whitespace-normal">{t.scopes.join(', ')}</TableCell>
                  <TableCell>{t.created}</TableCell>
                  <TableCell>{t.lastUsed}</TableCell>
                  <TableCell>{t.expires}</TableCell>
                  <TableCell>
                    <StatusBadge tone={tone}>{text}</StatusBadge>
                  </TableCell>
                  <TableCell className="text-right">
                    {t.status === 'active' && (
                      <Button size="sm" variant="ghost" aria-label={`Revoke token ${t.name}`} onClick={() => setRevoking(t)}>
                        Revoke token
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      )}

      <Dialog open={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
          {p.created ? <Secret {...p.created} /> : <CreateForm {...p} />}
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!revoking} onOpenChange={(o) => !o && setRevoking(undefined)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke {revoking?.name}?</AlertDialogTitle>
            <AlertDialogDescription>Apps and agents using this token stop working at once. This can't be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                p.onRevoke(revoking!.id)
                setRevoking(undefined)
              }}
            >
              Revoke token
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  )
}

function CreateForm({ scopeGroups, onCreate, pending, error }: ApiTokensPageProps) {
  const [scopes, setScopes] = useState<string[]>([])
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault()
        const f = new FormData(e.currentTarget)
        const days = String(f.get('expires'))
        onCreate({ name: String(f.get('name')).trim(), scopes, expiresInDays: days ? Number(days) : null })
      }}
    >
      <DialogHeader>
        <DialogTitle>Create token</DialogTitle>
        <DialogDescription>Choose what this token may do. You see the token once, after you create it.</DialogDescription>
      </DialogHeader>
      {error && <Banner tone="error" title={error} />}
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="token-name">Name</FieldLabel>
          <Input id="token-name" name="name" required maxLength={100} pattern=".*\S.*" placeholder="e.g. Laptop agent" />
        </Field>
        {scopeGroups.map((g) => (
          <FieldSet key={g.connectorName}>
            <FieldLegend variant="label">{g.connectorName}</FieldLegend>
            {g.scopes.map((s) => (
              <Field key={s.id} orientation="horizontal">
                <Checkbox
                  id={`scope-${s.id}`}
                  checked={scopes.includes(s.id)}
                  onCheckedChange={(on) => setScopes((all) => (on ? [...all, s.id] : all.filter((x) => x !== s.id)))}
                />
                <FieldLabel htmlFor={`scope-${s.id}`} className="font-normal">
                  {s.description} <span className="text-muted-foreground">({s.id})</span>
                </FieldLabel>
              </Field>
            ))}
          </FieldSet>
        ))}
        <Field>
          <FieldLabel htmlFor="token-expires">Expires</FieldLabel>
          <NativeSelect id="token-expires" name="expires" defaultValue="90">
            {expiries.map(([v, label]) => (
              <NativeSelectOption key={v} value={v}>
                {label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      </FieldGroup>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" disabled={pending} />}>Cancel</DialogClose>
        <Button type="submit" disabled={pending || scopes.length === 0}>
          Create token
        </Button>
      </DialogFooter>
    </form>
  )
}

function Secret({ name, secret }: { name: string; secret: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <>
      <DialogHeader>
        <DialogTitle>Copy your token</DialogTitle>
        <DialogDescription>{name} is ready. Copy it now: you won't see it again.</DialogDescription>
      </DialogHeader>
      <Field>
        <FieldLabel htmlFor="token-secret">Token</FieldLabel>
        <Input id="token-secret" readOnly value={secret} className="font-mono" onFocus={(e) => e.currentTarget.select()} />
        <FieldDescription aria-live="polite">{copied ? 'Copied.' : 'Send it as Authorization: Bearer <token>.'}</FieldDescription>
      </Field>
      <DialogFooter>
        <Button variant="outline" onClick={() => navigator.clipboard.writeText(secret).then(() => setCopied(true))}>
          Copy token
        </Button>
        <DialogClose render={<Button />}>Done</DialogClose>
      </DialogFooter>
    </>
  )
}
