import { Activity, KeyRound, LogOut, Plug, User } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button, buttonVariants } from '../../components/ui/button.tsx'
import { Toaster } from '../../components/ui/sonner.tsx'

export type Section = 'connections' | 'activity' | 'tokens' | 'account'

const nav = [
  { id: 'connections', label: 'Connections', href: '/', Icon: Plug },
  { id: 'activity', label: 'Sync activity', href: '/activity', Icon: Activity },
  { id: 'tokens', label: 'API tokens', href: '/tokens', Icon: KeyRound },
  { id: 'account', label: 'Account', href: '/account', Icon: User },
] as const

/** The signed-in person and their workspace, shown under the nav with a way to sign out. */
export type ShellUser = { email: string; workspace: string; onSignOut: () => void }

/** The frame around every signed-in page. */
export function AppShell({ current, user, children }: { current: Section; user?: ShellUser; children: ReactNode }) {
  return (
    <div className="flex min-h-svh flex-col bg-background md:flex-row">
      <nav aria-label="Main" className="flex shrink-0 flex-col gap-1 border-b bg-sidebar p-3 text-sidebar-foreground md:w-60 md:border-r md:border-b-0">
        <div className="mb-3 flex items-center gap-2 px-2 py-1 font-heading font-semibold">
          <span className="size-6 rounded-md bg-primary" aria-hidden />
          Mindspace Hub
        </div>
        {nav.map(({ id, label, href, Icon }) => (
          <a
            key={id}
            href={href}
            aria-current={id === current ? 'page' : undefined}
            className={buttonVariants({ variant: 'ghost', className: 'justify-start aria-[current=page]:bg-muted' })}
          >
            <Icon aria-hidden />
            {label}
          </a>
        ))}
        {user && (
          <div className="mt-auto flex flex-col gap-1 border-t pt-3">
            <span className="truncate px-2 text-sm font-medium">{user.workspace}</span>
            <span className="truncate px-2 text-sm text-muted-foreground">{user.email}</span>
            <Button variant="ghost" className="justify-start" onClick={user.onSignOut}>
              <LogOut aria-hidden />
              Sign out
            </Button>
          </div>
        )}
      </nav>
      <main className="flex-1 p-6 md:p-8">{children}</main>
      <Toaster />
    </div>
  )
}
