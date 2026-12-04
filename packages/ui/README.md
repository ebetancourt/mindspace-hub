# Mindspace Hub design system

Mindspace Hub connects a person's accounts and lets their apps and agents use them through one API. The interface is a small, calm control panel. People come to connect an account, check that sync is healthy, fix it when it isn't, and manage API tokens. Every screen should answer "is it working?" before anything else.

The look is stock [shadcn/ui](https://ui.shadcn.com): the `base-nova` style (Base UI primitives), the `neutral` base colour, Geist, and Lucide icons. We change the theme only where it fails accessibility, and we don't restyle components.

## Voice

- Plain, specific and calm. Say what happened, what it means and what happens next: "Access was revoked on 12 Nov. Sync is paused until you reconnect."
- Name things the way people know them: Gmail, Calendar, Drive, Todoist, API tokens. Never mention OAuth, refresh tokens, cookies or job queues in the UI.
- Buttons start with a verb and repeat the object: "Connect Google", "Revoke token". Sentence case everywhere.
- Numbers, not adjectives: "1,284 tasks", "3 failed runs", "4 minutes ago".
- No exclamation marks, no emoji, no apologies in errors. Quote the provider's error and say whether Mindspace Hub will retry.

## Theme

- The tokens are shadcn's CSS variables in `src/styles.css` (`--background`, `--primary`, `--muted-foreground`, …). Use them through Tailwind classes such as `bg-background` and `text-muted-foreground`. Never use raw colours, except for the status dots below.
- **Two deviations from stock,** both for WCAG AA contrast on the `destructive/10` and `destructive/20` fills that Badge, Button and Alert use: the light theme's `--destructive` is red-700 (stock is 4:1), and the dark theme's is red-300 (stock red-400 is 4.2:1 over cards and dialogs).
- Dark mode is a `.dark` class on `<html>`. The web app sets it from the OS preference, and Storybook's toolbar toggles it.
- Status is always written in words. Stock shadcn has no success or warning colours, so `StatusBadge` gives `ok` and `warning` an outline badge with an emerald or amber dot, `error` the destructive badge, and `neutral` the secondary one.

## Accessibility

- WCAG 2.2 AA. Base UI provides keyboard, focus and screen reader behaviour, so we don't hand-roll it.
- Icons sit before their label and are `aria-hidden`. An icon-only button needs an accessible name.
- Every story is also a test. The a11y addon runs axe on each one, in the light theme (`vitest.config.ts`) and again in the dark theme (`vitest.dark.config.ts`), and a violation fails `pnpm test` and CI.

## Structure

Imports only point downward.

| Tier | What it is | Built |
| --- | --- | --- |
| **Primitives** (`src/components/ui`) | Stock shadcn components, written by the CLI. Leave them unedited so `shadcn diff` stays clean. | Alert, Alert dialog, Badge, Button, Card, Checkbox, Dialog, Empty, Field, Input, Label, Native select, Separator, Sheet, Sidebar, Skeleton, Sonner, Table, Tooltip |
| **Atoms** | Small product-specific pieces built on primitives. | StatusBadge |
| **Blocks** | Primitives and atoms combined into a reusable unit with its own layout. | Banner, PageHeader |
| **Templates** | Whole pages and the frame around them. They take data through props and fetch nothing. | AccountPage, ApiTokensPage, AppShell, BrowserSignInPage, ConnectionsPage, SignInPage, SyncActivityPage |

Use a primitive directly when it already does the job. Add an atom or block only when the same product meaning, such as connection status, would otherwise be repeated.

BrowserSignInPage ([ADR 0005](../../docs/adr/0005-browser-sessions.md)) draws the frames it is given on a canvas and reports pointer, wheel, key and paste input in the page's own pixels; the route owns the WebSocket. AppShell stays a plain `nav` rather than moving onto Sidebar: Sidebar needs a provider, a mobile sheet and a state cookie, which four links don't. AppShell mounts Sonner's Toaster. Tooltip's TooltipProvider is not mounted in the web app yet; mount it when a page first uses it.

## Adding a shadcn component

```sh
pnpm --filter @mindspace-hub/ui shadcn add dialog
```

The CLI writes to `src/components/ui/`. Then:

1. Rewrite any `@/components/ui/x` import to `./x.tsx`. Source files import relatively, because `apps/web` compiles this package's source and `@/` would resolve to its own `src`.
2. Export it from `src/index.ts`.
3. Add a `*.stories.tsx` beside it under `Primitives/`.

## Files

```
packages/ui/
  components.json        shadcn CLI config (style base-nova, base colour neutral)
  src/styles.css         Tailwind, the shadcn theme and Geist; apps import '@mindspace-hub/ui/styles.css'
  src/components/ui/     shadcn primitives and their stories
  src/atoms/ src/blocks/ src/templates/
  .storybook/            main.ts (adds Tailwind), preview.tsx (theme toolbar, a11y as errors, tier order)
  vitest.config.ts       runs every story as a test in headless Chromium
  vitest.dark.config.ts  the same tests in the dark theme
```

`pnpm storybook` serves Storybook on :6006.
