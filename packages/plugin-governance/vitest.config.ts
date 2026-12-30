import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'plugin-governance',
    environment: 'node',
    include: ['src/**/*.test.ts']
  }
})
