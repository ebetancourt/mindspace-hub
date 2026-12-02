import type { Meta, StoryObj } from '@storybook/react-vite'
import { Checkbox } from './checkbox.tsx'
import { Field, FieldLabel } from './field.tsx'

const meta = { title: 'Primitives/Checkbox', component: Checkbox } satisfies Meta<typeof Checkbox>
export default meta
type Story = StoryObj<typeof meta>

const labelled = (id: string, props: Story['args'] = {}) => (
  <Field orientation="horizontal">
    <Checkbox id={id} {...props} />
    <FieldLabel htmlFor={id}>Read Gmail messages and labels</FieldLabel>
  </Field>
)

export const Unchecked: Story = { render: () => labelled('cb-off') }
export const Checked: Story = { render: () => labelled('cb-on', { defaultChecked: true }) }
export const Disabled: Story = { render: () => labelled('cb-disabled', { disabled: true }) }
