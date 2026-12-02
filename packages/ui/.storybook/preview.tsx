import type { Preview } from '@storybook/react-vite'
import '../src/styles.css'

/** Set by vitest.dark.config.ts, which runs every story test in the dark theme. */
declare const __STORY_THEME__: 'light' | 'dark' | undefined

export default {
  parameters: {
    // Any axe violation fails the story's test (pnpm test, and CI).
    a11y: { test: 'error' },
    options: { storySort: { order: ['Primitives', 'Atoms', 'Blocks', 'Templates'] } },
  },
  globalTypes: {
    theme: {
      description: 'Colour theme',
      toolbar: { title: 'Theme', icon: 'mirror', items: ['light', 'dark'], dynamicTitle: true },
    },
  },
  initialGlobals: { theme: typeof __STORY_THEME__ === 'undefined' ? 'light' : __STORY_THEME__ },
  decorators: [
    (Story, { globals }) => {
      // shadcn themes with a .dark class on <html>.
      document.documentElement.classList.toggle('dark', globals.theme === 'dark')
      return <Story />
    },
  ],
} satisfies Preview
