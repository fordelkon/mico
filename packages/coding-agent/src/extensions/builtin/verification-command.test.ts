import { describe, expect, it } from 'vitest'

import {
  hasMaskedExitCode,
  isVerificationInput,
  isVerificationSuiteCommand
} from './verification-command'

describe('verification-command', () => {
  it('user passes exit-code-masking shell forms when verifying, then hasMaskedExitCode flags every masking pattern', () => {
    expect(hasMaskedExitCode('node --test test/a.test.mjs; echo done')).toBe(true)
    expect(hasMaskedExitCode('node --test test/a.test.mjs\necho done')).toBe(true)
    expect(hasMaskedExitCode('node --test test/a.test.mjs || true')).toBe(true)
    expect(hasMaskedExitCode('node --test test/a.test.mjs || :')).toBe(true)
    expect(hasMaskedExitCode('node --test test/a.test.mjs || echo failed')).toBe(true)
    expect(hasMaskedExitCode('node --test test/a.test.mjs; exit 0')).toBe(true)
    expect(hasMaskedExitCode('node --test test/a.test.mjs | tail -n 20')).toBe(true)
    expect(hasMaskedExitCode('set +e; node --test test/a.test.mjs')).toBe(true)
    expect(hasMaskedExitCode('set +o errexit; pnpm test')).toBe(true)
  })

  it('user runs direct or pipefail-guarded verification commands when testing, then hasMaskedExitCode stays false', () => {
    expect(hasMaskedExitCode('node --test test/a.test.mjs')).toBe(false)
    expect(hasMaskedExitCode('pnpm test')).toBe(false)
    expect(hasMaskedExitCode('set -o pipefail; node --test test/a.test.mjs | cat')).toBe(false)
    expect(hasMaskedExitCode('node --test --test-name-pattern "a|b" test/a.test.mjs')).toBe(false)
    expect(hasMaskedExitCode("node --test --test-name-pattern 'a || true' test/a.test.mjs")).toBe(
      false
    )
  })

  it('user submits verification vs no-op inputs when checking isVerificationInput, then only real unmasked suites qualify', () => {
    expect(isVerificationSuiteCommand('node --test test/a.test.mjs')).toBe(true)
    expect(isVerificationSuiteCommand('node --test --version')).toBe(false)
    expect(isVerificationSuiteCommand('echo "pnpm test"')).toBe(false)
    expect(isVerificationInput({ command: 'node --test test/a.test.mjs' })).toBe(true)
    expect(isVerificationInput({ command: 'node --test test/a.test.mjs; echo EXIT=$?' })).toBe(
      false
    )
    expect(isVerificationInput({ command: 'node --test test/a.test.mjs || true' })).toBe(false)
  })
})
