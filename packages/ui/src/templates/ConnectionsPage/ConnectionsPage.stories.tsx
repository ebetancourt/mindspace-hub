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

export const Paused: Story = {
  args: { connections: [{ ...google, status: 'disabled', detail: 'Paused by you.' }] },
}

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
