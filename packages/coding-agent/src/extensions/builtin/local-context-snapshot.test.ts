import { fauxResponse, fauxToolCall } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { createLocalContextSnapshotExtension } from './index'
import { createTestHarness } from '../../harness/test'

describe('local-context-snapshot', () => {
  it('user enables LocalContextSnapshot when starting a turn, then an immutable user-role workspace snapshot stays out of system prompt', async () => {
    const testHarness = await createTestHarness({
      files: {
        'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }),
        'src/app.js': 'export const ok = true\n'
      },
      extensions: [createLocalContextSnapshotExtension()],
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'src/app.js' }, 'c1')]),
        fauxResponse('Inspected.')
      ]
    })

    try {
      await testHarness.prompt('Check app.')
      const requests = testHarness.provider.getState().requests
      expect(requests).toHaveLength(2)

      const firstSystem = requests[0].messages.filter((m) => m.role === 'system')
      expect(JSON.stringify(firstSystem)).not.toContain('Workspace snapshot')

      const snap0 = requests[0].messages.find(
        (m) =>
          m.role === 'user' &&
          m.parts.some((p) => p.type === 'text' && p.text.includes('Workspace snapshot'))
      )
      const snap1 = requests[1].messages.find(
        (m) =>
          m.role === 'user' &&
          m.parts.some((p) => p.type === 'text' && p.text.includes('Workspace snapshot'))
      )
      expect(snap0).toBeDefined()
      expect(JSON.stringify(snap0)).toContain('src/app.js')
      expect(JSON.stringify(snap0)).toContain('test: node --test')
      // Prefix invariance for prompt caching across steps.
      expect(snap1).toEqual(snap0)
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user inspects a workspace with grouped and typed TypeScript exports when snapshot builds, then bottom exports and types appear', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/module.ts': [
          'export interface Config { enabled: boolean }',
          "export type Mode = 'fast' | 'safe'",
          'export const enum Flag { None = 0 }',
          'export let retries = 3',
          'function helper() { return 1 }',
          'function internalBar() { return 2 }',
          'function mainDefault() { return 3 }',
          'type HiddenType = string',
          'export {',
          '  // grouped bottom exports',
          '  helper,',
          '  internalBar as baz,',
          '  /* alias default keeps original identifier */',
          '  mainDefault as default,',
          '  type HiddenType',
          '}'
        ].join('\n'),
        'src/barrel.ts': [
          "export { alpha, beta as gamma } from './source'",
          "export type { Delta } from './source'"
        ].join('\n')
      },
      extensions: [createLocalContextSnapshotExtension({ includeGitStatus: false })],
      responses: [fauxResponse('Reviewed.')]
    })

    try {
      await testHarness.prompt('Inspect exports.')
      const requests = testHarness.provider.getState().requests
      const snapMessage = requests[0].messages.find(
        (m) =>
          m.role === 'user' &&
          m.parts.some((p) => p.type === 'text' && p.text.includes('Workspace snapshot'))
      )
      const snapshotText =
        snapMessage?.parts
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join('\n') ?? ''

      expect(snapshotText).toContain('src/module.ts (16L):')
      expect(snapshotText).toContain('let retries')
      expect(snapshotText).toContain('enum Flag')
      expect(snapshotText).toContain('interface Config')
      expect(snapshotText).toContain('type Mode')
      expect(snapshotText).toContain('helper')
      expect(snapshotText).toContain('baz')
      expect(snapshotText).not.toContain('internalBar')
      expect(snapshotText).toContain('mainDefault')
      expect(snapshotText).toContain('type HiddenType')

      expect(snapshotText).toContain('src/barrel.ts (2L): alpha, gamma, type Delta')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user opens a workspace with one verbose file when snapshot budget is tight, then fair water-filling preserves other file outlines', async () => {
    const testHarness = await createTestHarness({
      files: {
        'package.json': JSON.stringify({ name: 'budget-demo', scripts: { test: 'node --test' } }),
        'src/a.ts': 'export function alpha() {}\n',
        'src/b.ts': 'export function beta() {}\n',
        'src/verbose.ts': [
          'export function verboseHandlerOne(firstArg, secondArg) {}',
          'export function verboseHandlerTwo(firstArg, secondArg) {}',
          'export function verboseHandlerThree(firstArg, secondArg) {}',
          'export function verboseHandlerFour(firstArg, secondArg) {}',
          'export function verboseHandlerFive(firstArg, secondArg) {}',
          'export function verboseHandlerSix(firstArg, secondArg) {}',
          'export function verboseHandlerSeven(firstArg, secondArg) {}',
          'export function verboseHandlerEight(firstArg, secondArg) {}'
        ].join('\n'),
        'src/z.ts': 'export function zeta() {}\n'
      },
      extensions: [createLocalContextSnapshotExtension({ maxChars: 460, includeGitStatus: false })],
      responses: [fauxResponse('Ready.')]
    })

    try {
      await testHarness.prompt('Check files.')
      const requests = testHarness.provider.getState().requests
      const snapMessage = requests[0].messages.find(
        (m) =>
          m.role === 'user' &&
          m.parts.some((p) => p.type === 'text' && p.text.includes('Workspace snapshot'))
      )
      const snapshotText =
        snapMessage?.parts
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join('\n') ?? ''

      expect(snapshotText.length).toBeLessThanOrEqual(460)
      expect(snapshotText).not.toContain('[...truncated]')
      expect(snapshotText).toContain('src/a.ts (2L): fn alpha()')
      expect(snapshotText).toContain('src/b.ts (2L): fn beta()')
      expect(snapshotText).toContain('src/z.ts (2L): fn zeta()')
      expect(snapshotText).toContain('package.json scripts:')
      expect(snapshotText).toContain('test: node --test')
      const verboseLine = snapshotText.split('\n').find((line) => line.includes('src/verbose.ts'))
      expect(verboseLine).toContain('fn verboseHandlerOne(firstArg, secondArg)')
      expect(verboseLine?.endsWith(', …')).toBe(true)
      expect(verboseLine).not.toContain('verboseHandlerEight')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user scans mts cts jsx declare re-export multiline const and CommonJS files when building snapshot, then export outlines appear', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/types.mts': [
          'export declare function parseToken(src: string): void',
          'export declare const VERSION: string',
          'export const multiLineConfig: {',
          '  host: string',
          '  port: number',
          '} = { host: "localhost", port: 8080 }',
          "export * from './shared'",
          "export * as helpers from './helpers'"
        ].join('\n'),
        'src/legacy.cts': ['const load = () => 1', 'module.exports = { load, save: () => 2 }'].join(
          '\n'
        ),
        'src/view.jsx': 'export function Button(props) { return props }\n'
      },
      extensions: [createLocalContextSnapshotExtension({ includeGitStatus: false })],
      responses: [fauxResponse('Outlined.')]
    })

    try {
      await testHarness.prompt('Check outlines.')
      const req = testHarness.provider.getState().requests[0]
      const snap = req?.messages.find(
        (m) =>
          m.role === 'user' &&
          m.parts.some((p) => p.type === 'text' && p.text.includes('Workspace snapshot'))
      )
      const text = snap?.parts[0]?.type === 'text' ? snap.parts[0].text : ''

      expect(text).toContain('src/types.mts')
      expect(text).toContain('fn parseToken(src: string)')
      expect(text).toContain('const VERSION')
      expect(text).toContain('const multiLineConfig')
      expect(text).toContain("* from './shared'")
      expect(text).toContain('* as helpers')
      expect(text).toContain('src/legacy.cts')
      expect(text).toContain('load, save')
      expect(text).toContain('src/view.jsx')
      expect(text).toContain('fn Button(props)')
    } finally {
      await testHarness.cleanup()
    }
  })
})
