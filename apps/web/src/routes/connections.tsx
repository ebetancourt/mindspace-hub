// A route only fetches and wires handlers; the page itself is a ui template.
import { ConnectionsPage } from '@mindspace-hub/ui'
import { api } from '../api.ts'
import { signOut, useMe } from '../session.tsx'

export function ConnectionsRoute() {
  const catalogue = api.query.useQuery('get', '/v1/connectors')
  const me = useMe()
  const todo = (what: string) => () => alert(`${what}: not built yet (docs/build-plan.md)`)
  return (
    <ConnectionsPage
      connectors={catalogue.data?.connectors ?? []}
      connections={[]} // GET /v1/connections arrives with #7
      onConnect={todo('Connect')}
      onReconnect={todo('Reconnect')}
      onDisconnect={todo('Disconnect')}
      onSync={todo('Sync')}
      user={me.data && { email: me.data.user.email, onSignOut: signOut }}
    />
  )
}
