import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'eval',
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: {
      include: ['src/**/*.ts'],
      reporter: ['text', 'html', 'json-summary'],
      reportOnFailure: true
    }
  }
})
