import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'plugin-subagents',
    environment: 'node',
    include: ['src/**/*.test.ts']
  }
})
