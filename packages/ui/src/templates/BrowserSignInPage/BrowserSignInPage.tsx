import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from 'react'
import { Banner } from '../../blocks/Banner/Banner.tsx'
import { PageHeader } from '../../blocks/PageHeader/PageHeader.tsx'
import { Button } from '../../components/ui/button.tsx'
import { Checkbox } from '../../components/ui/checkbox.tsx'
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '../../components/ui/field.tsx'
import { Input } from '../../components/ui/input.tsx'
import { AppShell, type ShellUser } from '../AppShell/AppShell.tsx'
import type { ConnectField } from '../ConnectionsPage/ConnectionsPage.tsx'

/** opening: the server is starting the page. waiting: the person's turn. filling: "Sign in for me" is typing.
 * fallback: it needs the person (MFA, a captcha). saving: signed in. failed: see `error`. */
export type BrowserSignInStatus = 'opening' | 'waiting' | 'filling' | 'fallback' | 'saving' | 'failed'

/** What the person does on the page, in the page's own CSS pixels. Sent to the server as is. */
export type SignInInput =
  | { type: 'pointer'; action: 'move' | 'down' | 'up'; x: number; y: number; button: 'left' | 'middle' | 'right' }
  | { type: 'wheel'; dx: number; dy: number }
  | { type: 'key'; action: 'down' | 'up'; key: string }
  | { type: 'text'; text: string }

export type BrowserSignInPageProps = {
  /** e.g. "Booksy". */
  serviceName: string
  status: BrowserSignInStatus
  /** With status failed. */
  error?: string
  /** The latest view of the page. */
  frame?: CanvasImageSource
  /** The page's size in CSS pixels; the view scales to fit. */
  viewport: { width: number; height: number }
  onInput: (input: SignInInput) => void
  onCancel: () => void
  /** "Sign in for me": the service's sign-in form, typed here and filled in on the page by Mindspace Hub. */
  formFields?: ConnectField[]
  onSignInForMe?: (fields: Record<string, string>, remember: boolean) => void
  user?: ShellUser
}

const BUTTONS = ['left', 'middle', 'right'] as const

