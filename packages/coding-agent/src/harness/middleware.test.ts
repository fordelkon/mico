import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { extractFileOperations } from '../context/cut-point'
import { createBashTool } from '../tools/bash-tool'
import { createEditTool } from '../tools/edit-tool'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import {
  createEditFeedbackAndBreakerExtension,
  createFrontierHarnessExtensions,
  createLocalContextSnapshotExtension,
  createSpecCriticExtension,
  createVerificationGateExtension
} from './middleware'
import { createTestHarness } from './test-harness'
import { writeFile } from 'node:fs/promises'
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
})
