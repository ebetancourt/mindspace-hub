import type { ReactNode } from 'react'
import { Redirect } from 'wouter'
import { api } from './api.ts'

/** The signed-in user and workspace; errors (401) when signed out. */
export const useMe = () => api.query.useQuery('get', '/v1/me', {}, { retry: false })

/** The shell's view of the signed-in person: workspace name, email and sign-out. */
export function useShellUser() {
  const me = useMe().data
  return me && { email: me.user.email, workspace: me.workspace.name, onSignOut: signOut }
}

/** Signed out means redirect to sign-in. */
export function RequireSession({ children }: { children: ReactNode }) {
  const me = useMe()
  if (me.isPending) return null
  if (!me.data) return <Redirect to="/sign-in" replace />
  return children
}

export async function signOut() {
  const res = await api.fetch.POST('/v1/auth/sign-out').catch(() => undefined)
  if (!res?.response.ok) return alert('Sign-out did not finish. Try again in a minute.')
  location.assign('/sign-in') // a full load drops every cached query
}
