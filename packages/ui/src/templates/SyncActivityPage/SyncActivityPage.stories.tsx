import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { type SyncConnectionView, SyncActivityPage } from './SyncActivityPage.tsx'

const google: SyncConnectionView = {
  id: '1',
  connectorName: 'Google',
  account: 'ada@example.com',
  label: 'Personal',
  status: 'active',
  detail: 'Last synced 3 Dec, 14:03.',
  runs: [
    { id: 'r1', stream: 'Gmail', status: 'ok', records: 12, started: '3 Dec, 14:03', detail: 'Took 4 seconds.' },
    { id: 'r2', stream: 'Calendar', status: 'ok', records: 3, started: '3 Dec, 14:03', detail: 'Took 1 second.' },
    { id: 'r3', stream: 'Drive', status: 'ok', records: 1284, started: '3 Dec, 13:48', detail: 'Took 9 seconds.' },
  ],
}

const meta = {
  title: 'Templates/Sync activity page',
  component: SyncActivityPage,
  parameters: { layout: 'fullscreen' },
  args: {
    connections: [],
    onSync: fn(),
    user: { email: 'ada@example.com', workspace: 'My workspace', onSignOut: fn() },
  },
} satisfies Meta<typeof SyncActivityPage>
export default meta
type Story = StoryObj<typeof meta>

export const Empty: Story = {}

export const Loading: Story = { args: { loading: true } }

/** Sync now asks for one connection's streams. */
export const Healthy: Story = {
  args: { connections: [google, { id: '2', connectorName: 'Todoist', account: 'ada@example.com', status: 'active', detail: 'Last synced 3 Dec, 14:05.', runs: [{ id: 'r4', stream: 'Tasks', status: 'running', records: 0, started: '3 Dec, 14:20' }] }] },
  play: async ({ args, canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Sync now Google · Personal (ada@example.com)' }))
    await expect(args.onSync).toHaveBeenCalledWith('1')
  },
}

export const Failing: Story = {
  args: {
    connections: [
      {
        ...google,
        status: 'error',
        lastError: 'google: GET /calendar/v3/calendars/primary/events returned 503',
        runs: [{ id: 'r5', stream: 'Calendar', status: 'failed', records: 0, started: '3 Dec, 14:18', detail: 'google: GET /calendar/v3/calendars/primary/events returned 503' }, ...google.runs],
      },
    ],
  },
}

/** No Sync now: the person reconnects on the Connections page. */
export const NeedsReconnect: Story = {
  args: { connections: [{ ...google, status: 'needs_reconnect', lastError: 'refresh token rejected (invalid_grant): connect the account again' }] },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByRole('button', { name: /^Sync now/ })).toBeNull()
    await expect(within(canvasElement).getByRole('link', { name: 'Go to Connections' })).toHaveAttribute('href', '/')
  },
}

export const NotSyncedYet: Story = {
  args: { connections: [{ ...google, detail: 'Not synced yet.', runs: [] }, { id: '3', connectorName: 'Karakeep', account: 'ada@karakeep.example', status: 'active', detail: 'Not synced yet.', runs: [], syncable: false }] },
}

export const LoadFailed: Story = { args: { error: 'Sync activity could not be loaded. Reload the page to try again.' } }
