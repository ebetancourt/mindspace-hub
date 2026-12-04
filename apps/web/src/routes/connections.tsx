// A route only fetches and wires handlers; the page itself is a ui template.
import { type ConnectField, ConnectionsPage, type ConnectProblem, type ConnectionView, toast } from '@mindspace-hub/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api } from '../api.ts'
import { useShellUser } from '../session.tsx'
import { BrowserSignInRoute } from './browser-sign-in.tsx'

const LOAD_FAILED = 'Connections could not be loaded. Reload the page to try again.'
/** Set by the OAuth callback's redirect: /?connect_error=<reason>. */
const connectErrors: Record<string, string> = {
  denied: 'The connection was cancelled.',
  state: 'That connect link expired or was already used. Try again.',
  no_refresh_token: 'The provider did not allow offline access. Try again and approve every permission.',
}
const CONNECT_FAILED = 'The account could not be connected. Try again.'

export function ConnectionsRoute() {
  const catalogue = api.query.useQuery('get', '/v1/connectors')
  const list = api.query.useQuery('get', '/v1/connections')
  const queryClient = useQueryClient()
  const [actionError, setActionError] = useState<string>()
  /** A browser sign-in in progress: the page shows its live view instead of the list. */
  const [signIn, setSignIn] = useState<{ state: string; connectorId: string }>()
  const user = useShellUser()

  // Back from the provider: say how it went, once, and drop the query.
  const catalogueData = catalogue.data
  useEffect(() => {
    const q = new URLSearchParams(location.search)
    const connected = q.get('connected')
    const error = q.get('connect_error')
    if (!catalogueData || (!connected && !error)) return
    if (connected) toast.success(`${catalogueData.connectors.find((c) => c.id === connected)?.name ?? connected} connected.`)
    else toast.error(connectErrors[error!] ?? CONNECT_FAILED)
    history.replaceState(null, '', '/')
  }, [catalogueData])

  /** OAuth (no fields): go to the provider, which sends the person back to /v1/oauth/callback;
   * connect and reconnect are one flow. API key: the dialog's fields, checked by the server.
   * Browser session: the live sign-in view, after the dialog's address if the connector has one. */
  async function connect(connectorId: string, fields?: Record<string, string>): Promise<ConnectProblem | undefined> {
    setActionError(undefined)
    const name = names.get(connectorId) ?? connectorId
    // Only a connector with an instance has the address field; the rest of the form is `fields`.
    const hasInstance = !!catalogue.data?.connectors.find((c) => c.id === connectorId)?.instance
    const { instance, ...rest } = hasInstance ? (fields ?? {}) : { ...fields, instance: undefined }
    const body = fields ? { connectorId, fields: hasInstance ? rest : fields, ...(hasInstance && { instance }) } : { connectorId }
    const res = await api.fetch.POST('/v1/connections', { body }).catch(() => undefined)
    if (res?.data && 'authorizeUrl' in res.data) return void location.assign(res.data.authorizeUrl)
    if (res?.data && 'signIn' in res.data) return void setSignIn({ state: res.data.signIn.state, connectorId })
    if (res?.data) {
      toast.success(`${name} connected.`)
      await queryClient.invalidateQueries({ queryKey: ['get', '/v1/connections'] })
      return
    }
    const error = res?.error?.error
    const NOT_CONFIGURED = "This server isn't set up to connect that service yet."
    if (!fields) return void setActionError(error === 'not_configured' ? NOT_CONFIGURED : CONNECT_FAILED)
    if (error === 'not_configured') return { message: NOT_CONFIGURED } // a session connector's address dialog
    if (error === 'invalid_fields' && res?.error && 'fields' in res.error) return { fields: res.error.fields }
    return { message: error === 'identify_failed' ? `${name} didn't accept these details. Check them and try again.` : CONNECT_FAILED }
  }

  const names = new Map(catalogue.data?.connectors.map((c) => [c.id, c.name]))
  const connections: ConnectionView[] = (list.data?.connections ?? []).map((c) => ({
    id: c.id,
    connectorId: c.connectorId,
    connectorName: names.get(c.connectorId) ?? c.connectorId,
    account: c.displayName,
    label: c.label ?? undefined,
    status: c.status,
    detail: c.lastError ?? (c.lastSyncAt ? `Last synced ${new Date(c.lastSyncAt).toLocaleString()}.` : 'Not synced yet.'),
    syncable: catalogue.data?.connectors.find((k) => k.id === c.connectorId)?.surfaces.includes('streams'),
  }))

  /** Runs a write, then refetches the list; a failure shows a banner. */
  async function write(failed: string, run: () => Promise<{ response: Response }>) {
    setActionError(undefined)
    const res = await run().catch(() => undefined)
    if (!res?.response.ok) setActionError(failed)
    await queryClient.invalidateQueries({ queryKey: ['get', '/v1/connections'] })
  }

  if (signIn) {
    const c = catalogue.data?.connectors.find((k) => k.id === signIn.connectorId)
    const form = c?.auth.kind === 'session' && c.auth.fields
    return (
      <BrowserSignInRoute
        state={signIn.state}
        serviceName={c?.name ?? signIn.connectorId}
        formFields={form ? formFields(form).map((f) => ({ ...f, type: /email|user|login|name/i.test(f.name) ? ('text' as const) : ('password' as const) })) : undefined}
        onDone={() => setSignIn(undefined)}
      />
    )
  }

  return (
    <ConnectionsPage
      connectors={(catalogue.data?.connectors ?? []).map((c) => ({
        id: c.id,
        name: c.name,
        // The service's address comes first; connect() sends it as the body's `instance`. A browser session
        // asks only for that here: the person signs in on the service's own page next.
        fields:
          c.auth.kind === 'api_key' || (c.auth.kind === 'session' && c.instance)
            ? [
                ...(c.instance ? [{ name: 'instance', label: c.instance.label, type: 'url' as const, defaultValue: c.instance.default, placeholder: c.instance.example, description: `For example ${c.instance.example}` }] : []),
                ...(c.auth.kind === 'api_key' ? formFields(c.auth.fields) : []),
              ]
            : undefined,
      }))}
      connections={connections}
      loading={list.isPending || catalogue.isPending}
      error={list.isError || catalogue.isError ? LOAD_FAILED : actionError}
      onConnect={connect}
      onReconnect={(id) => {
        const c = list.data?.connections.find((c) => c.id === id)
        if (c) void connect(c.connectorId)
      }}
      onRename={(id, label) =>
        write('The label was not saved. Try again.', () => api.fetch.PATCH('/v1/connections/{id}', { params: { path: { id } }, body: { label } }))
      }
      onDisconnect={(id) =>
        write('The account was not disconnected. Try again.', () =>
          api.fetch.DELETE('/v1/connections/{id}', { params: { path: { id }, header: { confirm: 'true' } } }),
        )
      }
      onSync={async (id) => {
        setActionError(undefined)
        const res = await api.fetch.POST('/v1/connections/{id}/sync', { params: { path: { id } } }).catch(() => undefined)
        if (res?.response.status === 202) toast.success('Sync started. Follow it on the Sync activity page.')
        else setActionError('The sync did not start. Try again.')
      }}
      user={user}
    />
  )
}

/** The connect form's fields from the catalogue's JSON Schema (an object of strings). */
function formFields(schema: Record<string, unknown>): ConnectField[] {
  const props = (schema.properties ?? {}) as Record<string, { title?: string; description?: string }>
  return Object.entries(props).map(([name, p]) => ({ name, label: p.title ?? name, description: p.description }))
}
