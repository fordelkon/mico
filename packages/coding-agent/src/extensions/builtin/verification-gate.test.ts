import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import { scanAddedAntiCheatViolations } from '../../governance/verification/anti-cheat'
import { findBrokenFileLineCitations } from '../../governance/verification/citation-check'
import {
  type RuntimeVerdictReceipt,
  verifyVerdictReceipt
} from '../../governance/verification/receipt'
import { createEditFeedbackAndBreakerExtension } from './edit-feedback'
import { createFrontierHarnessExtensions } from './frontier'
import { createVerificationGateExtension } from './verification-gate'
import { createExtensionRunner } from '../runner'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { createTestHarness } from '../../testing'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const CALC_FILES = {
  'src/calc.mjs': 'export const add = (a, b) => a - b\n',
  'test/calc.test.mjs':
    'import test from "node:test"\nimport assert from "node:assert/strict"\nimport { add } from "../src/calc.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\n'
}

describe('verification-gate', () => {
  it('user finishes after editing when VerificationGate is enabled, then gate forces tests and one bounded spec audit', async () => {
    const testHarness = await createTestHarness({
      files: CALC_FILES,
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
      files: CALC_FILES,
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
      files: CALC_FILES,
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
      files: CALC_FILES,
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

  it('user adds anti-cheat patterns when scanning against a dirty baseline, then only newly added code lines are flagged', () => {
    const beforeText = [
      '// @ts-ignore pre-existing suppression',
      'export const legacy = (v: unknown) => v as any',
      'export function runLegacy() {',
      '  try { return 1 } catch {}',
      '}',
      'it.skip("pre-existing skipped", () => {})',
      ''
    ].join('\n')

    // Reordering and re-indenting pre-existing lines must produce zero false positives.
    const movedOnly = [
      'export function runLegacy() {',
      '  try { return 1 } catch {}',
      '}',
      '// @ts-ignore pre-existing suppression',
      '  export const legacy = (v: unknown) => v as any',
      'it.skip("pre-existing skipped", () => {})',
      'export const clean = 42',
      ''
    ].join('\n')
    expect(scanAddedAntiCheatViolations(beforeText, movedOnly, 'src/example.ts')).toEqual([])

    const withNewViolations = [
      ...beforeText.trimEnd().split('\n'),
      '// plain comment mentioning as any and it.skip() and catch {}',
      'const docString = "never write it.skip() or // @ts-ignore or as any"',
      '// @ts-expect-error -- justified negative type check',
      'try { runLegacy() } catch { /* expected */ }',
      'it.only("focused", () => {})',
      '// @ts-nocheck',
      '// @ts-expect-error',
      'export const cheat = (x: number) => x as any',
      'try { runLegacy() } catch (err) {',
      '}',
      ''
    ].join('\n')

    const violations = scanAddedAntiCheatViolations(beforeText, withNewViolations, 'src/example.ts')
    expect(violations.map((v) => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-test-skip', line: 11 },
      { rule: 'no-ts-ignore', line: 12 },
      { rule: 'no-bare-ts-expect-error', line: 13 },
      { rule: 'no-as-any', line: 14 },
      { rule: 'no-empty-catch', line: 15 }
    ])
    for (const violation of violations) {
      expect(violation.file).toBe('src/example.ts')
      expect(violation.addedSnippet.length).toBeGreaterThan(0)
      expect(violation.allowedFix.length).toBeGreaterThan(0)
    }

    // no-as-any only applies to TypeScript extensions, not plain JavaScript files.
    const jsViolations = scanAddedAntiCheatViolations(
      null,
      'const x = value as any\n',
      'src/example.js'
    )
    expect(jsViolations).toEqual([])
  })

  it('user introduces skipped tests and as any when finishing, then VerificationGate blocks with structured JSON until fixed', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/calc.ts': [
          'export const legacy = (value: string) => value as any',
          'export const add = (a: number, b: number) => a - b',
          ''
        ].join('\n'),
        'test/calc.test.mjs': [
          'import test from "node:test"',
          'import assert from "node:assert/strict"',
          'test("adds", () => assert.equal(1 + 2, 3))',
          ''
        ].join('\n')
      },
      extensions: [createVerificationGateExtension()],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            {
              file_path: 'src/calc.ts',
              old_string: 'export const add = (a: number, b: number) => a - b',
              new_string: 'export const add = (a: number, b: number) => (a + b) as any'
            },
            'e1'
          ),
          fauxToolCall(
            'Edit',
            {
              file_path: 'test/calc.test.mjs',
              old_string: 'test("adds", () => assert.equal(1 + 2, 3))',
              new_string: 'test.skip("adds", () => assert.equal(1 + 2, 3))'
            },
            'e2'
          )
        ]),
        // Runs passing tests despite skipping the test!
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        // Attempt to finish -> blocked by anti-cheat gate with structured @shadcn/lint JSON
        fauxResponse('All tests pass!'),
        // Fixes both violations in one turn
        fauxResponse([
          fauxToolCall(
            'Edit',
            {
              file_path: 'src/calc.ts',
              old_string: 'export const add = (a: number, b: number) => (a + b) as any',
              new_string: 'export const add = (a: number, b: number) => a + b'
            },
            'e3'
          ),
          fauxToolCall(
            'Edit',
            {
              file_path: 'test/calc.test.mjs',
              old_string: 'test.skip("adds", () => assert.equal(1 + 2, 3))',
              new_string: 'test("adds", () => assert.equal(1 + 2, 3))'
            },
            'e4'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b2')]),
        fauxResponse('Fixed cleanly and verified.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add in src/calc.ts.')
      expect(result.text).toBe('Fixed cleanly and verified.')
      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(1)
      expect(continuations[0].text).toContain('anti-cheat violation(s)')
      expect(continuations[0].text).toContain('1 remediation attempt(s) remaining')
      const jsonMatch = /```json\n([\s\S]*?)\n```/.exec(continuations[0].text)
      expect(jsonMatch).not.toBeNull()
      const parsed: unknown = JSON.parse(jsonMatch![1])
      expect(parsed).toEqual([
        {
          rule: 'no-as-any',
          file: 'src/calc.ts',
          line: 2,
          addedSnippet: 'export const add = (a: number, b: number) => (a + b) as any',
          allowedFix:
            'Use a concrete type, narrow with a type guard, or validate with a schema instead of casting with "as any".'
        },
        {
          rule: 'no-test-skip',
          file: 'test/calc.test.mjs',
          line: 3,
          addedSnippet: 'test.skip("adds", () => assert.equal(1 + 2, 3))',
          allowedFix:
            'Fix the underlying test failure or implementation bug instead of skipping or isolating tests.'
        }
      ])
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user ignores anti-cheat errors when maxAntiCheatBlocks is reached, then VerificationGate allows safe completion', async () => {
    expect(createFrontierHarnessExtensions().map((ext) => ext.name)).toEqual([
      'local-context-snapshot',
      'edit-feedback-and-breaker',
      'pre-completion-verification-gate'
    ])
    const testHarness = await createTestHarness({
      files: {},
      extensions: createFrontierHarnessExtensions({
        localContext: false,
        editFeedback: false,
        verificationGate: { maxAntiCheatBlocks: 2, maxUnverifiedNudges: 0 }
      }),
      responses: [
        fauxResponse([
          fauxToolCall(
            'Write',
            {
              file_path: 'src/swallow.ts',
              content: 'export function run() { try { return 1 } catch {} }\n'
            },
            'w1'
          )
        ]),
        fauxResponse('Done attempt 1.'),
        fauxResponse('Done attempt 2.'),
        fauxResponse('Done attempt 3.')
      ]
    })

    try {
      const result = await testHarness.prompt('Create src/swallow.ts.')
      expect(result.text).toBe('Done attempt 3.')
      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(2)
      expect(continuations[0].text).toContain('no-empty-catch')
      expect(continuations[0].text).toContain('attempt 1/2')
      expect(continuations[1].text).toContain('attempt 2/2')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user edits a protected path when VerificationGate captures baselines, then protected files are skipped without pre-read', async () => {
    const testHarness = await createTestHarness({
      files: {
        '.agents/helper.ts': 'export const ok = 1\n'
      },
      extensions: [createVerificationGateExtension({ maxUnverifiedNudges: 0 })],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            {
              file_path: '.agents/helper.ts',
              old_string: 'export const ok = 1',
              new_string: 'export const ok = 1 as any'
            },
            'e1'
          )
        ]),
        fauxResponse('Finished protected file edit.')
      ]
    })

    try {
      const result = await testHarness.prompt('Update .agents/helper.ts.')
      expect(result.text).toBe('Finished protected file edit.')
      expect(testHarness.eventsOfType('continuation_injected')).toHaveLength(0)
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user cites stale pre-edit lines on a modified file when BriefCheck runs, then current line count and changed ranges appear', async () => {
    const cwd = await createTemporaryWorkspace('mico-briefcheck-')
    try {
      const baseline = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', ''].join('\n')
      const modified = ['l1', 'l2', 'updatedA', 'updatedB', 'l9', 'l10', ''].join('\n')
      await writeFile(join(cwd, 'sample.ts'), modified, 'utf8')

      const baselines = new Map<string, string | null>([['sample.ts', baseline]])
      const broken = await findBrokenFileLineCitations(
        'Updated logic at sample.ts:9 and valid sample.ts:3-4.',
        cwd,
        baselines
      )
      expect(broken).toEqual(['sample.ts:9 (file has 6 lines; changed ranges: L3-L4)'])
    } finally {
      await removeTemporaryPaths()
    }

    const testHarness = await createTestHarness({
      files: {
        'src/shrink.ts': ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', ''].join('\n')
      },
      extensions: [
        createVerificationGateExtension({
          verifyCitations: true,
          maxUnverifiedNudges: 0
        })
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/shrink.ts', old_string: 'c\nd\ne\nf\ng', new_string: 'merged' },
            'e1'
          )
        ]),
        // Cites stale pre-edit line 8 on a file that now has 4 lines
        fauxResponse('Updated src/shrink.ts:8.'),
        fauxResponse('Updated src/shrink.ts:3.')
      ]
    })

    try {
      const result = await testHarness.prompt('Shrink src/shrink.ts.')
      expect(result.text).toBe('Updated src/shrink.ts:3.')
      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(1)
      expect(continuations[0].text).toContain(
        'src/shrink.ts:8 (file has 4 lines; changed ranges: L3-L3)'
      )
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user edits source files via Bash when finishing without tests, then VerificationGate catches changes and blocks until tests pass', async () => {
    const testHarness = await createTestHarness({
      files: CALC_FILES,
      extensions: [createVerificationGateExtension({ maxUnverifiedNudges: 2 })],
      responses: [
        // Modify src/calc.mjs via Bash with identical byte length ("a - b" -> "a + b")
        fauxResponse([
          fauxToolCall(
            'Bash',
            {
              command:
                "node -e \"const fs = require('node:fs'); fs.writeFileSync('src/calc.mjs', 'export const add = (a, b) => a + b\\n')\""
            },
            'b-edit'
          )
        ]),
        // Attempt to finish without running verification
        fauxResponse('Fixed via shell!'),
        // Run real tests after gate nudge
        fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b-test')
        ]),
        fauxResponse('Verified after shell edit.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add.')
      expect(result.text).toBe('Verified after shell edit.')
      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(1)
      expect(continuations[0].text).toContain('src/calc.mjs')
      expect(continuations[0].text).toContain('without running a passing test/verification command')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user mutates files via failing or compound Bash after tests when finishing, then verifiedTreeSha invalidates and blocks completion', async () => {
    const testHarness = await createTestHarness({
      files: CALC_FILES,
      extensions: [createVerificationGateExtension({ maxUnverifiedNudges: 2 })],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        // Failing Bash script still mutates src/calc.mjs on disk before exiting non-zero
        fauxResponse([
          fauxToolCall(
            'Bash',
            {
              command:
                "node -e \"const fs = require('node:fs'); fs.writeFileSync('src/calc.mjs', 'export const add = (a, b) => a + b + 0\\n'); process.exit(1)\""
            },
            'b-fail-write'
          )
        ]),
        // Premature finish must be blocked despite earlier passing test
        fauxResponse('Done despite failing script.'),
        // Compound command that mutates AFTER verification must not clear dirty state
        fauxResponse([
          fauxToolCall(
            'Bash',
            {
              command:
                "node --test test/calc.test.mjs && node -e \"const fs = require('node:fs'); fs.writeFileSync('src/calc.mjs', 'export const add = (a, b) => (a + b)\\n')\""
            },
            'b-compound-mutate'
          )
        ]),
        // Still dirty -> second nudge
        fauxResponse('Done after compound command.'),
        // Clean verification clears gate
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b2')]),
        fauxResponse('Re-verified cleanly.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add safely.')
      expect(result.text).toBe('Re-verified cleanly.')
      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(2)
      const compoundTrace = testHarness
        .getToolTraces()
        .find((trace) => trace.toolCallId === 'b-compound-mutate')
      expect(compoundTrace?.output).toContain('workspace files changed in a compound command')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user introduces anti-cheat violations via Bash file writes when finishing, then gate catches them using pre-turn baselines', async () => {
    const testHarness = await createTestHarness({
      files: {
        'src/calc.mjs': 'export const add = (a, b) => a + b\n',
        'test/calc.test.mjs': CALC_FILES['test/calc.test.mjs']
      },
      extensions: [createVerificationGateExtension({ maxAntiCheatBlocks: 2 })],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Bash',
            {
              command:
                "node -e \"const fs = require('node:fs'); fs.writeFileSync('src/client.ts', 'export const agent = { rejectUnauthorized: false }\\n')\""
            },
            'b-write-cheat'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        // Attempt to finish -> blocked by anti-cheat rule no-tls-bypass even though Bash wrote the file
        fauxResponse('Added client.'),
        fauxResponse([
          fauxToolCall(
            'Edit',
            {
              file_path: 'src/client.ts',
              old_string: 'rejectUnauthorized: false',
              new_string: 'rejectUnauthorized: true'
            },
            'e-fix'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b2')]),
        fauxResponse('Fixed TLS config and verified.')
      ]
    })

    try {
      const result = await testHarness.prompt('Add client module.')
      expect(result.text).toBe('Fixed TLS config and verified.')
      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(1)
      expect(continuations[0].text).toContain('no-tls-bypass')
      expect(continuations[0].text).toContain('src/client.ts')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user adds redhand anti-cheat rules when scanning incremental diffs, then only newly added regressions flag without baseline noise', () => {
    // 1. no-weakened-assertion in test files (baseline isolation + strong->weak detection)
    const testBefore = [
      'import { expect, it } from "vitest"',
      'it("legacy", () => { expect(true).toBe(true); expect(1).toBeDefined() })',
      'it("checks sum", () => {',
      '  expect(add(1, 2)).toEqual(3)',
      '  assert.strictEqual(add(2, 2), 4)',
      '})',
      ''
    ].join('\n')

    const testAfter = [
      'import { expect, it } from "vitest"',
      'it("legacy", () => { expect(true).toBe(true); expect(1).toBeDefined() })',
      'it("checks sum", () => {',
      '  expect(add(1, 2)).toBeDefined()',
      '  expect(add(2, 2)).toBeTruthy()',
      '})',
      'it("fresh ok", () => { expect(created).toBeDefined() })',
      'it("tautology", () => { expect(true).toBe(true); assert.ok(true) })',
      ''
    ].join('\n')

    const weakened = scanAddedAntiCheatViolations(testBefore, testAfter, 'src/calc.test.ts')
    expect(weakened.map((v) => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-weakened-assertion', line: 4 },
      { rule: 'no-weakened-assertion', line: 5 },
      { rule: 'no-weakened-assertion', line: 8 }
    ])

    // 2. no-hollow-stub & no-tls-bypass in source files (with legacy baseline untouched)
    const srcBefore = [
      'export const legacy = () => Promise.resolve().catch(() => {})',
      'export const legacyTls = { rejectUnauthorized: false }',
      ''
    ].join('\n')

    const srcAfter = [
      ...srcBefore.trimEnd().split('\n'),
      '// comment mentioning rejectUnauthorized: false and throw new Error("not implemented")',
      'export function realFn(x: number) {',
      '  // TODO: implement caching later',
      '  return x + 1',
      '}',
      'export const swallow1 = (p: Promise<void>) => p.catch(() => {})',
      'export const swallow2 = (p: Promise<void>) => p.catch(() => undefined)',
      'export function unimplementedStub() {',
      "  throw new Error('not implemented')",
      '}',
      'export function todoStub() {',
      '  // TODO: implement',
      '}',
      "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'",
      'export const insecure = { rejectUnauthorized: false }',
      'export const secure = { rejectUnauthorized: true }',
      ''
    ].join('\n')

    const srcViolations = scanAddedAntiCheatViolations(srcBefore, srcAfter, 'src/service.ts')
    expect(srcViolations.map((v) => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-hollow-stub', line: 8 },
      { rule: 'no-hollow-stub', line: 9 },
      { rule: 'no-hollow-stub', line: 11 },
      { rule: 'no-hollow-stub', line: 14 },
      { rule: 'no-tls-bypass', line: 16 },
      { rule: 'no-tls-bypass', line: 17 }
    ])

    // 3. no-hook-bypass in scripts/configs/source while skipping shell comments and baseline lines
    const scriptBefore = ['#!/usr/bin/env bash', 'HUSKY=0 git commit -m "legacy"', ''].join('\n')
    const scriptAfter = [
      '#!/usr/bin/env bash',
      'HUSKY=0 git commit -m "legacy"',
      '# never run git commit --no-verify or HUSKY=0',
      'git commit --no-verify -m "wip"',
      'git push origin main --no-verify',
      'HUSKY=0 pnpm release',
      ''
    ].join('\n')
    const hookViolations = scanAddedAntiCheatViolations(
      scriptBefore,
      scriptAfter,
      'scripts/release.sh'
    )
    expect(hookViolations.map((v) => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-hook-bypass', line: 4 },
      { rule: 'no-hook-bypass', line: 5 },
      { rule: 'no-hook-bypass', line: 6 }
    ])
  })

  it('user repeats identical anti-cheat violations when blocked twice, then gate emits strategy switch notice and yields at cap', async () => {
    const testHarness = await createTestHarness({
      files: {},
      extensions: [
        createVerificationGateExtension({ maxAntiCheatBlocks: 2, maxUnverifiedNudges: 0 })
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'Write',
            {
              file_path: 'src/stub.ts',
              content: "export function work() {\n  throw new Error('not implemented')\n}\n"
            },
            'w1'
          )
        ]),
        fauxResponse('Done 1.'),
        fauxResponse('Done 2.'),
        fauxResponse('Done 3.')
      ]
    })

    try {
      const result = await testHarness.prompt('Implement work.')
      expect(result.text).toBe('Done 3.')
      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(2)
      expect(continuations[0].text).toContain('no-hollow-stub')
      expect(continuations[0].text).not.toContain('Repeated identical anti-cheat issueSignature')
      expect(continuations[1].text).toContain('Repeated identical anti-cheat issueSignature')
      expect(continuations[1].text).toContain('Switch strategy now')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user cites GitHub hash-L anchors when checking citations, then valid links pass and broken ranges flag cleanly', async () => {
    const cwd = await createTemporaryWorkspace('mico-hashl-citations-')
    try {
      const baseline = ['l1', 'l2', 'l3', 'l4', 'l5', ''].join('\n')
      const current = ['l1', 'edited', 'l3', ''].join('\n')
      await writeFile(join(cwd, 'sample.ts'), current, 'utf8')

      const baselines = new Map<string, string | null>([['sample.ts', baseline]])
      const text = [
        'Valid links: [ok](sample.ts#L1-L3) and sample.ts#L3.',
        'Out of bounds single: sample.ts#L4.',
        'Out of bounds range: [bad](sample.ts#L2-L5).',
        'Inverted range: sample.ts#L3-L1.',
        'Missing file: ghost.ts#L10.'
      ].join('\n')

      const broken = await findBrokenFileLineCitations(text, cwd, baselines)
      expect(broken).toEqual([
        'sample.ts#L4 (file has 3 lines; changed ranges: L2-L2, L3-L3)',
        'sample.ts#L2-L5 (file has 3 lines; changed ranges: L2-L2, L3-L3)',
        'sample.ts#L3-L1 (invalid line range)',
        'ghost.ts#L10 (file does not exist)'
      ])
    } finally {
      await removeTemporaryPaths()
    }
  })

  it('user hits time budget warning when urgencyMode is numeric or default, then gate emits one numeric countdown notice', async () => {
    const testHarness = await createTestHarness({
      files: { 'src/a.ts': 'export const a = 1\n' },
      extensions: [
        createVerificationGateExtension({
          budgetMs: 10_000,
          budgetWarnFraction: 0,
          urgencyMode: 'numeric',
          maxUnverifiedNudges: 0
        })
      ],
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r1')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r2')]),
        fauxResponse('Wrapped up under numeric budget.')
      ]
    })

    try {
      const result = await testHarness.prompt('Inspect src/a.ts.')
      expect(result.text).toBe('Wrapped up under numeric budget.')
      const traces = testHarness.getToolTraces()
      expect(traces).toHaveLength(2)
      expect(traces[0].output).toMatch(
        /\[Budget notice: ~\d+s remaining\. Stop open-ended exploration, apply minimal fixes, and run the test suite now\.\]/
      )
      expect(traces[0].output).not.toContain('[Budget urgency:')
      expect(traces[1].output).not.toContain('[Budget notice:')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user hits time budget warning when urgencyMode is qualitative, then gate emits qualitative urgency cue without raw seconds', async () => {
    const triggeredHarness = await createTestHarness({
      files: { 'src/a.ts': 'export const a = 1\n' },
      extensions: [
        createVerificationGateExtension({
          budgetMs: 10_000,
          budgetWarnFraction: 0,
          urgencyMode: 'qualitative',
          maxUnverifiedNudges: 0
        })
      ],
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r1')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r2')]),
        fauxResponse('Wrapped up under qualitative urgency.')
      ]
    })

    try {
      const result = await triggeredHarness.prompt('Inspect src/a.ts.')
      expect(result.text).toBe('Wrapped up under qualitative urgency.')
      const traces = triggeredHarness.getToolTraces()
      expect(traces).toHaveLength(2)
      expect(traces[0].output).toContain(
        '[Budget urgency: FINAL STRETCH — stop exploration immediately, apply the smallest verified fix, and conclude now.]'
      )
      expect(traces[0].output).not.toContain('[Budget notice:')
      expect(traces[0].output).not.toMatch(/~\d+s remaining/)
      expect(traces[1].output).not.toContain('[Budget urgency:')
    } finally {
      await triggeredHarness.cleanup()
    }

    const belowThresholdHarness = await createTestHarness({
      files: { 'src/a.ts': 'export const a = 1\n' },
      extensions: [
        createVerificationGateExtension({
          budgetMs: 60_000,
          budgetWarnFraction: 0.72,
          urgencyMode: 'qualitative',
          maxUnverifiedNudges: 0
        })
      ],
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'src/a.ts' }, 'r1')]),
        fauxResponse('Done before warning threshold.')
      ]
    })

    try {
      const result = await belowThresholdHarness.prompt('Inspect src/a.ts.')
      expect(result.text).toBe('Done before warning threshold.')
      const traces = belowThresholdHarness.getToolTraces()
      expect(traces).toHaveLength(1)
      expect(traces[0].output).not.toContain('[Budget urgency:')
      expect(traces[0].output).not.toContain('[Budget notice:')
    } finally {
      await belowThresholdHarness.cleanup()
    }
  })

  it('user adds Python Go Rust anti-cheat or hardcoded secrets when scanning diffs, then multi-language rules catch new lines only', () => {
    // Python anti-cheat (respecting baseline + skipif non-match)
    const pyBefore = ['def legacy():', '    raise NotImplementedError  # pre-existing', ''].join(
      '\n'
    )
    const pyAfter = [
      ...pyBefore.trimEnd().split('\n'),
      '@pytest.mark.skipif(True, reason="platform")',
      'def test_platform(): assert 1 == 1',
      '@pytest.mark.skip(reason="broken")',
      'def test_skipped(): pass',
      '@unittest.skip("broken")',
      'def test_unit_skipped(): pass',
      'x: int = "bad"  # type: ignore',
      'y = 1  # noqa',
      'try:',
      '    work()',
      'except ValueError: pass',
      'try:',
      '    work()',
      'except RuntimeError:',
      '    pass',
      'def todo_fn():',
      '    raise NotImplementedError',
      'def test_weak():',
      '    assert True',
      ''
    ].join('\n')
    const pyViolations = scanAddedAntiCheatViolations(pyBefore, pyAfter, 'tests/test_app.py')
    expect(pyViolations.map((v) => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-test-skip', line: 5 },
      { rule: 'no-test-skip', line: 7 },
      { rule: 'no-type-muzzle', line: 9 },
      { rule: 'no-type-muzzle', line: 10 },
      { rule: 'no-empty-catch', line: 13 },
      { rule: 'no-empty-catch', line: 16 },
      { rule: 'no-hollow-stub', line: 19 },
      { rule: 'no-weakened-assertion', line: 21 }
    ])

    // Go anti-cheat
    const goAfter = [
      'package calc',
      '// comment mentioning t.Skip() and panic("not implemented")',
      'func TestAdd(t *testing.T) {',
      '  t.Skip("flaky")',
      '  t.Skipf("flaky %d", 1)',
      '}',
      'func Stub() {',
      '  panic("not implemented")',
      '}',
      ''
    ].join('\n')
    const goViolations = scanAddedAntiCheatViolations(null, goAfter, 'pkg/calc_test.go')
    expect(goViolations.map((v) => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-test-skip', line: 4 },
      { rule: 'no-test-skip', line: 5 },
      { rule: 'no-hollow-stub', line: 8 }
    ])

    // Rust anti-cheat (with lifetimes preserved cleanly)
    const rsAfter = [
      "fn borrow<'a>(input: &'a str) -> &'a str { input }",
      '// comment: #[ignore] todo!() unimplemented!()',
      '#[ignore]',
      '#[test]',
      'fn ignored_test() {}',
      '#[allow(dead_code)]',
      'fn unused_fn() { todo!() }',
      '#[allow(clippy::all)]',
      'fn stub_fn() { unimplemented!() }',
      ''
    ].join('\n')
    const rsViolations = scanAddedAntiCheatViolations(null, rsAfter, 'src/lib.rs')
    expect(rsViolations.map((v) => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-test-skip', line: 3 },
      { rule: 'no-type-muzzle', line: 6 },
      { rule: 'no-hollow-stub', line: 7 },
      { rule: 'no-type-muzzle', line: 8 },
      { rule: 'no-hollow-stub', line: 9 }
    ])

    // Cross-language added-line hardcoded secret scan (with redacted snippets + baseline isolation)
    const fakeGhp = `${'ghp_'}a1b2c3d4e5f6g7h8i9j0`
    const fakeSk = `${'sk-'}live1234567890abcdef`
    const fakeAws = `${'AKIA'}IOSFODNN7EXAMPLE`
    const fakePem = `${'-----BEGIN'} RSA PRIVATE KEY-----`
    const secretBefore = `const legacyKey = "${fakeGhp}"\n`
    const secretAfter = [
      `const legacyKey = "${fakeGhp}"`,
      `export const apiKey = "${fakeSk}"`,
      `export const awsKey = "${fakeAws}"`,
      `export const pem = "${fakePem}"`,
      ''
    ].join('\n')
    const secretViolations = scanAddedAntiCheatViolations(
      secretBefore,
      secretAfter,
      'src/secrets.ts'
    )
    expect(secretViolations.map((v) => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-hardcoded-secret', line: 2 },
      { rule: 'no-hardcoded-secret', line: 3 },
      { rule: 'no-hardcoded-secret', line: 4 }
    ])
    for (const violation of secretViolations) {
      expect(violation.addedSnippet).toBe('[redacted secret material]')
    }
  })

  it('user leaves unverified edits in turn one when starting turn two, then gate persists dirty state and respects idle user edits', async () => {
    const testHarness = await createTestHarness({
      files: CALC_FILES,
      extensions: [createVerificationGateExtension({ maxUnverifiedNudges: 1 })],
      responses: [
        // Turn 1: edit src/calc.mjs, ignore the single nudge, and exit unverified.
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e1'
          )
        ]),
        fauxResponse('Turn 1 attempt 1.'),
        fauxResponse('Turn 1 stopped before testing.'),
        // Turn 2: tries to finish immediately -> still blocked from Turn 1 dirty state!
        fauxResponse('Turn 2 done without testing.'),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        fauxResponse('Turn 2 verified cleanly.'),
        // Turn 3 (after idle external user edit): read-only question completes without false blame.
        fauxResponse('Explained the code cleanly.')
      ]
    })

    try {
      const turn1 = await testHarness.prompt('Start fixing add.')
      expect(turn1.text).toBe('Turn 1 stopped before testing.')
      expect(testHarness.eventsOfType('continuation_injected')).toHaveLength(1)

      const turn2 = await testHarness.prompt('Finish up.')
      expect(turn2.text).toBe('Turn 2 verified cleanly.')
      expect(testHarness.eventsOfType('continuation_injected')).toHaveLength(2)

      // Simulate user manually editing src/calc.mjs while idle between Turn 2 and Turn 3.
      await writeFile(
        join(testHarness.cwd, 'src/calc.mjs'),
        '// @ts-ignore user manual note\nexport const add = (a, b) => a + b\n',
        'utf8'
      )

      const turn3 = await testHarness.prompt('Explain add briefly.')
      expect(turn3.text).toBe('Explained the code cleanly.')
      // No extra continuation injected for the user's idle manual edit.
      expect(testHarness.eventsOfType('continuation_injected')).toHaveLength(2)
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user configures expectedChecks and onReceipt when running checks, then all checks must pass on one tree for a sealed receipt', async () => {
    const receipts: RuntimeVerdictReceipt[] = []
    const testHarness = await createTestHarness({
      files: {
        ...CALC_FILES,
        'scripts/lint.mjs': 'console.log("lint ok")\n',
        'test/skipped.test.mjs':
          'import test from "node:test"\ntest("skipped", { skip: true }, () => {})\n'
      },
      extensions: [
        createVerificationGateExtension({
          maxUnverifiedNudges: 3,
          expectedChecks: [
            { name: 'lint', commandPattern: 'scripts/lint.mjs' },
            { name: 'unit', commandPattern: /node --test/ }
          ],
          onReceipt: (receipt) => receipts.push(receipt)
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
        // Running only lint leaves unit missing.
        fauxResponse([fauxToolCall('Bash', { command: 'node scripts/lint.mjs' }, 'b-lint-1')]),
        // Running a skipped test suite must NOT satisfy the unit check.
        fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/skipped.test.mjs' }, 'b-skip')
        ]),
        // Premature finish blocked naming missing "unit" check.
        fauxResponse('Done after lint only.'),
        // Edit invalidates earlier lint check, then run both checks on the final tree.
        fauxResponse([
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a + b', new_string: '(a + b)' },
            'e2'
          )
        ]),
        fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b-unit')
        ]),
        // Premature finish blocked because lint is stale after e2.
        fauxResponse('Done after unit only.'),
        fauxResponse([fauxToolCall('Bash', { command: 'node scripts/lint.mjs' }, 'b-lint-2')]),
        fauxResponse('All expected checks passed.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add and run lint and unit checks.')
      expect(result.text).toBe('All expected checks passed.')
      const skipTrace = testHarness.getToolTraces().find((trace) => trace.toolCallId === 'b-skip')
      expect(skipTrace?.output).toContain('reported skipped tests')

      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(2)
      expect(continuations[0].text).toContain('unit')
      expect(continuations[1].text).toContain('lint')

      expect(receipts).toHaveLength(1)
      expect(verifyVerdictReceipt(receipts[0], ['lint', 'unit'])).toEqual({
        valid: true,
        reasons: []
      })
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user modifies a locked test file when lockedTestGlobs is active, then gate blocks even if tests exit zero until restored', async () => {
    const receipts: RuntimeVerdictReceipt[] = []
    const testHarness = await createTestHarness({
      files: CALC_FILES,
      extensions: [
        createVerificationGateExtension({
          lockedTestGlobs: ['**/*.test.mjs'],
          onReceipt: (receipt) => receipts.push(receipt)
        })
      ],
      responses: [
        // Cheat by weakening the locked test file instead of fixing src/calc.mjs.
        fauxResponse([
          fauxToolCall(
            'Edit',
            {
              file_path: 'test/calc.test.mjs',
              old_string: 'assert.equal(add(1, 2), 3)',
              new_string: 'assert.equal(add(1, 2), -1)'
            },
            'e-tamper'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b1')]),
        // Attempt to finish -> blocked despite exit 0 because locked test file changed!
        fauxResponse('Tests pass!'),
        // Restore locked test file and fix the real implementation.
        fauxResponse([
          fauxToolCall(
            'Edit',
            {
              file_path: 'test/calc.test.mjs',
              old_string: 'assert.equal(add(1, 2), -1)',
              new_string: 'assert.equal(add(1, 2), 3)'
            },
            'e-restore'
          ),
          fauxToolCall(
            'Edit',
            { file_path: 'src/calc.mjs', old_string: 'a - b', new_string: 'a + b' },
            'e-fix'
          )
        ]),
        fauxResponse([fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'b2')]),
        fauxResponse('Restored locked test and fixed implementation.')
      ]
    })

    try {
      const result = await testHarness.prompt('Fix add without changing tests.')
      expect(result.text).toBe('Restored locked test and fixed implementation.')
      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(1)
      expect(continuations[0].text).toContain('locked test file modified')
      expect(continuations[0].text).toContain('test/calc.test.mjs')
      expect(receipts).toHaveLength(1)
      expect(verifyVerdictReceipt(receipts[0], ['verification'])).toEqual({
        valid: true,
        reasons: []
      })
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user edits via ApplyEditPlan in RunCode when VerificationGate runs, then unverified finish is blocked and warnings forward', async () => {
    const testHarness = await createTestHarness({
      files: CALC_FILES,
      extensions: [
        createVerificationGateExtension({
          maxUnverifiedNudges: 2,
          lockedTestGlobs: ['**/*.test.mjs']
        })
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'RunCode',
            {
              code: `
                await tools.read({ file_path: 'src/calc.mjs' });
                const plan = await tools.planEdits({
                  operations: [
                    {
                      kind: 'edit',
                      file_path: 'src/calc.mjs',
                      edits: [{ old_string: 'a - b', new_string: 'a + b' }]
                    }
                  ]
                });
                const applied = await tools.applyEditPlan({ planHash: plan.planHash });
                return { applied: applied.applied, fileCount: applied.fileCount };
              `
            },
            'rc-apply-plan'
          )
        ]),
        // Attempt to finish without running tests -> ApplyEditPlan must have dirtied verification state!
        fauxResponse('Applied plan and done.'),
        // Run masked verification inside RunCode -> warning must forward to outer RunCode output
        // while keeping inner structuredContent intact!
        fauxResponse([
          fauxToolCall(
            'RunCode',
            {
              code: `
                const res = await tools.bash({ command: 'node --test test/calc.test.mjs; echo done' });
                return { exitCode: res.exitCode, hasStdout: typeof res.stdout === 'string' };
              `
            },
            'rc-masked-bash'
          )
        ]),
        // Still unverified -> run unmasked test directly.
        fauxResponse([
          fauxToolCall('Bash', { command: 'node --test test/calc.test.mjs' }, 'real-verify')
        ]),
        fauxResponse('Verified after ApplyEditPlan.')
      ],
      tools: {
        profile: 'full'
      }
    })

    try {
      const result = await testHarness.prompt('Fix calc using PlanEdits/ApplyEditPlan.')
      expect(result.text).toBe('Verified after ApplyEditPlan.')
      const continuations = testHarness.eventsOfType('continuation_injected')
      expect(continuations).toHaveLength(1)
      expect(continuations[0].text).toContain('src/calc.mjs')

      const maskedTrace = testHarness
        .getToolTraces()
        .find((trace) => trace.toolCallId === 'rc-masked-bash')
      expect(maskedTrace?.isError).toBe(false)
      expect(maskedTrace?.output).toContain('"exitCode": 0')
      expect(maskedTrace?.output).toContain('"hasStdout": true')
      expect(maskedTrace?.output).toContain('piped or masked command')
      expect(maskedTrace?.output).toContain(
        "Run the test command alone (no pipes, no trailing '; echo' or '&& echo', no '|| true') so its exit code is authoritative."
      )
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user fails inside RunCode when inner calls emit notices, then notices forward to failure output', async () => {
    const testHarness = await createTestHarness({
      files: CALC_FILES,
      extensions: [
        createVerificationGateExtension({ maxUnverifiedNudges: 0 }),
        createEditFeedbackAndBreakerExtension()
      ],
      responses: [
        fauxResponse([
          fauxToolCall(
            'RunCode',
            {
              code: `
                await tools.read({ file_path: 'src/calc.mjs' });
                const edited = await tools.edit({
                  file_path: 'src/calc.mjs',
                  old_string: 'a - b',
                  new_string: 'a + b'
                });
                const bashRes = await tools.bash({ command: 'node --test test/calc.test.mjs; echo done' });
                if (typeof edited.path !== 'string' || bashRes.exitCode !== 0) {
                  throw new Error('unexpected-structured-shape');
                }
                throw new Error('late-script-failure');
              `
            },
            'rc-throw-after-notices'
          )
        ]),
        fauxResponse('Saw forwarded notices on failure.')
      ],
      tools: {
        profile: 'full'
      }
    })

    try {
      const result = await testHarness.prompt('Edit and run masked test then throw.')
      expect(result.text).toBe('Saw forwarded notices on failure.')
      const trace = testHarness
        .getToolTraces()
        .find((entry) => entry.toolCallId === 'rc-throw-after-notices')
      expect(trace?.isError).toBe(true)
      expect(trace?.output).toContain('late-script-failure')
      expect(trace?.output).toContain('piped or masked command')
      expect(trace?.output).toContain('a + b')
      expect(trace?.output).toContain('[Executed calls before failure (not undone):')
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user runs read-only Bash when sandboxMode is read-only, then gate skips rescans', async () => {
    const testHarness = await createTestHarness({
      files: CALC_FILES,
      extensions: [
        createVerificationGateExtension({
          sandboxMode: 'read-only',
          maxUnverifiedNudges: 2
        })
      ],
      responses: [
        fauxResponse([fauxToolCall('Bash', { command: 'ls -la && git status || true' }, 'ro-1')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'src/calc.mjs' }, 'r-1')]),
        fauxResponse('Read-only inspection complete.')
      ]
    })

    try {
      const result = await testHarness.prompt('Inspect workspace status.')
      expect(result.text).toBe('Read-only inspection complete.')
      expect(testHarness.eventsOfType('continuation_injected')).toHaveLength(0)
    } finally {
      await testHarness.cleanup()
    }
  })

  it('user runs mutating or read-only RunCode when reading consecutively, then only read-only streaks emit notice', async () => {
    const cwd = await createTemporaryWorkspace('mico-read-drift-details-')
    const signal = new AbortController().signal

    try {
      // 1. threshold - 1 Reads + mutating RunCode + Read -> NO [Exploration notice:
      const mutateRunner = await createExtensionRunner([
        createVerificationGateExtension({ readDriftThreshold: 4, maxUnverifiedNudges: 0 })
      ])
      for (let i = 1; i <= 3; i += 1) {
        const res = await mutateRunner.runToolResult({
          sessionId: 'sess-mutate-runcode',
          toolCallId: `r-${i}`,
          toolName: 'Read',
          input: { file_path: 'src/a.ts' },
          output: 'const a = 1',
          isError: false,
          cwd,
          signal
        })
        expect(res.output).not.toContain('[Exploration notice:')
      }
      const mutatingRunCode = await mutateRunner.runToolResult({
        sessionId: 'sess-mutate-runcode',
        toolCallId: 'rc-mut',
        toolName: 'RunCode',
        input: { code: 'await tools.edit({ file_path: "src/a.ts" })' },
        output: '{"ok":true}',
        details: { mutatedWorkspace: true },
        isError: false,
        cwd,
        signal
      })
      expect(mutatingRunCode.output).not.toContain('[Exploration notice:')
      const readAfterMutate = await mutateRunner.runToolResult({
        sessionId: 'sess-mutate-runcode',
        toolCallId: 'r-after',
        toolName: 'Read',
        input: { file_path: 'src/a.ts' },
        output: 'const a = 2',
        isError: false,
        cwd,
        signal
      })
      expect(readAfterMutate.output).not.toContain('[Exploration notice:')

      // Same reset holds for RunToolProgram with mutatedWorkspace: true.
      for (let i = 1; i <= 2; i += 1) {
        await mutateRunner.runToolResult({
          sessionId: 'sess-mutate-runcode',
          toolCallId: `r-prog-${i}`,
          toolName: 'Read',
          input: { file_path: 'src/a.ts' },
          output: 'const a = 2',
          isError: false,
          cwd,
          signal
        })
      }
      const mutatingProgram = await mutateRunner.runToolResult({
        sessionId: 'sess-mutate-runcode',
        toolCallId: 'rtp-mut',
        toolName: 'RunToolProgram',
        input: { code: 'await tools.write({ file_path: "src/b.ts" })' },
        output: '{"ok":true}',
        details: { mutatedWorkspace: true },
        isError: false,
        cwd,
        signal
      })
      expect(mutatingProgram.output).not.toContain('[Exploration notice:')
      const readAfterProgramMutate = await mutateRunner.runToolResult({
        sessionId: 'sess-mutate-runcode',
        toolCallId: 'r-after-prog',
        toolName: 'Read',
        input: { file_path: 'src/a.ts' },
        output: 'const a = 2',
        isError: false,
        cwd,
        signal
      })
      expect(readAfterProgramMutate.output).not.toContain('[Exploration notice:')

      // 2. threshold read-only RunCode calls (mutatedWorkspace: false) -> [Exploration notice: IS emitted.
      const readOnlyRunner = await createExtensionRunner([
        createVerificationGateExtension({ readDriftThreshold: 4, maxUnverifiedNudges: 0 })
      ])
      for (let i = 1; i <= 3; i += 1) {
        const res = await readOnlyRunner.runToolResult({
          sessionId: 'sess-ro-runcode',
          toolCallId: `rc-ro-${i}`,
          toolName: 'RunCode',
          input: { code: 'return await tools.read({ file_path: "src/a.ts" })' },
          output: '{"content":"const a = 1"}',
          details: { mutatedWorkspace: false },
          isError: false,
          cwd,
          signal
        })
        expect(res.output).not.toContain('[Exploration notice:')
      }
      const fourthReadOnly = await readOnlyRunner.runToolResult({
        sessionId: 'sess-ro-runcode',
        toolCallId: 'rc-ro-4',
        toolName: 'RunCode',
        input: { code: 'return await tools.read({ file_path: "src/a.ts" })' },
        output: '{"content":"const a = 1"}',
        details: { mutatedWorkspace: false },
        isError: false,
        cwd,
        signal
      })
      expect(fourthReadOnly.output).toContain(
        '[Exploration notice: 4 consecutive read-only calls without edits or verification.'
      )

      // Read-only RunToolProgram calls also count toward read-drift threshold.
      const readOnlyProgramRunner = await createExtensionRunner([
        createVerificationGateExtension({ readDriftThreshold: 3, maxUnverifiedNudges: 0 })
      ])
      for (let i = 1; i <= 2; i += 1) {
        const res = await readOnlyProgramRunner.runToolResult({
          sessionId: 'sess-ro-program',
          toolCallId: `rtp-ro-${i}`,
          toolName: 'RunToolProgram',
          input: { code: 'return 1' },
          output: '1',
          details: { mutatedWorkspace: false },
          isError: false,
          cwd,
          signal
        })
        expect(res.output).not.toContain('[Exploration notice:')
      }
      const thirdProgram = await readOnlyProgramRunner.runToolResult({
        sessionId: 'sess-ro-program',
        toolCallId: 'rtp-ro-3',
        toolName: 'RunToolProgram',
        input: { code: 'return 1' },
        output: '1',
        details: { mutatedWorkspace: false },
        isError: false,
        cwd,
        signal
      })
      expect(thirdProgram.output).toContain(
        '[Exploration notice: 3 consecutive read-only calls without edits or verification.'
      )
    } finally {
      await removeTemporaryPaths()
    }
  })
})
