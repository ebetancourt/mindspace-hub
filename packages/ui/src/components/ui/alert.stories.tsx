import type { Meta, StoryObj } from '@storybook/react-vite'
import { CircleAlert, Info } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from './alert.tsx'

const meta = { title: 'Primitives/Alert', component: Alert } satisfies Meta<typeof Alert>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <Alert role="status">
      <Info aria-hidden />
      <AlertTitle>Google review in progress</AlertTitle>
      <AlertDescription>Until Google approves Mindspace Hub, sign-in shows an "unverified app" warning.</AlertDescription>
    </Alert>
  ),
}
export const Destructive: Story = {
  render: () => (
    <Alert variant="destructive">
      <CircleAlert aria-hidden />
      <AlertTitle>Calendar sync failed 3 times</AlertTitle>
      <AlertDescription>Google returned "rate limit exceeded". Mindspace Hub retries at 14:30.</AlertDescription>
    </Alert>
  ),
}
