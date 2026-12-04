import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, screen, userEvent, waitFor } from 'storybook/test'
import { BrowserSignInPage } from './BrowserSignInPage.tsx'

const viewport = { width: 1280, height: 800 }

/** A stand-in for a streamed frame: a plain sign-in page. */
function samplePage() {
  const c = document.createElement('canvas')
  Object.assign(c, viewport)
  const g = c.getContext('2d')!
  g.fillStyle = '#fff'
  g.fillRect(0, 0, c.width, c.height)
  g.fillStyle = '#111'
  g.font = '32px sans-serif'
  g.fillText('Sign in to Booksy', 100, 70)
  g.strokeStyle = '#888'
  for (const top of [100, 160]) g.strokeRect(100, top, 300, 40)
  g.fillRect(100, 220, 300, 40)
  return c
}

const meta = {
  title: 'Templates/Browser sign-in page',
  component: BrowserSignInPage,
  parameters: { layout: 'fullscreen' },
  args: {
    serviceName: 'Booksy',
    status: 'waiting',
    viewport,
    onInput: fn(),
    onCancel: fn(),
    user: { email: 'ada@example.com', workspace: 'My workspace', onSignOut: fn() },
  },
  loaders: [async () => ({ frame: samplePage() })],
  render: (args, { loaded }) => <BrowserSignInPage {...args} frame={args.status === 'opening' ? undefined : loaded.frame} />,
} satisfies Meta<typeof BrowserSignInPage>
export default meta
type Story = StoryObj<typeof meta>

export const Opening: Story = { args: { status: 'opening' } }

/** The person's turn: clicks, keys and paste on the view become input for the page. Characters go as text
 * (so AltGr and Option characters survive), named keys and shortcuts as keys. Escape leaves it. */
export const Waiting: Story = {
  play: async ({ args }) => {
    const view = screen.getByLabelText('Booksy sign-in page')
    await userEvent.click(view)
    await waitFor(() => expect(args.onInput).toHaveBeenCalledWith(expect.objectContaining({ type: 'pointer', action: 'down', button: 'left' })))
    await userEvent.keyboard('a')
    await expect(args.onInput).toHaveBeenLastCalledWith({ type: 'text', text: 'a' })
    await userEvent.keyboard('{Alt>}@{/Alt}') // Option+L on a German Mac
    await expect(args.onInput).toHaveBeenCalledWith({ type: 'text', text: '@' })
    await userEvent.keyboard('{Control>}a{/Control}')
    await expect(args.onInput).toHaveBeenCalledWith({ type: 'key', action: 'down', key: 'a' })
    await userEvent.keyboard('{Enter}')
    await expect(args.onInput).toHaveBeenCalledWith({ type: 'key', action: 'down', key: 'Enter' })
    // A modifier still down when the view loses focus is released.
    await userEvent.keyboard('{Meta>}{Escape}')
    await expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
    await expect(args.onInput).toHaveBeenLastCalledWith({ type: 'key', action: 'up', key: 'Meta' })
    await userEvent.keyboard('{/Meta}')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await expect(args.onCancel).toHaveBeenCalled()
  },
}

/** "Sign in for me": the fields go to onSignInForMe with the person's choice to keep them. */
export const SignInForMe: Story = {
  args: {
    formFields: [
      { name: 'email', label: 'Email', type: 'text' },
      { name: 'password', label: 'Password' },
    ],
    onSignInForMe: fn(),
  },
  play: async ({ args }) => {
    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com')
    await userEvent.type(screen.getByLabelText('Password'), 'hunter2')
    await userEvent.click(screen.getByRole('checkbox', { name: /Keep these/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Sign in for me' }))
    await expect(args.onSignInForMe).toHaveBeenCalledWith({ email: 'ada@example.com', password: 'hunter2' }, true)
  },
}

export const Filling: Story = { args: { ...SignInForMe.args, status: 'filling' } }

/** "Sign in for me" met a code prompt: the person finishes on the page. */
export const NeedsYou: Story = { args: { ...SignInForMe.args, status: 'fallback' } }

export const Saving: Story = { args: { status: 'saving' } }

export const Failed: Story = { args: { status: 'failed', error: 'The sign-in took longer than 10 minutes. Start again.' } }
