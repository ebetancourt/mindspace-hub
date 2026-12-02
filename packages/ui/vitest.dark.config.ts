// The same story tests with the dark theme, so axe checks dark-theme contrast too.
import { mergeConfig } from 'vitest/config'
import base from './vitest.config.ts'

export default mergeConfig(base, { define: { __STORY_THEME__: '"dark"' }, test: { name: 'storybook-dark' } })
