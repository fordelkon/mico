import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'plugin-code-mode',
    environment: 'node',
    include: ['src/**/*.test.ts']
  }
})
