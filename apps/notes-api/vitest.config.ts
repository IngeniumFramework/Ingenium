import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

// Without a config here vitest walks up to the repo's, which only includes
// `packages/*/test`, and `npm test` finds no tests at all.
export default defineConfig({
  resolve: {
    alias: {
      ingenium: fileURLToPath(new URL('../../packages/ingenium/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // better-sqlite3 is a native addon: keep it out of worker threads.
    pool: 'forks',
  },
})
