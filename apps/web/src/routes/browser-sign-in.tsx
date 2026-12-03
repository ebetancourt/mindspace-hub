// The live sign-in for a browser-session connector: a WebSocket to the server's browser (ADR 0005). Frames
// arrive as binary JPEGs, status as JSON; input goes back as JSON. The page itself is a ui template.
import { BrowserSignInPage, type BrowserSignInStatus, type ConnectField, type SignInInput, toast } from '@mindspace-hub/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useShellUser } from '../session.tsx'

/** The server's page size (apps/server/src/services/sign-in.ts). */
const VIEWPORT = { width: 1280, height: 800 }

const errors = (name: string): Record<string, string> => ({
  expired: 'The sign-in took longer than 10 minutes. Start again.',
  identify_failed: `You signed in, but Mindspace Hub couldn't tell which ${name} account it is. Try again.`,
  browser_unavailable: "The sign-in browser isn't available right now. Try again in a few minutes.",
  too_many: 'You already have two sign-ins open. Finish or cancel one, then start again.',
})
const INTERRUPTED = 'The sign-in was interrupted. Start again.'

export function BrowserSignInRoute({ state, serviceName, formFields, onDone }: { state: string; serviceName: string; formFields?: ConnectField[]; onDone: () => void }) {
  const queryClient = useQueryClient()
  const user = useShellUser()
  const ws = useRef<WebSocket>(null)
  const [status, setStatus] = useState<BrowserSignInStatus>('opening')
  const [error, setError] = useState<string>()
  const [frame, setFrame] = useState<ImageBitmap>()

  useEffect(() => {
    let finished = false
    const fail = (message: string) => ((finished = true), setStatus('failed'), setError(message))
    const listen = (socket: WebSocket) => {
      socket.onmessage = async (e) => {
        if (e.data instanceof Blob) {
          const next = await createImageBitmap(e.data)
          return setFrame((prev) => (prev?.close(), next))
        }
        const m = JSON.parse(e.data) as { type: string; status?: BrowserSignInStatus | 'loading'; error?: string }
        if (m.type === 'status' && m.status) setStatus(m.status === 'loading' ? 'opening' : m.status)
        else if (m.type === 'connected') {
          finished = true
          toast.success(`${serviceName} connected.`)
          await queryClient.invalidateQueries({ queryKey: ['get', '/v1/connections'] })
          onDone()
        } else if (m.type === 'error') {
          if (m.error === 'cancelled') return void ((finished = true), onDone())
          fail(errors(serviceName)[m.error ?? ''] ?? INTERRUPTED)
        }
      }
      socket.onclose = () => !finished && fail(INTERRUPTED)
    }
    let socket: WebSocket | undefined
    // Opened a tick later: StrictMode's mount-unmount-mount would otherwise spend the single-use state on a socket it closes.
    const opening = setTimeout(() => {
      socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/v1/connections/sign-in/${state}`)
      ws.current = socket
      listen(socket)
    })
    // Leaving the page ends the sign-in, and the server closes its browser.
    return () => (clearTimeout(opening), socket?.close())
  }, [state])

  const send = (m: SignInInput | { type: 'form'; fields: Record<string, string>; remember: boolean }) =>
    ws.current?.readyState === WebSocket.OPEN && ws.current.send(JSON.stringify(m))

  return (
    <BrowserSignInPage
      serviceName={serviceName}
      status={status}
      error={error}
      frame={frame}
      viewport={VIEWPORT}
      onInput={send}
      // Leaving unmounts this route, which closes the socket: the server closes the browser, even mid-opening.
      onCancel={onDone}
      formFields={formFields}
      onSignInForMe={(fields, remember) => send({ type: 'form', fields, remember })}
      user={user}
    />
  )
}
