import type { Meta, StoryObj } from '@storybook/react-vite'
import { Activity, KeyRound, Plug, User } from 'lucide-react'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from './sidebar.tsx'

const meta = { title: 'Primitives/Sidebar', component: Sidebar, parameters: { layout: 'fullscreen' } } satisfies Meta<typeof Sidebar>
export default meta
type Story = StoryObj<typeof meta>

const nav = [
  { label: 'Connections', Icon: Plug, active: true },
  { label: 'Sync activity', Icon: Activity },
  { label: 'API tokens', Icon: KeyRound },
  { label: 'Account', Icon: User },
]

export const Default: Story = {
  render: () => (
    <SidebarProvider>
      <Sidebar>
        <SidebarHeader className="px-4 font-heading font-semibold">Mindspace Hub</SidebarHeader>
        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupContent>
              <SidebarMenu>
                {nav.map(({ label, Icon, active }) => (
                  <SidebarMenuItem key={label}>
                    <SidebarMenuButton isActive={active} render={<a href="#" aria-current={active ? 'page' : undefined} />}>
                      <Icon aria-hidden />
                      {label}
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>
        <SidebarFooter className="px-4 text-sm text-muted-foreground">ada@example.com</SidebarFooter>
      </Sidebar>
      <SidebarInset>
        <header className="p-2">
          <SidebarTrigger />
        </header>
        <div className="p-6">Connections</div>
      </SidebarInset>
    </SidebarProvider>
  ),
}
