import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'code-mode',
    environment: 'node',
    include: ['src/**/*.test.ts']
  }
})
