import { Banner } from '../../blocks/Banner/Banner.tsx'
import { Button, buttonVariants } from '../../components/ui/button.tsx'
import { Card, CardContent, CardDescription, CardFooter, CardHeader } from '../../components/ui/card.tsx'
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldSeparator } from '../../components/ui/field.tsx'
import { Input } from '../../components/ui/input.tsx'

export type SignInPageProps = {
  mode: 'sign-in' | 'sign-up'
  onSubmit: (values: { email: string; password: string }) => void
  /** Shown above the form, e.g. "That email and password don't match." */
  error?: string
  pending?: boolean
  /** Where "Continue with Google" goes. Omit to hide it (no Google client configured). */
  googleHref?: string
  /** The other mode's page. */
  switchHref: string
}

const copy = {
  'sign-in': {
    title: 'Sign in to Mindspace Hub',
    description: 'Use the email and password you signed up with.',
    submit: 'Sign in',
    switchText: 'New to Mindspace Hub?',
    switchLink: 'Create an account',
  },
  'sign-up': {
    title: 'Create your account',
    description: 'You get a workspace of your own to connect accounts to.',
    submit: 'Create account',
    switchText: 'Already have an account?',
    switchLink: 'Sign in',
  },
}

/** Sign in and sign up. The only page outside the AppShell. */
export function SignInPage({ mode, onSubmit, error, pending, googleHref, switchHref }: SignInPageProps) {
  const t = copy[mode]
  return (
    <main className="flex min-h-svh items-center justify-center bg-background p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <h1 className="font-heading text-lg font-semibold">{t.title}</h1>
          <CardDescription>{t.description}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {error && <Banner tone="error" title={error} />}
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const f = new FormData(e.currentTarget)
              onSubmit({ email: String(f.get('email')), password: String(f.get('password')) })
            }}
          >
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="email">Email</FieldLabel>
                <Input id="email" name="email" type="email" autoComplete="email" required maxLength={254} />
              </Field>
              <Field>
                <FieldLabel htmlFor="password">Password</FieldLabel>
                <Input
                  id="password"
                  name="password"
                  type="password"
                  required
                  minLength={8}
                  maxLength={256}
                  autoComplete={mode === 'sign-up' ? 'new-password' : 'current-password'}
                  aria-describedby={mode === 'sign-up' ? 'password-help' : undefined}
                />
                {mode === 'sign-up' && <FieldDescription id="password-help">8 to 256 characters.</FieldDescription>}
              </Field>
              <Button type="submit" disabled={pending}>
                {t.submit}
              </Button>
              {googleHref && (
                <>
                  <FieldSeparator>or</FieldSeparator>
                  <a href={googleHref} className={buttonVariants({ variant: 'outline' })}>
                    Continue with Google
                  </a>
                </>
              )}
            </FieldGroup>
          </form>
        </CardContent>
        <CardFooter className="justify-center gap-1 text-sm text-muted-foreground">
          {t.switchText}
          <a href={switchHref} className="font-medium text-foreground underline underline-offset-4">
            {t.switchLink}
          </a>
        </CardFooter>
      </Card>
    </main>
  )
}
