import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'plugin-context',
    environment: 'node',
    include: ['src/**/*.test.ts']
  }
})
