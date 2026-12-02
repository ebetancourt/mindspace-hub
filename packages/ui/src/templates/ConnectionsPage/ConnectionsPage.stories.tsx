import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, screen, userEvent, waitFor } from 'storybook/test'
import { ConnectionsPage, type ConnectionView } from './ConnectionsPage.tsx'

const google: ConnectionView = {
  id: '1',
  connectorName: 'Google',
  account: 'ada@example.com',
  label: 'Personal',
  status: 'active',
  detail: 'Last synced 4 minutes ago.',
}

const meta = {
  title: 'Templates/Connections page',
  component: ConnectionsPage,
  parameters: { layout: 'fullscreen' },
  args: {
    connectors: [
      { id: 'google', name: 'Google' },
      { id: 'todoist', name: 'Todoist' },
    ],
    connections: [],
    onConnect: fn(),
    onReconnect: fn(),
    onDisconnect: fn(),
    onRename: fn(),
    onSync: fn(),
    user: { email: 'ada@example.com', workspace: 'My workspace', onSignOut: fn() },
  },
} satisfies Meta<typeof ConnectionsPage>
export default meta
type Story = StoryObj<typeof meta>

export const Healthy: Story = {
  args: {
    connections: [google, { id: '2', connectorName: 'Todoist', account: 'ada@example.com', status: 'active', detail: 'Last synced 2 minutes ago.' }],
  },
}

export const MultipleAccounts: Story = {
  args: {
    connections: [
      google,
      { ...google, id: '3', account: 'ada@work.example', label: 'Work', detail: 'Last synced 6 minutes ago.' },
    ],
  },
}

export const NeedsReconnecting: Story = {
  args: {
    connections: [
      google,
      { id: '2', connectorName: 'Todoist', account: 'ada@example.com', status: 'needs_reconnect', detail: 'Last synced 12 Nov at 09:40.' },
    ],
  },
}

export const SyncFailed: Story = {
  args: { connections: [{ ...google, status: 'error', detail: 'Google returned "rate limit exceeded". Retrying at 14:30.' }] },
}

export const Paused: Story = {
  args: { connections: [google, { ...google, id: '4', account: 'ada@work.example', label: 'Work', status: 'disabled', detail: 'Paused on 12 Nov. Nothing syncs until you resume it.' }] },
}

export const Empty: Story = {}

export const Loading: Story = { args: { loading: true } }

export const LoadFailed: Story = { args: { error: 'Connections could not be loaded. Reload the page to try again.' } }

/** Rename: the dialog prefills the label; saving a new one calls onRename. */
export const Rename: Story = {
  args: Healthy.args,
  play: async ({ args }) => {
    await userEvent.click(screen.getByRole('button', { name: 'Rename Google · Personal (ada@example.com)' }))
    const input = await screen.findByLabelText('Label')
    await expect(input).toHaveValue('Personal')
    await userEvent.clear(input)
    await userEvent.type(input, 'Home')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await expect(args.onRename).toHaveBeenCalledWith('1', 'Home')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  },
}

/** Disconnect asks first: Cancel does nothing, confirming calls onDisconnect. */
export const Disconnect: Story = {
  args: Healthy.args,
  play: async ({ args }) => {
    const open = () => userEvent.click(screen.getByRole('button', { name: 'Disconnect Google · Personal (ada@example.com)' }))
    await open()
    await screen.findByRole('alertdialog', { name: 'Disconnect Google · Personal (ada@example.com)?' })
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await expect(args.onDisconnect).not.toHaveBeenCalled()
    await open()
    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
    await expect(args.onDisconnect).toHaveBeenCalledWith('1')
  },
}

const karakeep = { id: 'karakeep', name: 'Karakeep', fields: [{ name: 'apiKey', label: 'API key', description: 'In Karakeep: Settings → API Keys' }] }

/** API-key connect: the dialog renders the fields, shows the server's field error, then closes on success. */
export const ConnectApiKey: Story = {
  args: {
    connectors: [{ id: 'google', name: 'Google' }, karakeep],
    onConnect: fn(async (_id: string, fields?: Record<string, string>) => (fields?.apiKey ? undefined : { fields: { apiKey: 'Enter your API key' } })),
  },
  play: async ({ args }) => {
    await userEvent.click(screen.getByRole('button', { name: 'Connect Karakeep' }))
    const input = await screen.findByLabelText('API key')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await expect(await screen.findByText('Enter your API key')).toBeInTheDocument()
    await expect(input).toHaveAttribute('aria-invalid', 'true')
    await userEvent.type(input, 'kk-ada')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await expect(args.onConnect).toHaveBeenLastCalledWith('karakeep', { apiKey: 'kk-ada' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  },
}

/** The service rejected the key: a message for the whole form. */
export const ConnectApiKeyRejected: Story = {
  args: {
    connectors: [karakeep],
    onConnect: fn(async () => ({ message: "Karakeep didn't accept these details. Check them and try again." })),
  },
  play: async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Connect Karakeep' }))
    await userEvent.type(await screen.findByLabelText('API key'), 'wrong')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await expect(await screen.findByRole('alert')).toHaveTextContent("Karakeep didn't accept these details.")
  },
}

/** A connector with an instance: the address comes first, prefilled; the server refuses a private one. */
export const ConnectInstance: Story = {
  args: {
    connectors: [
      {
        ...karakeep,
        fields: [
          { name: 'instance', label: 'Karakeep address', type: 'url', defaultValue: 'https://cloud.karakeep.com', placeholder: 'https://karakeep.example.com', description: 'For example https://karakeep.example.com' },
          ...karakeep.fields,
        ],
      },
    ],
    onConnect: fn(async () => ({ fields: { instance: "Mindspace Hub can't reach that address. Use the service's public https address." } })),
  },
  play: async ({ args }) => {
    await userEvent.click(screen.getByRole('button', { name: 'Connect Karakeep' }))
    const address = await screen.findByLabelText('Karakeep address')
    await expect(address).toHaveValue('https://cloud.karakeep.com')
    await expect(address).toHaveAttribute('type', 'url')
    await userEvent.clear(address)
    await userEvent.type(address, 'https://10.0.0.1')
    await userEvent.type(screen.getByLabelText('API key'), 'kk-ada')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await expect(args.onConnect).toHaveBeenCalledWith('karakeep', { instance: 'https://10.0.0.1', apiKey: 'kk-ada' })
    await expect(await screen.findByText("Mindspace Hub can't reach that address. Use the service's public https address.")).toBeInTheDocument()
  },
}
