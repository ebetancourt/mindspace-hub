import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'
import { PageHeader } from '../../blocks/PageHeader/PageHeader.tsx'
import { AppShell } from './AppShell.tsx'

const meta = {
  title: 'Templates/App shell',
  component: AppShell,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof AppShell>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { current: 'activity', children: <PageHeader title="Sync activity" /> } }

export const SignedIn: Story = { args: { ...Default.args, user: { email: 'ada@example.com', workspace: 'My workspace', onSignOut: fn() } } }
