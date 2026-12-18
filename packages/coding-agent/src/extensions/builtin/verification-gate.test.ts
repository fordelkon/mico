import { fauxResponse, fauxToolCall } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tools/test-helpers'
import { createVerificationGateExtension, findBrokenFileLineCitations } from './index'
import { createTestHarness } from '../../harness/test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

describe('verification-gate', () => {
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
})