export function BrowserSignInPage({ serviceName, status, error, frame, viewport, onInput, onCancel, formFields, onSignInForMe, user }: BrowserSignInPageProps) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const held = useRef(new Set<string>())
  const [remember, setRemember] = useState(false)

  useEffect(() => {
    if (frame) canvas.current?.getContext('2d')?.drawImage(frame, 0, 0, viewport.width, viewport.height)
  }, [frame, viewport.width, viewport.height])

  const at = (e: PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    return { x: ((e.clientX - r.left) * viewport.width) / r.width, y: ((e.clientY - r.top) * viewport.height) / r.height }
  }
  const pointer = (action: 'move' | 'down' | 'up') => (e: PointerEvent<HTMLCanvasElement>) => {
    onInput({ type: 'pointer', action, ...at(e), button: BUTTONS[e.button] ?? 'left' })
    // Without preventScroll, focusing a view that is partly off screen scrolls it under the pointer.
    if (action === 'down') e.currentTarget.focus({ preventScroll: true })
  }
  const key = (action: 'down' | 'up') => (e: KeyboardEvent<HTMLCanvasElement>) => {
    // Escape hands the keyboard back to this page, so the view is never a keyboard trap.
    if (e.key === 'Escape') return void (action === 'down' && cancel.current?.focus())
    // Paste arrives as a paste event, with the text.
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v') return
    e.preventDefault()
    // A character goes as text, so one typed with AltGr or Option (@, €, é) arrives as typed; a Ctrl or Cmd shortcut stays a key, as does Space (it presses buttons).
    const shortcut = (e.ctrlKey || e.metaKey) && !e.getModifierState('AltGraph')
    // A shortcut's letter is still released when Ctrl or Cmd went up first.
    if ([...e.key].length === 1 && e.key !== ' ' && !shortcut && !(action === 'up' && held.current.has(e.key)))
      return void (action === 'down' && onInput({ type: 'text', text: e.key }))
    if (action === 'down') held.current.add(e.key)
    else held.current.delete(e.key)
    onInput({ type: 'key', action, key: e.key })
  }
  // Leaving the view (Cmd+Tab to an authenticator app) swallows the key-ups: release what is still down.
  const release = () => {
    for (const k of held.current) onInput({ type: 'key', action: 'up', key: k })
    held.current.clear()
  }

  const busy = status === 'opening' || status === 'saving' || status === 'failed'
  const message: Record<BrowserSignInStatus, string> = {
    opening: `Opening ${serviceName}…`,
    waiting: 'Waiting for you to sign in',
    filling: `Signing in to ${serviceName} for you…`,
    fallback: `${serviceName} needs more from you. Finish signing in on the page below.`,
    saving: 'Signed in. Saving the connection…',
    failed: error ?? 'The sign-in stopped.',
  }

  return (
    <AppShell current="connections" user={user}>
      <PageHeader
        title={`Sign in to ${serviceName}`}
        description={`Sign in on ${serviceName}'s own page below, the way you usually do. Mindspace Hub keeps you signed in and stores it encrypted. It doesn't keep your password unless you ask it to.`}
        actions={
          <Button ref={cancel} variant="outline" onClick={onCancel}>
            {status === 'failed' ? 'Back to connections' : 'Cancel'}
          </Button>
        }
      />
      <div className="flex flex-col gap-4">
        {status === 'failed' ? (
          <Banner tone="error" title={message.failed} />
        ) : (
          <p role="status" className="text-sm font-medium">
            {message[status]}
          </p>
        )}

        {formFields && onSignInForMe && status !== 'failed' && (
          <form
            className="max-w-md"
            onSubmit={(e) => {
              e.preventDefault()
              const values = Object.fromEntries([...new FormData(e.currentTarget)].map(([k, v]) => [k, String(v)]))
              onSignInForMe(values, remember)
            }}
          >
            <FieldSet>
              <FieldLegend>Sign in for me</FieldLegend>
              <FieldDescription>Enter your details here and Mindspace Hub fills in {serviceName}'s form. If it asks for a code, finish on the page.</FieldDescription>
              <FieldGroup>
                {formFields.map((f) => (
                  <Field key={f.name}>
                    <FieldLabel htmlFor={`sign-in-${f.name}`}>{f.label}</FieldLabel>
                    <Input id={`sign-in-${f.name}`} name={f.name} type={f.type ?? 'password'} autoComplete="off" aria-required />
                  </Field>
                ))}
                <Field orientation="horizontal">
                  <Checkbox id="sign-in-remember" checked={remember} onCheckedChange={(on) => setRemember(on === true)} />
                  <FieldLabel htmlFor="sign-in-remember" className="font-normal">
                    Keep these, encrypted, so Mindspace Hub can sign in again for you
                  </FieldLabel>
                </Field>
                <Button type="submit" className="w-fit" disabled={busy || status === 'filling' || status === 'fallback'}>
                  Sign in for me
                </Button>
              </FieldGroup>
            </FieldSet>
          </form>
        )}

        <canvas
          ref={canvas}
          width={viewport.width}
          height={viewport.height}
          tabIndex={0}
          aria-label={`${serviceName} sign-in page`}
          aria-describedby="sign-in-view-help"
          className="h-auto w-full max-w-5xl touch-none rounded-lg border bg-muted outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          style={{ aspectRatio: `${viewport.width} / ${viewport.height}` }}
          onPointerDown={pointer('down')}
          onPointerUp={pointer('up')}
          onPointerMove={pointer('move')}
          onWheel={(e) => onInput({ type: 'wheel', dx: e.deltaX, dy: e.deltaY })}
          onKeyDown={key('down')}
          onKeyUp={key('up')}
          onBlur={release}
          onPaste={(e) => {
            e.preventDefault()
            const text = e.clipboardData.getData('text')
            if (text) onInput({ type: 'text', text })
          }}
          onContextMenu={(e) => e.preventDefault()}
        />
        <p id="sign-in-view-help" className="text-sm text-muted-foreground">
          This is {serviceName}'s page, open on Mindspace Hub's server. Click it to use it; what you type goes to {serviceName}. Press Escape to leave it.
        </p>
      </div>
    </AppShell>
  )
}
