import { fileURLToPath } from 'node:url'

import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@renderer': fileURLToPath(new URL('./src/renderer', import.meta.url)),
      '@shared': fileURLToPath(new URL('./src/shared', import.meta.url))
    }
  },
  test: {
    // Coverage must stay scoped to the sources these projects execute. Without
    // an explicit include, the default pulls every TS file in the repo —
    // including provider and UI packages with separate coverage reports — and
    // reports them as 0% in the root report.
    coverage: {
      include: [
        'src/main/**/*.{ts,tsx}',
        'src/renderer/**/*.{ts,tsx}',
        'src/shared/**/*.ts',
        'packages/protocol/src/**/*.ts',
        'packages/agent-core/src/**/*.ts',
        'packages/coding-agent/src/**/*.ts',
        'packages/agent-runtime/src/**/*.ts',
        'packages/plugin-code-mode/src/**/*.ts',
        'packages/plugin-context/src/**/*.ts',
        'packages/plugin-governance/src/**/*.ts',
        'packages/plugin-knowledge/src/**/*.ts',
        'packages/plugin-subagents/src/**/*.ts',
        'packages/eval/src/**/*.ts'
      ],
      exclude: ['**/*.bench.ts'],
      reporter: ['text', 'html', 'json-summary'],
      reportOnFailure: true,
      thresholds: { statements: 78, branches: 72, functions: 76, lines: 83 }
    },
    projects: [
      './packages/protocol/vitest.config.ts',
      './packages/agent-core/vitest.config.ts',
      './packages/coding-agent/vitest.config.ts',
      './packages/agent-runtime/vitest.config.ts',
      './packages/plugin-code-mode/vitest.config.ts',
      './packages/plugin-context/vitest.config.ts',
      './packages/plugin-governance/vitest.config.ts',
      './packages/plugin-knowledge/vitest.config.ts',
      './packages/plugin-subagents/vitest.config.ts',
      './packages/eval/vitest.config.ts',
      {
        extends: true,
        test: {
          environment: 'jsdom',
          benchmark: { include: ['src/renderer/**/*.bench.{ts,tsx}'] },
          include: ['src/renderer/**/*.{test,spec}.{ts,tsx}', 'src/shared/**/*.{test,spec}.ts'],
          name: 'renderer',
          setupFiles: ['./src/renderer/test/setup.ts']
        }
      },
      {
        extends: true,
        resolve: {
          alias: {
            '@main': fileURLToPath(new URL('./src/main', import.meta.url))
          }
        },
        test: {
          environment: 'node',
          benchmark: { include: ['src/main/**/*.bench.ts'] },
          include: [
            'src/main/**/*.{test,spec}.ts',
            'src/preload/**/*.{test,spec}.ts',
            'scripts/**/*.test.mjs'
          ],
          name: 'main'
        }
      }
    ]
  }
})
