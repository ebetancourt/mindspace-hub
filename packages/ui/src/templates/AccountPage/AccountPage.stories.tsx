import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, screen, userEvent, waitFor, within } from 'storybook/test'
import { AccountPage } from './AccountPage.tsx'

const meta = {
  title: 'Templates/Account page',
  component: AccountPage,
  parameters: { layout: 'fullscreen' },
  args: {
    account: { name: 'Ada Lovelace', email: 'ada@example.com', workspaceName: 'My workspace' },
    onSave: fn(),
    onDelete: fn(),
    user: { email: 'ada@example.com', workspace: 'My workspace', onSignOut: fn() },
  },
} satisfies Meta<typeof AccountPage>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  play: async ({ args, canvasElement }) => {
    const page = within(canvasElement)
    const workspace = page.getByLabelText('Workspace name')
    await userEvent.clear(workspace)
    await userEvent.type(workspace, 'Analytical engine')
    await userEvent.click(page.getByRole('button', { name: 'Save changes' }))
    await expect(args.onSave).toHaveBeenCalledWith({ name: 'Ada Lovelace', workspaceName: 'Analytical engine' })
  },
}

export const NoName: Story = { args: { account: { name: null, email: 'ada@example.com', workspaceName: 'My workspace' } } }

export const Saved: Story = { args: { notice: { tone: 'ok', text: 'Changes saved.' } } }

export const SaveFailed: Story = { args: { notice: { tone: 'error', text: "Your changes weren't saved. Try again." } } }

export const Pending: Story = { args: { pending: true } }

/** Stops with the dialog open, so axe checks it in both themes. */
export const DeleteDialog: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Delete account' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete your account?' })
    await waitFor(() => expect(dialog).toBeVisible())
  },
}

export const ConfirmDelete: Story = {
  play: async ({ args, canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Delete account' }))
    const dialog = within(await screen.findByRole('alertdialog', { name: 'Delete your account?' }))
    await expect(args.onDelete).not.toHaveBeenCalled()
    await userEvent.click(dialog.getByRole('button', { name: 'Delete account' }))
    await expect(args.onDelete).toHaveBeenCalledOnce()
  },
}
