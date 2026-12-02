import type { Meta, StoryObj } from '@storybook/react-vite'
import { NativeSelect, NativeSelectOption } from './native-select.tsx'

const meta = { title: 'Primitives/Native select', component: NativeSelect } satisfies Meta<typeof NativeSelect>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <NativeSelect aria-label="Expires" defaultValue="90">
      <NativeSelectOption value="30">In 30 days</NativeSelectOption>
      <NativeSelectOption value="90">In 90 days</NativeSelectOption>
      <NativeSelectOption value="">Never</NativeSelectOption>
    </NativeSelect>
  ),
}
