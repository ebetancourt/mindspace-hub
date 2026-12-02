import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, screen, userEvent, waitFor, within } from 'storybook/test'
import { Button } from './button.tsx'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from './dialog.tsx'
import { Field, FieldLabel } from './field.tsx'
import { Input } from './input.tsx'

const meta = { title: 'Primitives/Dialog', component: Dialog } satisfies Meta<typeof Dialog>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <Dialog>
      <DialogTrigger render={<Button variant="outline" />}>Rename connection</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Rename connection</DialogTitle>
          <DialogDescription>The label tells two accounts of the same kind apart, e.g. "Work".</DialogDescription>
        </DialogHeader>
        <Field>
          <FieldLabel htmlFor="label">Label</FieldLabel>
          <Input id="label" defaultValue="Personal" />
        </Field>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
          <Button>Save label</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Rename connection' }))
    const el = await screen.findByRole('dialog', { name: 'Rename connection' })
    await waitFor(() => expect(el).toBeVisible())
  },
}

export const Open: Story = {
  render: () => (
    <Dialog defaultOpen>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create token</DialogTitle>
          <DialogDescription>Choose what this token may do.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
          <Button>Create token</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ),
}
