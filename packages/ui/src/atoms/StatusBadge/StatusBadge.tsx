import type { ReactNode } from 'react'
import { Badge } from '../../components/ui/badge.tsx'

export type Tone = 'ok' | 'warning' | 'error' | 'neutral'

// Stock shadcn has no success or warning colours, so those get an outline badge
// with a coloured dot. Status is always written in words; colour only reinforces it.
const dot: Partial<Record<Tone, string>> = { ok: 'bg-emerald-500', warning: 'bg-amber-500' }

export function StatusBadge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  if (tone === 'error') return <Badge variant="destructive">{children}</Badge>
  if (tone === 'neutral') return <Badge variant="secondary">{children}</Badge>
  return (
    <Badge variant="outline">
      <span className={`size-1.5 rounded-full ${dot[tone]}`} aria-hidden />
      {children}
    </Badge>
  )
}
