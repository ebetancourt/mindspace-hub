import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { ApiTokensPage, type TokenView } from './ApiTokensPage.tsx'

const ci: TokenView = {
  id: '1',
  name: 'CI bot',
  scopes: ['gmail:read', 'calendar:read'],
  status: 'active',
  created: '2 Dec 2026',
  lastUsed: '2 Dec 2026, 14:03',
  expires: '2 Mar 2027',
}

const meta = {
  title: 'Templates/API tokens page',
  component: ApiTokensPage,
  parameters: { layout: 'fullscreen' },
  args: {
    tokens: [],
    scopeGroups: [
      {
        connectorName: 'Google',
        scopes: [
          { id: 'gmail:read', description: 'Read Gmail messages and labels' },
          { id: 'calendar:read', description: 'Read Calendar events' },
        ],
      },
      { connectorName: 'Todoist', scopes: [{ id: 'todoist:read', description: 'Read tasks and projects' }] },
    ],
    onCreate: fn(),
    onRevoke: fn(),
    onDismissSecret: fn(),
    user: { email: 'ada@example.com', workspace: 'My workspace', onSignOut: fn() },
  },
} satisfies Meta<typeof ApiTokensPage>
export default meta
type Story = StoryObj<typeof meta>

export const Empty: Story = {}

export const WithTokens: Story = {
  args: {
    tokens: [
      ci,
      { ...ci, id: '2', name: 'Laptop agent', scopes: ['todoist:read'], lastUsed: 'Never', expires: 'Never' },
      { ...ci, id: '3', name: 'Old script', status: 'revoked' },
      { ...ci, id: '4', name: 'Trial', status: 'expired', expires: '1 Nov 2026' },
    ],
  },
}

/** The scope picker: Create stays disabled until a scope is ticked. */
export const CreateDialog: Story = {
  args: { defaultCreateOpen: true },
  play: async ({ args }) => {
    const dialog = within(document.body).getByRole('dialog')
    const create = within(dialog).getByRole('button', { name: 'Create token' })
    await expect(create).toBeDisabled()
    await userEvent.type(within(dialog).getByLabelText('Name'), 'CI bot')
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /gmail:read/ }))
    await userEvent.click(create)
    await expect(args.onCreate).toHaveBeenCalledWith({ name: 'CI bot', scopes: ['gmail:read'], expiresInDays: 90 })
  },
}

export const CreateFailed: Story = {
  args: { defaultCreateOpen: true, error: 'Mindspace Hub could not be reached. Try again.' },
}

export const SecretShownOnce: Story = {
  args: { defaultCreateOpen: true, tokens: [ci], created: { name: 'CI bot', secret: `msh_${'0'.repeat(32)}_${'x'.repeat(43)}` } },
}

/** Revoking asks first. */
export const RevokeConfirm: Story = {
  args: WithTokens.args,
  play: async ({ args, canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Revoke token CI bot' }))
    const confirm = within(document.body).getByRole('alertdialog')
    await expect(confirm).toHaveTextContent('Revoke CI bot?')
    await expect(args.onRevoke).not.toHaveBeenCalled()
  },
}
