import type { Meta, StoryObj } from '@storybook/react-vite'
import { Separator } from './separator.tsx'

const meta = { title: 'Primitives/Separator', component: Separator } satisfies Meta<typeof Separator>
export default meta
type Story = StoryObj<typeof meta>

export const Horizontal: Story = { render: () => <div className="max-w-sm"><p>Above</p><Separator className="my-2" /><p>Below</p></div> }
