import type { Meta, StoryObj } from '@storybook/react-vite'
import { Skeleton } from './skeleton.tsx'

const meta = { title: 'Primitives/Skeleton', component: Skeleton } satisfies Meta<typeof Skeleton>
export default meta
type Story = StoryObj<typeof meta>

/** A connection card while it loads. */
export const Default: Story = {
  render: () => (
    <div className="flex max-w-sm flex-col gap-3" role="status" aria-label="Loading connections">
      <Skeleton className="h-5 w-40" />
      <Skeleton className="h-4 w-56" />
      <Skeleton className="h-9 w-24" />
    </div>
  ),
}
