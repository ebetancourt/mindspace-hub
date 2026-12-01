import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { Alert, AlertDescription, AlertTitle } from '../../components/ui/alert.tsx'

export type BannerProps = {
  tone?: 'info' | 'ok' | 'warning' | 'error'
  title: ReactNode
  children?: ReactNode
  actions?: ReactNode
}

const icons = { info: Info, ok: CircleCheck, warning: TriangleAlert, error: CircleAlert }

/** A page-level message. Only errors interrupt a screen reader; the rest are polite. */
export function Banner({ tone = 'info', title, children, actions }: BannerProps) {
  const Icon = icons[tone]
  return (
    <Alert variant={tone === 'error' ? 'destructive' : 'default'} role={tone === 'error' ? 'alert' : 'status'}>
      <Icon aria-hidden />
      <AlertTitle>{title}</AlertTitle>
      {(children || actions) && (
        <AlertDescription>
          {children}
          {actions && <div className="mt-2 flex gap-2">{actions}</div>}
        </AlertDescription>
      )}
    </Alert>
  )
}
