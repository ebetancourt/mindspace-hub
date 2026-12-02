import type { Meta, StoryObj } from '@storybook/react-vite'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldSeparator } from './field.tsx'
import { Input } from './input.tsx'

const meta = { title: 'Primitives/Field', component: Field } satisfies Meta<typeof Field>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <FieldGroup className="max-w-sm">
      <Field>
        <FieldLabel htmlFor="field-email">Email</FieldLabel>
        <Input id="field-email" type="email" />
      </Field>
      <FieldSeparator>or</FieldSeparator>
      <Field>
        <FieldLabel htmlFor="field-password">Password</FieldLabel>
        <Input id="field-password" type="password" aria-describedby="field-password-help" />
        <FieldDescription id="field-password-help">At least 8 characters.</FieldDescription>
      </Field>
    </FieldGroup>
  ),
}

export const Invalid: Story = {
  render: () => (
    <Field data-invalid className="max-w-sm">
      <FieldLabel htmlFor="field-bad">Email</FieldLabel>
      <Input id="field-bad" type="email" aria-invalid defaultValue="ada@" />
      <FieldError>Enter an email address.</FieldError>
    </Field>
  ),
}
