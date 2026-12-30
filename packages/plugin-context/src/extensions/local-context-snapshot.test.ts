import {
  adaptLegacyExtension,
  PluginHost,
  SessionStateBag,
  type PluginContext
} from '@mico/coding-agent'
import { buildHardenedGitEnv, runGit } from '@mico/coding-agent/primitives'
import { createKernelTestHarness } from '@mico/coding-agent/testing'
import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import { createLocalContextSnapshotExtension } from './index'

function createDummyPluginContext(cwd: string): PluginContext {
  const stateBag = new SessionStateBag()
  return {
    sessionId: 'one',
    cwd,
    getState: (key) => stateBag.get(key),
    setState: (key, value) => stateBag.set(key, value),
    appendEntry: async () => {},
    emit: () => {},
    tools: {
      list: () => [],
      setActive: () => {}
    }
  }
}

describe('local-context-snapshot', () => {
  it('user opens a repository when Git status is optional, then only an explicit unrestricted snapshot includes safe paths', async () => {
    const harness = await createKernelTestHarness({
      files: { 'src/demo.ts': 'export const publicValue = 1', '.env.local': 'secret' }
    })
    try {
      const { cwd } = harness
      await runGit('git', ['init', '--quiet'], { cwd, env: buildHardenedGitEnv() })
      const snapshot = async (includeGitStatus?: boolean, deniedReadPaths?: string[]) => {
        const host = await PluginHost.create([
          adaptLegacyExtension(
            createLocalContextSnapshotExtension({ includeGitStatus, deniedReadPaths })
          )
        ])
        const ctx = createDummyPluginContext(cwd)
        await host.runBeforeTurn(
          { sessionId: 'one', promptText: 'Inspect', cwd, workspaceGeneration: 0 },
          ctx
        )
        const result = await host.runBeforeStep(
          {
            sessionId: 'one',
            step: 1,
            messages: [],
            toolsAllowed: true
          },
          ctx
        )
        return JSON.stringify(result.messages)
      }
      const normal = await snapshot()
      expect(normal).toContain('src/demo.ts')
      expect(normal).not.toContain('git status --short')
      const trusted = await snapshot(true)
      expect(trusted).toContain('git status --short')
      expect(trusted).not.toContain('.env.local')
      const restricted = await snapshot(true, ['src'])
      expect(restricted).not.toContain('git status --short')
      expect(restricted).not.toContain('src/demo.ts')
    } finally {
      await harness.cleanup()
    }
  })

  it('user enables LocalContextSnapshot when starting a turn, then an immutable user-role workspace snapshot stays out of system prompt', async () => {
    const testHarness = await createKernelTestHarness({
      files: {
        'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }),
        'src/app.js': 'export const ok = true\n'
      },
      plugins: [adaptLegacyExtension(createLocalContextSnapshotExtension())],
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

  it('user opens a workspace with one verbose file when snapshot budget is tight, then fair water-filling preserves other file outlines', async () => {
    const testHarness = await createKernelTestHarness({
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
      plugins: [
        adaptLegacyExtension(
          createLocalContextSnapshotExtension({ maxChars: 460, includeGitStatus: false })
        )
      ],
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
})
