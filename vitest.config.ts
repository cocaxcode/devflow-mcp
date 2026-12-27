import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Many tests drive real git repositories; process start-up is much slower on Windows runners.
    testTimeout: process.platform === 'win32' ? 30_000 : 10_000,
    hookTimeout: process.platform === 'win32' ? 30_000 : 10_000,
  },
})
