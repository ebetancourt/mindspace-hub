import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, screen, userEvent, waitFor, within } from 'storybook/test'
import { Button } from './button.tsx'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from './sheet.tsx'

const meta = { title: 'Primitives/Sheet', component: Sheet } satisfies Meta<typeof Sheet>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <Sheet>
      <SheetTrigger render={<Button variant="outline" />}>Show run details</SheetTrigger>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>Calendar · events</SheetTitle>
          <SheetDescription>Finished 6 minutes ago. 312 records, no errors.</SheetDescription>
        </SheetHeader>
      </SheetContent>
    </Sheet>
  ),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Show run details' }))
    const el = await screen.findByRole('dialog', { name: 'Calendar · events' })
    await waitFor(() => expect(el).toBeVisible())
  },
}
