import { describe, expect, it } from 'vitest'
import { crushLogOrDiffObservation } from './log-crusher'

const SAMPLE_HANDLE = '0123456789abcdef01234567'

describe('crushLogOrDiffObservation', () => {
  it('user crushes a noisy test failure log when it exceeds budget, then passing noise collapses while causal error stack exit and handle survive', () => {
    const passingLines = Array.from(
      { length: 80 },
      (_, i) => ` ✓ src/module-${i}.test.ts > passes scenario ${i} (2ms)`
    )
    const infoLines = Array.from(
      { length: 30 },
      (_, i) => `[INFO] compiling chunk ${i} with target es2022`
    )
    const rawLog = [
      'Command exited with code 1',
      ...infoLines,
      ...passingLines,
      'FAIL src/auth/token.test.ts > refreshes expired token',
      'AssertionError: expected 401 to strictly equal 200',
      '    at Object.refreshToken (src/auth/token.ts:88:13)',
      '    at src/auth/token.test.ts:41:5',
      '',
      'Test Files  1 failed | 80 passed (81)',
      'Tests  1 failed | 80 passed (81)'
    ].join('\n')

    const maxBytes = 700
    const crushed = crushLogOrDiffObservation(rawLog, {
      toolName: 'Bash',
      handle: SAMPLE_HANDLE,
      maxBytes,
      isError: true
    })

    expect(crushed).toBeDefined()
    const output = crushed ?? ''
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(maxBytes)
    expect(output).toContain('Command exited with code 1')
    expect(output).toContain('Collapsed 80 passing and 30 info/progress lines')
    expect(output).toContain('FAIL src/auth/token.test.ts > refreshes expired token')
    expect(output).toContain('AssertionError: expected 401 to strictly equal 200')
    expect(output).toContain('at Object.refreshToken (src/auth/token.ts:88:13)')
    expect(output).toContain('Tests  1 failed | 80 passed (81)')
    expect(output).toContain(`ReadToolResult handle=${SAMPLE_HANDLE}`)

    // Every non-banner line preserved from the original log must exist verbatim in rawLog.
    for (const line of output.split('\n')) {
      if (line.startsWith('[')) continue
      expect(rawLog.includes(line)).toBe(true)
    }
  })

  it('user crushes a large unified diff when it exceeds budget, then file headers hunk headers conflicts and handle survive', () => {
    const bodyLines = Array.from(
      { length: 60 },
      (_, i) => `+export const generatedField${i} = 'value-${i}-padding-text'`
    )
    const diff = [
      'diff --git a/src/alpha.ts b/src/alpha.ts',
      '--- a/src/alpha.ts',
      '+++ b/src/alpha.ts',
      '@@ -10,4 +10,64 @@ export function alpha() {',
      '<<<<<<< HEAD',
      ...bodyLines,
      'diff --git a/src/beta.ts b/src/beta.ts',
      '--- a/src/beta.ts',
      '+++ b/src/beta.ts',
      '@@ -1,3 +1,5 @@ export function beta() {',
      '-return oldBeta()',
      '+return newBeta()'
    ].join('\n')

    const maxBytes = 640
    const crushed = crushLogOrDiffObservation(diff, {
      toolName: 'Bash',
      handle: SAMPLE_HANDLE,
      maxBytes
    })

    expect(crushed).toBeDefined()
    const output = crushed ?? ''
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(maxBytes)
    expect(output).toContain('diff --git a/src/alpha.ts b/src/alpha.ts')
    expect(output).toContain('@@ -10,4 +10,64 @@ export function alpha() {')
    expect(output).toContain('<<<<<<< HEAD')
    expect(output).toContain('diff --git a/src/beta.ts b/src/beta.ts')
    expect(output).toContain('@@ -1,3 +1,5 @@ export function beta() {')
    expect(output).toContain(`ReadToolResult handle=${SAMPLE_HANDLE}`)
  })

  it('user crushes a verbose grep listing when matches exceed budget, then file distribution summary whole lines and handle survive', () => {
    const fileAMatches = Array.from(
      { length: 40 },
      (_, i) => `src/service/auth.ts:${i + 1}:const token${i} = validateSessionToken(req)`
    )
    const fileBMatches = Array.from(
      { length: 15 },
      (_, i) => `src/service/cache.ts:${i + 1}:const cached${i} = validateSessionToken(ctx)`
    )
    const grepText = [...fileAMatches, ...fileBMatches].join('\n')

    const maxBytes = 720
    const crushed = crushLogOrDiffObservation(grepText, {
      toolName: 'Grep',
      handle: SAMPLE_HANDLE,
      maxBytes
    })

    expect(crushed).toBeDefined()
    const output = crushed ?? ''
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(maxBytes)
    expect(output).toContain('src/service/auth.ts (40)')
    expect(output).toContain('src/service/cache.ts (15)')
    expect(output).toContain(fileAMatches[0])
    expect(output).toContain(fileBMatches[0])
    expect(output).toContain(`ReadToolResult handle=${SAMPLE_HANDLE}`)
  })

  it('user passes already-fitting JSON or unstructured single-line text when calling log crusher, then undefined delegates to fallback', () => {
    expect(
      crushLogOrDiffObservation('short\nlog\nlines\nhere', {
        toolName: 'Bash',
        handle: SAMPLE_HANDLE,
        maxBytes: 512
      })
    ).toBeUndefined()

    expect(
      crushLogOrDiffObservation(
        JSON.stringify({ items: Array.from({ length: 100 }, (_, i) => i) }),
        {
          toolName: 'Read',
          handle: SAMPLE_HANDLE,
          maxBytes: 256
        }
      )
    ).toBeUndefined()

    expect(
      crushLogOrDiffObservation(`single-line-${'x'.repeat(2_000)}-end`, {
        toolName: 'Read',
        handle: SAMPLE_HANDLE,
        maxBytes: 512
      })
    ).toBeUndefined()

    expect(
      crushLogOrDiffObservation('line1\nline2\nline3\nline4\n'.repeat(40), {
        toolName: 'Bash',
        handle: SAMPLE_HANDLE,
        maxBytes: 64
      })
    ).toBeUndefined()
  })

  it('user crushes bulky RunCode command output when it exceeds budget, then causal failure and ReadToolResult handle survive', () => {
    const rawLog = [
      ...Array.from({ length: 50 }, (_, i) => ` ✓ case ${i} passed`),
      'FAIL src/run-code.test.ts > verifies worker',
      'AssertionError: expected 1 to be 2',
      'Tests  1 failed | 50 passed (51)'
    ].join('\n')
    const crushed = crushLogOrDiffObservation(rawLog, {
      toolName: 'RunCode',
      handle: SAMPLE_HANDLE,
      maxBytes: 420
    })
    expect(crushed).toBeDefined()
    expect(crushed).toContain('AssertionError: expected 1 to be 2')
    expect(crushed).toContain(`ReadToolResult handle=${SAMPLE_HANDLE}`)
  })
})
