import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'plugin-knowledge',
    environment: 'node',
    include: ['src/**/*.test.ts']
  }
})
