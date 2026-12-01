import '@mindspace-hub/ui/styles.css'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ConnectionsRoute } from './routes/connections.tsx'

// shadcn themes with a .dark class; follow the OS setting.
const dark = matchMedia('(prefers-color-scheme: dark)')
const applyTheme = () => document.documentElement.classList.toggle('dark', dark.matches)
applyTheme()
dark.addEventListener('change', applyTheme)

// ponytail: one page, no router yet. Add one with the second page.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={new QueryClient()}>
      <ConnectionsRoute />
    </QueryClientProvider>
  </StrictMode>,
)
