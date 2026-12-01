import type { Meta, StoryObj } from '@storybook/react-vite'
import { Badge } from './badge.tsx'
import { Button } from './button.tsx'
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from './card.tsx'

const meta = { title: 'Primitives/Card', component: Card } satisfies Meta<typeof Card>
export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <Card className="max-w-sm">
      <CardHeader>
        <CardTitle>Google · Work</CardTitle>
        <CardDescription>ada@work.example</CardDescription>
        <CardAction>
          <Badge variant="outline">Healthy</Badge>
        </CardAction>
      </CardHeader>
      <CardContent className="text-muted-foreground">Last synced 4 minutes ago.</CardContent>
      <CardFooter>
        <Button size="sm" variant="outline">
          Sync now
        </Button>
      </CardFooter>
    </Card>
  ),
}
