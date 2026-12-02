import type { Meta, StoryObj } from '@storybook/react-vite'
import { toast } from 'sonner'
import { expect, screen, userEvent, waitFor, within } from 'storybook/test'
import { Button } from './button.tsx'
import { Toaster } from './sonner.tsx'

const meta = { title: 'Primitives/Sonner', component: Toaster } satisfies Meta<typeof Toaster>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  // The app themes by OS setting, as sonner does; Storybook's toolbar sets a class, so pass it on.
  render: (_, { globals }) => (
    <>
      <Toaster theme={globals.theme} />
      <Button variant="outline" onClick={() => toast('Sync started', { description: 'Gmail is syncing. This usually takes a minute.' })}>
        Sync Gmail
      </Button>
    </>
  ),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Sync Gmail' }))
    const el = await screen.findByText('Sync started')
    await waitFor(() => expect(el).toBeVisible())
  },
}
