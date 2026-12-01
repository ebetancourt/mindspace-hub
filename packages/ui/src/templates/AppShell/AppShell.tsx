import { Activity, KeyRound, Plug, User } from 'lucide-react'
import type { ReactNode } from 'react'
import { buttonVariants } from '../../components/ui/button.tsx'

export type Section = 'connections' | 'activity' | 'tokens' | 'account'

const nav = [
  { id: 'connections', label: 'Connections', href: '/', Icon: Plug },
  { id: 'activity', label: 'Sync activity', href: '/activity', Icon: Activity },
  { id: 'tokens', label: 'API tokens', href: '/tokens', Icon: KeyRound },
  { id: 'account', label: 'Account', href: '/account', Icon: User },
] as const

/** The frame around every signed-in page. */
export function AppShell({ current, children }: { current: Section; children: ReactNode }) {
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
      </nav>
      <main className="flex-1 p-6 md:p-8">{children}</main>
    </div>
  )
}
