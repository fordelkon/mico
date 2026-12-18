import {
  createFauxChatProvider,
  fauxResponse,
  fauxToolCall,
  type ChatProvider
} from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { extractFileOperations } from '../context/cut-point'
import { createBashTool } from '../tools/bash-tool'
import { createEditTool } from '../tools/edit-tool'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import {
  createEditFeedbackAndBreakerExtension,
  createFrontierHarnessExtensions,
  createLocalContextSnapshotExtension,
  createReasoningSandwichExtension,
  createSpecCriticExtension,
  createVerificationGateExtension,
  findBrokenFileLineCitations
} from './middleware'
import { createTestHarness } from './test-harness'
import { rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

describe('frontier harness middleware and correctness fixes', () => {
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

  it('user edits a file repeatedly when Edit fails twice, then breaker blocks until Read and diff shows on success', async () => {
    const testHarness = await createTestHarness({
      files: { 'src/a.ts': 'export const val = 1\nexport const keep = 2\n' },
      extensions: [createEditFeedbackAndBreakerExtension({ maxConsecutiveFailures: 2 })],
      responses: [
        // 1st failed edit
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.ts', old_string: 'nope1', new_string: 'x' },
            'e1'
          )
        ]),
        // 2nd failed edit
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.ts', old_string: 'nope2', new_string: 'x' },
            'e2'
          )
        ]),
        // 3rd edit must be blocked by circuit breaker
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.ts', old_string: 'val = 1', new_string: 'val = 2' },
            'e3'
          )
        ]),
        // Read resets circuit breaker
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r1')]),
        // Now Edit succeeds and includes windowed diff in output
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.ts', old_string: 'val = 1', new_string: 'val = 2' },
            'e4'
          )
        ]),
        fauxResponse('Done.')
      ]
    })

    try {
      await testHarness.prompt('Update val.')
      const traces = testHarness.getToolTraces()
      expect(traces[2].isError).toBe(true)
      expect(traces[2].errorKind).toBe('blocked')
      expect(traces[2].output).toContain('Edit circuit breaker')
      expect(traces[4].isError).toBe(false)
      expect(traces[4].output).toContain('@@ -1,2 +1,2 @@')
      expect(traces[4].output).toContain('+ export const val = 2')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user finishes after editing when VerificationGate is enabled, then gate forces tests and one bounded spec audit', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a - b\n',
        'test/calc.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      extensions: [
        createVerificationGateExtension({ maxUnverifiedNudges: 2, requireSpecAudit: true })
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        // Premature completion attempt without running verification
        fauxResponse('Fixed!'),
        // Runs real test suite after nudge 1
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        // Attempts to finish -> triggers 1-shot spec audit
        fauxResponse('Verified!'),
        // Concludes after spec audit without looping further
        fauxResponse('Audited and complete.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add.')
      expect(result.text).toBe('Audited and complete.')
      expect(result.steps).toHaveLength(5)
      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(2)
      expect(continuations[0].text).toContain('without running a passing test/verification command')
      expect(continuations[1].text).toContain('EVERY requirement and edge case')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user verifies after editing when VerificationGate uses default settings, then no extra audit turn runs', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a - b\n',
        'test/calc.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      extensions: [createVerificationGateExtension()],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        fauxResponse('Fixed and verified cleanly.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add.')
      expect(result.text).toBe('Fixed and verified cleanly.')
      expect(result.steps).toHaveLength(3)
      expect(testHarness.eventsOfType('continuation_injected')).toHaveLength(0)
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user composes createFrontierHarnessExtensions when disabling individual modules, then only enabled extensions register', () => {
    const full = createFrontierHarnessExtensions()
    expect(full.map((ext) => ext.name)).toEqual([
      'local-context-snapshot',
      'edit-feedback-and-breaker',
      'pre-completion-verification-gate'
    ])
    const partial = createFrontierHarnessExtensions({
      localContext: false,
      verificationGate: { requireSpecAudit: false }
    })
    expect(partial.map((ext) => ext.name)).toEqual([
      'edit-feedback-and-breaker',
      'pre-completion-verification-gate'
    ])
  })

  it('user receives line numbers on ambiguous or missing Edit matches when editing a file, then recovery stays actionable', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-diag-')
    try {
      await writeFile(join(cwd, 'code.ts'), 'const alpha = 1\nconst beta = 2\nconst alpha = 1\n')
      const context = { cwd, toolCallId: 'edit', signal: new AbortController().signal }
      await expect(
        createEditTool().execute(
          { file_path: 'code.ts', old_string: 'const alpha = 1', new_string: 'const alpha = 9' },
          context
        )
      ).rejects.toThrow(/Found 2 matches at line\(s\) 1, 3/)

      await expect(
        createEditTool().execute(
          { file_path: 'code.ts', old_string: '  const beta = 2\n  missing', new_string: 'x' },
          context
        )
      ).rejects.toThrow(/Closest candidate starts near line 2/)
    } finally {
      await removeTemporaryPaths()
    }
  })

  it('user compacts history after a failed Write or Edit when extracting file operations, then failed edits stay out of modifiedFiles', () => {
    const ops = extractFileOperations([
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'ok-read',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/ok.ts"}'
          },
          {
            type: 'tool-call',
            toolCallId: 'bad-edit',
            toolName: 'Edit',
            argumentsJson: '{"file_path":"src/ok.ts"}'
          },
          {
            type: 'tool-call',
            toolCallId: 'good-write',
            toolName: 'Write',
            argumentsJson: '{"file_path":"src/saved.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'ok-read',
            toolName: 'Read',
            output: 'x',
            isError: false
          },
          {
            type: 'tool-result',
            toolCallId: 'bad-edit',
            toolName: 'Edit',
            output: 'denied',
            isError: true
          },
          {
            type: 'tool-result',
            toolCallId: 'good-write',
            toolName: 'Write',
            output: 'ok',
            isError: false
          }
        ]
      }
    ])

    expect(ops).toEqual({
      readFiles: ['src/ok.ts'],
      modifiedFiles: ['src/saved.ts']
    })
  })

  it('user streams noisy multi-chunk Bash output when exceeding limit, then output keeps a single truncation marker and totalBytes', async () => {
    const cwd = await createTemporaryWorkspace('mico-bash-ring-')
    try {
      const tool = createBashTool({
        operations: {
          async exec(_cmd, _cwd, { onStdout }) {
            onStdout('HEAD_START:')
            for (let i = 0; i < 20; i += 1) {
              onStdout('x'.repeat(40_000))
            }
            onStdout(':TAIL_END')
            return { exitCode: 0, timedOut: false }
          }
        }
      })
      const result = await tool.execute(
        { command: 'noisy' },
        { cwd, toolCallId: 'b1', signal: new AbortController().signal }
      )
      expect(result.output.startsWith('HEAD_START:')).toBe(true)
      expect(result.output.endsWith(':TAIL_END')).toBe(true)
      const markerMatches = result.output.match(/\[Output truncated/g) ?? []
      expect(markerMatches).toHaveLength(1)
      expect(result.details).toMatchObject({ truncated: true, totalBytes: 800_020 })
    } finally {
      await removeTemporaryPaths()
    }
  })

  it('user compacts mid-turn while steering is queued when autoCompaction triggers, then pending steering still reaches the next model step', async () => {
    const testHarness = await createTestHarness({
      files: { 'src/file.txt': 'line '.repeat(400) },
      autoCompaction: { enabled: true, budgetTokens: 300, midTurn: true, keepRecentTokens: 0 },
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'src/file.txt' }, 'r1')]),
        // Summary response for mid-turn compaction
        fauxResponse('Summary of read file.'),
        // Final response after compacted step with steering preserved
        fauxResponse('Applied steering after compaction.')
      ]
    })

    try {
      testHarness.harness.subscribe((event) => {
        if (event.type === 'tool_execution_end') {
          testHarness.harness.steer('PRIORITY_STEER_NOTE')
        }
      })
      const result = await testHarness.prompt('Read src/file.txt and summarize.')
      expect(result.text).toBe('Applied steering after compaction.')
      const lastRequest = testHarness.provider.getState().requests.at(-1)
      expect(JSON.stringify(lastRequest?.messages ?? [])).toContain('PRIORITY_STEER_NOTE')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user pipes a test command when VerificationGate runs, then masked exit code does not clear dirty state', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a - b\n',
        'test/calc.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      extensions: [createVerificationGateExtension({ maxUnverifiedNudges: 1 })],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs | cat' }, 'b1')
        ]),
        fauxResponse('Done prematurely after piped test.'),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b2')]),
        fauxResponse('Done after direct test.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add.')
      expect(result.text).toBe('Done after direct test.')
      expect(testHarness.getToolTraces()[1].output).toContain('piped or masked command')
      expect(testHarness.eventsOfType('continuation_injected')).toHaveLength(1)
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user finishes after passing visible tests when SpecCritic spots a defect, then critic injects targeted fix prompt', async () => {
    const criticProvider = createFauxChatProvider({
      responses: [
        fauxResponse(
          JSON.stringify({
            verdict: 'GAP',
            gaps: [
              {
                requirement: 'Handle negative inputs',
                file: 'src/calc.mjs',
                defect: 'Throws on negative numbers instead of adding them.'
              }
            ]
          })
        )
      ]
    })
    const testHarness = await createTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a - b\n',
        'test/calc.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      extensions: [
        createSpecCriticExtension({
          provider: criticProvider,
          maxSteps: 10,
          budgetMs: 60_000
        })
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        fauxResponse('First finish.'),
        fauxResponse('Fixed critic gap.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add for positive and negative inputs.')
      expect(result.text).toBe('Fixed critic gap.')
      expect(criticProvider.getState().requests).toHaveLength(1)
      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(1)
      expect(continuations[0].text).toContain('Handle negative inputs')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user applies additional_edits atomically and writes invalid JS when using Edit, then diff and syntax error surface inline', async () => {
    const cwd = await createTemporaryWorkspace('mico-multi-edit-')
    try {
      await writeFile(join(cwd, 'mod.mjs'), 'export const a = 1\nexport const b = 2\n')
      const context = { cwd, toolCallId: 'e1', signal: new AbortController().signal }
      const multi = await createEditTool().execute(
        {
          file_path: 'mod.mjs',
          old_string: 'const a = 1',
          new_string: 'const a = 10',
          additional_edits: [{ old_string: 'const b = 2', new_string: 'const b = 20' }]
        },
        context
      )
      expect(multi.output).toContain('Successfully applied 2 edit(s)')
      expect(multi.details).toMatchObject({ editsApplied: 2, replacements: 2 })

      const broken = await createEditTool().execute(
        {
          file_path: 'mod.mjs',
          old_string: 'export const b = 20',
          new_string: 'export const b = ((('
        },
        context
      )
      expect(broken.output).toContain('[Syntax error detected in mod.mjs]')
      expect(broken.details).toHaveProperty('syntaxError')
    } finally {
      await removeTemporaryPaths()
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

  it('user runs tests with quoted pipe or true filters when VerificationGate checks exit masking, then verification passes cleanly', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a - b\n',
        'test/calc.test.mjs': [
          'import test from "node:test"',
          'import assert from "node:assert/strict"',
          'import { add } from "../src/calc.mjs"',
          'test("adds alpha", () => assert.equal(add(1, 2), 3))',
          'test("adds beta", () => assert.equal(add(2, 3), 5))'
        ].join('\n')
      },
      extensions: [createVerificationGateExtension({ maxUnverifiedNudges: 1 })],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        // Unquoted pipe after quoted filter must still be flagged as masked
        fauxResponse([
          fauxToolCall(
            'Bash',
            {
              command:
                'node --test --test-name-pattern "adds alpha|adds beta" test/calc.test.mjs | cat'
            },
            'b1'
          )
        ]),
        // Double-quoted pipe inside filter must NOT be flagged
        fauxResponse([
          fauxToolCall(
            'Bash',
            {
              command: 'node --test --test-name-pattern "adds alpha|adds beta" test/calc.test.mjs'
            },
            'b2'
          )
        ]),
        // Edit again and verify with single-quoted `|| true` inside pattern
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a + b', new_string: '(a + b)' },
            'e2'
          )
        ]),
        fauxResponse([
          fauxToolCall(
            'Bash',
            { command: "node --test --test-name-pattern 'adds alpha || true' test/calc.test.mjs" },
            'b3'
          )
        ]),
        fauxResponse('Verified with quoted filters.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add and run filtered tests.')
      expect(result.text).toBe('Verified with quoted filters.')
      const traces = testHarness.getToolTraces()
      expect(traces[1].output).toContain('piped or masked command')
      expect(traces[2].output).not.toContain('piped or masked command')
      expect(traces[4].output).not.toContain('piped or masked command')
      expect(testHarness.eventsOfType('continuation_injected')).toHaveLength(0)
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user toggles modified files back to a prior failing state when error outputs differ, then VerificationGate emits one oscillation notice', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/a.mjs': 'export const a = 0\n',
        'src/b.mjs': 'export const b = 0\n',
        'test/pair.test.mjs': [
          'import test from "node:test"',
          'import assert from "node:assert/strict"',
          'import { a } from "../src/a.mjs"',
          'import { b } from "../src/b.mjs"',
          'test("sum equals ten", () => {',
          '  assert.equal(a + b, 10, `run=${process.env.RUN_ID} sum=${a + b}`)',
          '})'
        ].join('\n')
      },
      extensions: [createVerificationGateExtension({ stallRepeatThreshold: 2 })],
      responses: [
        // State A: a=1, b=2
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.mjs', old_string: 'a = 0', new_string: 'a = 1' },
            'e1'
          ),
          fauxToolCall(
            'Edit',
            { file_path: 'src/b.mjs', old_string: 'b = 0', new_string: 'b = 2' },
            'e2'
          )
        ]),
        fauxResponse([
          fauxToolCall('Bash', { command: 'RUN_ID=first node --test test/pair.test.mjs' }, 'b1')
        ]),
        // State B: a=1, b=3
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/b.mjs', old_string: 'b = 2', new_string: 'b = 3' },
            'e3'
          )
        ]),
        fauxResponse([
          fauxToolCall('Bash', { command: 'RUN_ID=second node --test test/pair.test.mjs' }, 'b2')
        ]),
        // Back to State A: a=1, b=2 (different error message due to RUN_ID=third)
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/b.mjs', old_string: 'b = 3', new_string: 'b = 2' },
            'e4'
          )
        ]),
        fauxResponse([
          fauxToolCall('Bash', { command: 'RUN_ID=third node --test test/pair.test.mjs' }, 'b3')
        ]),
        // Back to State B again: notice must not repeat before a passing run
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/b.mjs', old_string: 'b = 2', new_string: 'b = 3' },
            'e5'
          )
        ]),
        fauxResponse([
          fauxToolCall('Bash', { command: 'RUN_ID=fourth node --test test/pair.test.mjs' }, 'b4')
        ]),
        // Fix to State C: a=1, b=9 -> passes
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/b.mjs', old_string: 'b = 3', new_string: 'b = 9' },
            'e6'
          )
        ]),
        fauxResponse([
          fauxToolCall('Bash', { command: 'RUN_ID=fifth node --test test/pair.test.mjs' }, 'b5')
        ]),
        fauxResponse('Resolved oscillation and passed tests.')
      ]
    })

    try {
      const result = await testHarness.prompt('Make a + b equal 10.')
      expect(result.text).toBe('Resolved oscillation and passed tests.')
      const bashTraces = testHarness.getToolTraces().filter((trace) => trace.toolName === 'Bash')
      expect(bashTraces).toHaveLength(5)
      expect(bashTraces[0].output).not.toContain('[Oscillation detected:')
      expect(bashTraces[1].output).not.toContain('[Oscillation detected:')
      expect(bashTraces[2].output).toContain(
        '[Oscillation detected: modified files returned to a previously failing state across edits.'
      )
      expect(bashTraces[2].output).not.toContain('[Stall detected:')
      expect(bashTraces[3].output).not.toContain('[Oscillation detected:')
      expect(bashTraces[4].isError).toBe(false)
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user repeats read-only calls without editing when threshold is reached, then VerificationGate emits one notice and resets on Edit', async () => {
    const testHarness = await createTestHarness({
      files: { 'src/a.ts': 'export const value = 1\n' },
      extensions: [
        createVerificationGateExtension({ readDriftThreshold: 4, maxUnverifiedNudges: 0 })
      ],
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r1')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r2')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r3')]),
        // 4th consecutive read: novelty 1/4 < 0.5 -> triggers one-shot exploration notice
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r4')]),
        // 5th consecutive read: must NOT re-emit inside same read streak
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r5')]),
        // Successful Edit resets read streak and warning latch
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.ts', old_string: 'value = 1', new_string: 'value = 2' },
            'e1'
          )
        ]),
        // 3 reads after Edit remain below threshold=4 -> no notice
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r6')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r7')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r8')]),
        fauxResponse('Done after edit.')
      ]
    })

    try {
      const result = await testHarness.prompt('Inspect and update src/a.ts.')
      expect(result.text).toBe('Done after edit.')
      const traces = testHarness.getToolTraces()
      expect(traces[0].output).not.toContain('[Exploration notice:')
      expect(traces[1].output).not.toContain('[Exploration notice:')
      expect(traces[2].output).not.toContain('[Exploration notice:')
      expect(traces[3].output).toContain(
        '[Exploration notice: 4 consecutive read-only calls without edits or verification.'
      )
      expect(traces[4].output).not.toContain('[Exploration notice:')
      expect(traces[5].isError).toBe(false)
      expect(traces[6].output).not.toContain('[Exploration notice:')
      expect(traces[7].output).not.toContain('[Exploration notice:')
      expect(traces[8].output).not.toContain('[Exploration notice:')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user reads many distinct files consecutively when reaching streak ceiling, then VerificationGate emits one exploration notice', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/f1.ts': 'export const f1 = 1\n',
        'src/f2.ts': 'export const f2 = 2\n',
        'src/f3.ts': 'export const f3 = 3\n',
        'src/f4.ts': 'export const f4 = 4\n',
        'src/f5.ts': 'export const f5 = 5\n',
        'src/f6.ts': 'export const f6 = 6\n',
        'src/f7.ts': 'export const f7 = 7\n'
      },
      extensions: [createVerificationGateExtension({ readDriftThreshold: 3 })],
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'src/f1.ts' }, 'r1')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'src/f2.ts' }, 'r2')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'src/f3.ts' }, 'r3')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'src/f4.ts' }, 'r4')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'src/f5.ts' }, 'r5')]),
        // 6th all-novel read hits readDriftThreshold + 3 -> triggers one-shot notice
        fauxResponse([fauxToolCall('Read', { file_path: 'src/f6.ts' }, 'r6')]),
        // 7th read must not re-emit
        fauxResponse([fauxToolCall('Read', { file_path: 'src/f7.ts' }, 'r7')]),
        fauxResponse('Finished exploration.')
      ]
    })

    try {
      const result = await testHarness.prompt('Survey all source files.')
      expect(result.text).toBe('Finished exploration.')
      const traces = testHarness.getToolTraces()
      expect(traces[0].output).not.toContain('[Exploration notice:')
      expect(traces[1].output).not.toContain('[Exploration notice:')
      expect(traces[2].output).not.toContain('[Exploration notice:')
      expect(traces[3].output).not.toContain('[Exploration notice:')
      expect(traces[4].output).not.toContain('[Exploration notice:')
      expect(traces[5].output).toContain(
        '[Exploration notice: 6 consecutive read-only calls without edits or verification.'
      )
      expect(traces[6].output).not.toContain('[Exploration notice:')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user runs masked or no-op verification commands when VerificationGate is active, then dirty state stays until real tests pass', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a - b\n',
        'test/calc.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      extensions: [createVerificationGateExtension({ maxUnverifiedNudges: 3 })],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        // No-op commands that must NEVER clear dirty state:
        fauxResponse([
          fauxToolCall('Bash', { command: 'node --test --version' }, 'noop-ver'),
          fauxToolCall('Bash', { command: 'node --test -h' }, 'noop-help'),
          fauxToolCall('Bash', { command: 'echo "pnpm test"' }, 'noop-echo'),
          fauxToolCall('Bash', { command: 'printf "node --test\\n"' }, 'noop-printf')
        ]),
        // Exit-code-masked commands that must emit warning and NOT clear dirty state:
        fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs || :' }, 'mask-colon'),
          fauxToolCall(
            'Bash',
            { command: 'node --test test/calc.test.mjs || echo ok' },
            'mask-or-echo'
          ),
          fauxToolCall(
            'Bash',
            { command: 'node --test test/calc.test.mjs; echo done' },
            'mask-semi-echo'
          ),
          fauxToolCall(
            'Bash',
            { command: 'node --test test/calc.test.mjs; exit 0' },
            'mask-exit-zero'
          ),
          fauxToolCall('Bash', { command: 'set +e; node --test test/calc.test.mjs' }, 'mask-set-e')
        ]),
        // Attempt to finish prematurely -> gate must still nudge!
        fauxResponse('Done after fake checks.'),
        // Real unmasked test command clears dirty state cleanly:
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'real')]),
        fauxResponse('Verified with real tests.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add.')
      expect(result.text).toBe('Verified with real tests.')
      const traces = testHarness.getToolTraces()
      // All 5 masked verification commands must emit the masking warning.
      for (const id of [
        'mask-colon',
        'mask-or-echo',
        'mask-semi-echo',
        'mask-exit-zero',
        'mask-set-e'
      ]) {
        const trace = traces.find((t) => t.toolCallId === id)
        expect(trace?.output).toContain('piped or masked command')
      }
      // Premature finish was intercepted by VerificationGate.
      expect(testHarness.eventsOfType('continuation_injected')).toHaveLength(1)
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user runs a direct node test file after editing when VerificationGate is active, then verification clears without nudges', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a - b\n',
        'test/calc.test.mjs':
          'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
      },
      extensions: [createVerificationGateExtension({ maxUnverifiedNudges: 2 })],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse([
          fauxToolCall('Bash', { command: 'node test/calc.test.mjs' }, 'direct-node-test')
        ]),
        fauxResponse('Verified directly with node test file.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add.')
      expect(result.text).toBe('Verified directly with node test file.')
      expect(testHarness.eventsOfType('continuation_injected')).toHaveLength(0)
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user cites fenced code blocks ranges and trailing-newline lines when verifying citations, then only truly broken citations flag', async () => {
    const cwd = await createTemporaryWorkspace('mico-citations-')
    try {
      // Exactly 3 lines ending with trailing newline (split('\n').length === 4, actual lines === 3).
      await writeFile(join(cwd, 'sample.ts'), 'line1\nline2\nline3\n', 'utf8')

      const text = [
        'Valid single line: sample.ts:3 and valid range: sample.ts:1-3.',
        '```ts',
        'const fake = "nonexistent.ts:99 and sample.ts:999"',
        '```',
        '~~~',
        'also/ignored.ts:50-100',
        '~~~',
        'Off-by-one trailing newline: sample.ts:4.',
        'Broken range end: sample.ts:2-4.',
        'Inverted range: sample.ts:3-1.'
      ].join('\n')

      const broken = await findBrokenFileLineCitations(text, cwd)
      expect(broken).toEqual([
        'sample.ts:4 (file has 3 lines)',
        'sample.ts:2-4 (file has 3 lines)',
        'sample.ts:3-1 (invalid line range)'
      ])
    } finally {
      await removeTemporaryPaths()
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

  it('user calls Edit on escaping symlink when SpecCritic is active, then baseline skips unsafe read and never leaks outside file', async () => {
    const outsideDir = await createTemporaryWorkspace('mico-critic-outside-')
    await writeFile(join(outsideDir, 'top-secret.txt'), 'OUTSIDE_SECRET_LINE\n', 'utf8')

    const criticPrompts: string[] = []
    const criticProvider = createFauxChatProvider({
      responses: [
        (input) => {
          const text =
            input.messages[1]?.parts[0]?.type === 'text' ? input.messages[1].parts[0].text : ''
          criticPrompts.push(text)
          return fauxResponse('{"verdict":"PASS","gaps":[]}')
        }
      ]
    })

    const testHarness = await createTestHarness({
      files: {
        'test/app.test.mjs': "import test from 'node:test'\ntest('ok', () => {})\n"
      },
      extensions: [createSpecCriticExtension({ provider: criticProvider, preferDiff: true })],
      responses: [
        // Step 1: attempt Edit on escaping symlink -> rejected AND SpecCritic must NOT pre-read outside target.
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'target.txt', old_string: 'OUTSIDE', new_string: 'NOPE' },
            'escape-edit'
          )
        ]),
        // Step 2: remove the symlink and write a legitimate workspace file at the same relative path.
        fauxResponse([
          fauxToolCall('Bash', { command: 'rm -f target.txt' }, 'rm-link'),
          fauxToolCall(
            'Write',
            { file_path: 'target.txt', content: 'SAFE_WORKSPACE_CONTENT\n' },
            'safe-write'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/app.test.mjs' }, 'b1')]),
        fauxResponse('Finished cleanly.')
      ]
    })

    try {
      await symlink(join(outsideDir, 'top-secret.txt'), join(testHarness.cwd, 'target.txt'))
      const result = await testHarness.prompt('Update target.txt safely.')
      expect(result.text).toBe('Finished cleanly.')
      expect(testHarness.getToolTraces()[0]?.isError).toBe(true)
      expect(criticPrompts).toHaveLength(1)
      expect(criticPrompts[0]).toContain('SAFE_WORKSPACE_CONTENT')
      expect(criticPrompts[0]).not.toContain('OUTSIDE_SECRET_LINE')
    } finally {
      await testHarness.cleanup()
      await rm(outsideDir, { recursive: true, force: true })
    }
  })

  it('user aborts a turn while SpecCritic is streaming when cancellation fires, then critic aborts immediately without extension error', async () => {
    let criticAborted = false
    let criticStartedResolve = (): void => {}
    const criticStarted = new Promise<void>((resolve) => {
      criticStartedResolve = resolve
    })
    const hangingCriticProvider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async (input) => {
        criticStartedResolve()
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise((_resolve, reject) => {
                  if (input.signal.aborted) {
                    criticAborted = true
                    reject(new Error('aborted'))
                    return
                  }
                  input.signal.addEventListener(
                    'abort',
                    () => {
                      criticAborted = true
                      reject(new Error('aborted'))
                    },
                    { once: true }
                  )
                })
            }
          }
        }
      }
    }

    const extensionErrors: string[] = []
    const testHarness = await createTestHarness({
      files: {
        'src/app.mjs': 'export const ok = 1\n',
        'test/app.test.mjs': "import test from 'node:test'\ntest('ok', () => {})\n"
      },
      onExtensionError: (event) => extensionErrors.push(`${event.extensionName}:${event.hook}`),
      extensions: [
        createSpecCriticExtension({
          provider: hangingCriticProvider,
          criticTimeoutMs: 25_000
        })
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/app.mjs', old_string: 'ok = 1', new_string: 'ok = 2' },
            'valid-edit'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/app.test.mjs' }, 'b1')]),
        fauxResponse('Finished.')
      ]
    })

    try {
      const pendingTurn = testHarness.prompt('Edit app.mjs and finish.')
      await criticStarted
      testHarness.harness.abort()
      const turn = await pendingTurn

      expect(turn.aborted).toBe(true)
      expect(criticAborted).toBe(true)
      expect(extensionErrors).toEqual([])
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user runs ReasoningSandwich when using a budget-mode provider or hitting test failures, then budget mode stays passive and failures escalate', async () => {
    // 1. Budget-mode provider (isAdaptiveThinking === false) must stay passive (no mid-turn effort change).
    const budgetTest = await createTestHarness({
      files: { 'src/a.mjs': 'export const a = 1\n' },
      thinkingEffort: 'medium',
      extensions: [
        createReasoningSandwichExtension({
          provider: { isAdaptiveThinking: () => false },
          planningEffort: 'high',
          implementationEffort: 'low',
          verificationEffort: 'high'
        })
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.mjs', old_string: 'a = 1', new_string: 'a = 2' },
            'e1'
          )
        ]),
        fauxResponse('Done on budget mode.')
      ]
    })

    try {
      await budgetTest.prompt('Update a.')
      expect(budgetTest.provider.getState().requests.map((req) => req.thinkingEffort)).toEqual([
        'medium',
        'medium'
      ])
    } finally {
      await budgetTest.cleanup()
    }

    // 2. Adaptive provider escalates from low -> high after 2 consecutive verification failures.
    const escalateTest = await createTestHarness({
      files: {
        'src/a.mjs': 'export const a = 1\n',
        'test/a.test.mjs': [
          "import test from 'node:test'",
          "import assert from 'node:assert/strict'",
          "import { a } from '../src/a.mjs'",
          "test('is 3', () => assert.equal(a, 3))"
        ].join('\n')
      },
      thinkingEffort: 'medium',
      extensions: [
        createReasoningSandwichExtension({
          provider: { isAdaptiveThinking: () => true },
          planningEffort: 'high',
          implementationEffort: 'low',
          escalationEffort: 'high',
          escalateAfterVerifyFailures: 2,
          verificationEffort: 'xhigh'
        })
      ],
      responses: [
        // Step 1 (planning -> high): edit to 2
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.mjs', old_string: 'a = 1', new_string: 'a = 2' },
            'e1'
          )
        ]),
        // Step 2 (impl -> low): test fails (#1)
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/a.test.mjs' }, 'b1')]),
        // Step 3 (impl -> still low after 1 failure): test fails (#2)
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/a.test.mjs' }, 'b2')]),
        // Step 4 (escalated -> high after 2 consecutive failures!): fix to 3
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/a.mjs', old_string: 'a = 2', new_string: 'a = 3' },
            'e2'
          )
        ]),
        // Step 5 (still escalated -> high until test passes): run passing test
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/a.test.mjs' }, 'b3')]),
        // Step 6 (verified clean -> xhigh): finish
        fauxResponse('Fixed after escalation.')
      ]
    })

    try {
      const result = await escalateTest.prompt('Make a equal 3.')
      expect(result.text).toBe('Fixed after escalation.')
      expect(escalateTest.provider.getState().requests.map((req) => req.thinkingEffort)).toEqual([
        'high',
        'low',
        'low',
        'high',
        'high',
        'xhigh'
      ])
    } finally {
      await escalateTest.cleanup()
    }
  })
})
