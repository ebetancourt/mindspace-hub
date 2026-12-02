import type { Meta, StoryObj } from '@storybook/react-vite'
import { Input } from './input.tsx'

const meta = { title: 'Primitives/Input', component: Input } satisfies Meta<typeof Input>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = { args: { type: 'email', placeholder: 'ada@example.com', 'aria-label': 'Email' } }
export const Disabled: Story = { args: { ...Default.args, disabled: true } }
export const Invalid: Story = { args: { ...Default.args, 'aria-invalid': true, defaultValue: 'ada@' } }
