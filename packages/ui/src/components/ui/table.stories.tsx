import type { Meta, StoryObj } from '@storybook/react-vite'
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from './table.tsx'

const meta = { title: 'Primitives/Table', component: Table } satisfies Meta<typeof Table>
export default meta
type Story = StoryObj<typeof meta>

const runs = [
  ['Gmail', 'messages', '1,284', '4 minutes ago'],
  ['Calendar', 'events', '312', '6 minutes ago'],
  ['Todoist', 'tasks', '87', '2 minutes ago'],
]

export const Default: Story = {
  render: () => (
    <Table>
      <TableCaption>Last sync of each stream.</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead>Connection</TableHead>
          <TableHead>Stream</TableHead>
          <TableHead className="text-right">Records</TableHead>
          <TableHead>Finished</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map(([connection, stream, records, finished]) => (
          <TableRow key={connection}>
            <TableCell className="font-medium">{connection}</TableCell>
            <TableCell>{stream}</TableCell>
            <TableCell className="text-right">{records}</TableCell>
            <TableCell>{finished}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  ),
}
