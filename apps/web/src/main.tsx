import '@mindspace-hub/ui/styles.css'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Route, Switch } from 'wouter'
import { AccountRoute } from './routes/account.tsx'
import { ActivityRoute } from './routes/activity.tsx'
import { ConnectionsRoute } from './routes/connections.tsx'
import { SignInRoute } from './routes/sign-in.tsx'
import { TokensRoute } from './routes/tokens.tsx'
import { RequireSession } from './session.tsx'

// shadcn themes with a .dark class; follow the OS setting.
const dark = matchMedia('(prefers-color-scheme: dark)')
const applyTheme = () => document.documentElement.classList.toggle('dark', dark.matches)
applyTheme()
dark.addEventListener('change', applyTheme)

// Every route except sign-in needs a session.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={new QueryClient()}>
      <Switch>
        <Route path="/sign-in">
          <SignInRoute mode="sign-in" />
        </Route>
        <Route path="/sign-up">
          <SignInRoute mode="sign-up" />
        </Route>
        <Route path="/account">
          <RequireSession>
            <AccountRoute />
          </RequireSession>
        </Route>
        <Route path="/activity">
          <RequireSession>
            <ActivityRoute />
          </RequireSession>
        </Route>
        <Route path="/tokens">
          <RequireSession>
            <TokensRoute />
          </RequireSession>
        </Route>
        <Route>
          <RequireSession>
            <ConnectionsRoute />
          </RequireSession>
        </Route>
      </Switch>
    </QueryClientProvider>
  </StrictMode>,
)
