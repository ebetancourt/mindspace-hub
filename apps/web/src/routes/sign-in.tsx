import { SignInPage } from '@mindspace-hub/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Redirect } from 'wouter'
import { api } from '../api.ts'
import { useMe } from '../session.tsx'

const byStatus: Record<number, string> = {
  400: 'Enter a full email address, like name@example.com, and a password of 8 to 256 characters.',
  401: "That email and password don't match.",
  409: 'An account with this email already exists. Sign in instead.',
  429: 'Too many attempts. Try again in a minute.',
  503: 'Too many people are signing in right now. Try again in a moment.',
}
const unreachable = 'Mindspace Hub could not be reached. Try again.'
byStatus[502] = byStatus[504] = unreachable // a proxy in front of a stopped API
/** The API answered, but with a status we have no message for. */
const failed = (status: number) => `Mindspace Hub couldn't finish that (error ${status}). Try again.`
/** Set by the Google callback's redirect. */
const byQuery: Record<string, string> = {
  google: "Google sign-in didn't finish. Try again.",
  email_taken: 'An account with this email already exists. Sign in with your password.',
}

export function SignInRoute({ mode }: { mode: 'sign-in' | 'sign-up' }) {
  const me = useMe()
  const methods = api.query.useQuery('get', '/v1/auth/methods')
  const queryClient = useQueryClient()
  const [state, setState] = useState<{ pending?: boolean; error?: string }>({
    error: byQuery[new URLSearchParams(location.search).get('error') ?? ''],
  })

  if (me.data) return <Redirect to="/" replace />

  async function submit(body: { email: string; password: string }) {
    setState({ pending: true })
    try {
      const { response } = await api.fetch.POST(mode === 'sign-in' ? '/v1/auth/sign-in' : '/v1/auth/sign-up', { body })
      if (!response.ok) return setState({ error: byStatus[response.status] ?? failed(response.status) })
      await queryClient.invalidateQueries({ queryKey: ['get', '/v1/me'] }) // signed in: the redirect above takes over
    } catch {
      setState({ error: unreachable }) // network error
    }
  }

  return (
    <SignInPage
      mode={mode}
      onSubmit={submit}
      pending={state.pending}
      error={state.error}
      googleHref={methods.data?.google ? '/v1/auth/google' : undefined}
      switchHref={mode === 'sign-in' ? '/sign-up' : '/sign-in'}
    />
  )
}
