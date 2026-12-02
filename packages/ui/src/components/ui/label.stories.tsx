import type { Meta, StoryObj } from '@storybook/react-vite'
import { Input } from './input.tsx'
import { Label } from './label.tsx'

const meta = { title: 'Primitives/Label', component: Label } satisfies Meta<typeof Label>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <div className="grid max-w-sm gap-2">
      <Label htmlFor="label-email">Email</Label>
      <Input id="label-email" type="email" />
    </div>
  ),
}
