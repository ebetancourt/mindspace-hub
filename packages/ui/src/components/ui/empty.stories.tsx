import type { Meta, StoryObj } from '@storybook/react-vite'
import { KeyRound } from 'lucide-react'
import { Button } from './button.tsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './empty.tsx'

const meta = { title: 'Primitives/Empty', component: Empty } satisfies Meta<typeof Empty>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <Empty className="border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <KeyRound aria-hidden />
        </EmptyMedia>
        <EmptyTitle>No API tokens yet</EmptyTitle>
        <EmptyDescription>Create a token to let an app or agent use your connected accounts.</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button>Create token</Button>
      </EmptyContent>
    </Empty>
  ),
}
