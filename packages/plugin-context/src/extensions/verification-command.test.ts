import type { BashCommandAnalyzer, BashCommandIntentResult } from '@mico/coding-agent/primitives'
import { describe, expect, it, vi } from 'vitest'

import {
  hasMaskedExitCode,
  isReadOnlyVerificationCommand,
  isVerificationInput,
  isVerificationSuiteCommand,
  type VerificationShellAnalyzer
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
    expect(isVerificationSuiteCommand('RUN_ID=first node --test test/pair.test.mjs')).toBe(true)
    expect(isVerificationSuiteCommand('node test/calc.test.mjs')).toBe(true)
    expect(isVerificationSuiteCommand('node -e "test.test.mjs"')).toBe(false)
    expect(isVerificationSuiteCommand('vitest run')).toBe(true)
    expect(isVerificationSuiteCommand('pytest -q')).toBe(true)
    expect(isVerificationSuiteCommand('cargo test')).toBe(true)
    expect(isVerificationSuiteCommand('go test ./...')).toBe(true)
    expect(isVerificationSuiteCommand('tsc --noEmit')).toBe(true)
    expect(isVerificationSuiteCommand('oxlint --deny-warnings src')).toBe(true)
    expect(isVerificationSuiteCommand('node --test --version')).toBe(false)
    expect(isVerificationSuiteCommand('echo "pnpm test"')).toBe(false)
    expect(isVerificationInput({ command: 'node --test test/a.test.mjs' })).toBe(true)
    expect(isVerificationInput({ command: 'node --test test/a.test.mjs; echo EXIT=$?' })).toBe(
      false
    )
    expect(isVerificationInput({ command: 'node --test test/a.test.mjs || true' })).toBe(false)
  })

  it('user omits or injects a shellAnalyzer when classifying commands, then missing analyzer stays fail-closed and injected analyzer delegates', () => {
    expect(isReadOnlyVerificationCommand('ls -la')).toBe(false)
    expect(isReadOnlyVerificationCommand('git status')).toBe(false)

    const plainAnalyzer: BashCommandAnalyzer = {
      classifyIntent: vi.fn<(command: string) => BashCommandIntentResult>((cmd) =>
        cmd === 'just verify' ? { intent: 'workspace_verify' } : { intent: 'standard' }
      ),
      isReadOnly: vi.fn<(command: string) => boolean>((cmd) => cmd === 'git status'),
      analyzeGitAccess: () => ({ writeScope: 'none', isRemote: false, subcommands: [] })
    }

    expect(isReadOnlyVerificationCommand('git status', plainAnalyzer)).toBe(true)
    expect(isReadOnlyVerificationCommand('rm -rf dist', plainAnalyzer)).toBe(false)
    expect(isVerificationSuiteCommand('just verify', plainAnalyzer)).toBe(true)
    expect(isVerificationInput({ command: 'just verify' }, plainAnalyzer)).toBe(true)

    const astAnalyzer: VerificationShellAnalyzer = {
      ...plainAnalyzer,
      isVerificationSuite: vi.fn<(command: string) => boolean>(() => true),
      hasMaskedExitCode: vi.fn<(command: string) => boolean>(() => true)
    }

    expect(isVerificationSuiteCommand('custom-runner', astAnalyzer)).toBe(true)
    expect(hasMaskedExitCode('custom-runner', astAnalyzer)).toBe(true)
    expect(isVerificationInput({ command: 'custom-runner' }, astAnalyzer)).toBe(false)
    expect(astAnalyzer.isVerificationSuite).toHaveBeenCalledWith('custom-runner')
    expect(astAnalyzer.hasMaskedExitCode).toHaveBeenCalledWith('custom-runner')
  })
})
