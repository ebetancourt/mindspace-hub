import type { Meta, StoryObj } from '@storybook/react-vite'
import { Plus } from 'lucide-react'
import { Button } from './button.tsx'

const meta = { title: 'Primitives/Button', component: Button, args: { children: 'Connect Google' } } satisfies Meta<typeof Button>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
export const WithIcon: Story = { args: { children: [<Plus key="i" aria-hidden />, 'Create token'] } }
export const Outline: Story = { args: { variant: 'outline', children: 'Sync now' } }
export const Secondary: Story = { args: { variant: 'secondary' } }
export const Ghost: Story = { args: { variant: 'ghost', children: 'Disconnect' } }
export const Destructive: Story = { args: { variant: 'destructive', children: 'Revoke token' } }
export const Small: Story = { args: { size: 'sm' } }
export const Disabled: Story = { args: { disabled: true } }
