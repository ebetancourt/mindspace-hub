import { AccountPage, type AccountPageProps } from '@mindspace-hub/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../api.ts'
import { useMe, useShellUser } from '../session.tsx'

export function AccountRoute() {
  const me = useMe().data! // inside RequireSession
  const user = useShellUser()
  const queryClient = useQueryClient()
  const [state, setState] = useState<{ pending?: boolean; notice?: AccountPageProps['notice'] }>({})

  async function save(body: { name: string; workspaceName: string }) {
    setState({ pending: true })
    const res = await api.fetch.PATCH('/v1/me', { body }).catch(() => undefined)
    if (!res?.data) return setState({ notice: { tone: 'error', text: "Your changes weren't saved. Try again." } })
    queryClient.setQueryData(api.query.queryOptions('get', '/v1/me', {}).queryKey, res.data) // the shell shows the new workspace name at once
    setState({ notice: { tone: 'ok', text: 'Changes saved.' } })
  }

  async function remove() {
    setState({ pending: true })
    const res = await api.fetch.DELETE('/v1/me', { body: { confirm: true } }).catch(() => undefined)
    if (!res?.response.ok) return setState({ notice: { tone: 'error', text: "Your account wasn't deleted. Try again." } })
    location.assign('/sign-up') // a full load drops every cached query
  }

  return (
    <AccountPage
      account={{ name: me.user.name, email: me.user.email, workspaceName: me.workspace.name }}
      onSave={save}
      onDelete={remove}
      {...state}
      user={user}
    />
  )
}
