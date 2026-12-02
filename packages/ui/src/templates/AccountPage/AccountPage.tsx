import { useState } from 'react'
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
  AlertDialogTrigger,
} from '../../components/ui/alert-dialog.tsx'
import { Button } from '../../components/ui/button.tsx'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../../components/ui/card.tsx'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../../components/ui/field.tsx'
import { Input } from '../../components/ui/input.tsx'
import { AppShell, type ShellUser } from '../AppShell/AppShell.tsx'

export type AccountPageProps = {
  account: { name: string | null; email: string; workspaceName: string }
  onSave: (values: { name: string; workspaceName: string }) => void
  onDelete: () => void
  pending?: boolean
  /** Shown above the form, e.g. "Changes saved." */
  notice?: { tone: 'ok' | 'error'; text: string }
  /** The signed-in person, for the shell's workspace name and sign-out. */
  user?: ShellUser
}

/** Your name, email and workspace name, and deleting the account. Sign-out is in the shell. */
export function AccountPage({ account, onSave, onDelete, pending, notice, user }: AccountPageProps) {
  const [confirming, setConfirming] = useState(false)
  return (
    <AppShell current="account" user={user}>
      <PageHeader title="Account" description="Your profile and the workspace your connections belong to." />
      <div className="flex max-w-xl flex-col gap-6">
        {notice && <Banner tone={notice.tone} title={notice.text} />}
        <Card>
          <CardHeader>
            <CardTitle>
              <h2>Profile and workspace</h2>
            </CardTitle>
          </CardHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const f = new FormData(e.currentTarget)
              onSave({ name: String(f.get('name')), workspaceName: String(f.get('workspaceName')) })
            }}
          >
            <CardContent>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="name">Name</FieldLabel>
                  <Input id="name" name="name" autoComplete="name" maxLength={100} defaultValue={account.name ?? ''} />
                </Field>
                <Field>
                  <FieldLabel htmlFor="email">Email</FieldLabel>
                  <Input id="email" type="email" value={account.email} readOnly aria-describedby="email-help" />
                  <FieldDescription id="email-help">You sign in with this email. It can't be changed yet.</FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor="workspaceName">Workspace name</FieldLabel>
                  <Input id="workspaceName" name="workspaceName" required pattern=".*\S.*" maxLength={100} defaultValue={account.workspaceName} />
                </Field>
              </FieldGroup>
            </CardContent>
            <CardFooter className="mt-6">
              <Button type="submit" disabled={pending}>
                Save changes
              </Button>
            </CardFooter>
          </form>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>
              <h2>Delete account</h2>
            </CardTitle>
            <CardDescription>Deletes your account, your workspace and every connection in it. This can't be undone.</CardDescription>
          </CardHeader>
          <CardFooter>
            <AlertDialog open={confirming} onOpenChange={setConfirming}>
              <AlertDialogTrigger render={<Button variant="destructive" disabled={pending} />}>Delete account</AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete your account?</AlertDialogTitle>
                  <AlertDialogDescription>
                    {account.email}, the workspace "{account.workspaceName}" and every connection in it are deleted now. This can't be undone.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep account</AlertDialogCancel>
                  <AlertDialogAction
                    variant="destructive"
                    onClick={() => {
                      setConfirming(false)
                      onDelete()
                    }}
                  >
                    Delete account
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </CardFooter>
        </Card>
      </div>
    </AppShell>
  )
}
