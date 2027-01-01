import { describe, expect, it } from 'vitest'
import { analyzeShellCommand } from '../shell/analyzed-command'
import {
  buildPassedVerificationReceipt,
  analyzeVerificationCommand,
  hasSkippedTestsInOutput,
  recordExpectedChecksPass,
  type ExpectedVerificationCheck
} from './expected-checks'
import { verifyVerdictReceipt, type VerdictReceiptCheck } from './receipt'

describe('expected-checks (AST shell command analysis)', () => {
  const checks: readonly ExpectedVerificationCheck[] = [
    { name: 'pytest', commandPattern: /^pytest\b/ },
    { name: 'lint', commandPattern: 'scripts/lint.mjs' },
    { name: 'biome', commandPattern: /\bbiome\s+check\b/ }
  ]

  it.each([
    'pytest --version',
    'pytest --help',
    'pytest -v',
    'pytest -h',
    'echo "pytest --version"',
    'printf "scripts/lint.mjs"',
    '# pytest -q',
    'echo "pytest -q" | grep pytest'
  ])('user runs %s when no suite executes, then no required checks match', (command) => {
    expect(analyzeVerificationCommand(command, checks).matchedExpected).toEqual([])
  })

  it.each([
    ['pytest -k "--version"', ['pytest']],
    ['pytest -k "handles --version flag"', ['pytest']],
    ['CI=1 NODE_ENV="test" pytest -q tests/unit', ['pytest']],
    ["FOO='a b' node scripts/lint.mjs", ['lint']],
    ['cd packages/api && CI=1 pytest -q && biome check src/', ['pytest', 'biome']],
    ['set -o pipefail; pytest -q | tee test.log', ['pytest']],
    ['pytest -q && pytest tests/extra.py', ['pytest']]
  ] as const)(
    'user runs %s when expected checks are configured, then each real check matches once',
    (command, names) => {
      const { matchedExpected } = analyzeVerificationCommand(command, checks)
      expect(matchedExpected.map((check) => check.name)).toEqual(names)
    }
  )

  it.each([
    ['node --test test/a.test.mjs', false],
    ['cd pkg && node --test test/a.test.mjs', false],
    ['node --test test/a.test.mjs && biome check src/', false],
    ['node --test test/a.test.mjs && node scripts/lint.mjs', false],
    ['pytest -k "a && b"', false],
    ['node --test test/a.test.mjs # trailing comment', false],
    ['node --test test/a.test.mjs && node -e "fs.writeFileSync()"', true],
    ['node --test test/a.test.mjs && node scripts/lint.mjs && echo done', true],
    ['biome check src/ && touch dirty.txt', true]
  ] as const)(
    'user runs %s when verifying, then trailing non-verification work is %s',
    (command, trailing) => {
      expect(analyzeVerificationCommand(command, checks).hasTrailingNonVerificationSegment).toBe(
        trailing
      )
    }
  )

  it('user repeats a custom check when finishing a compound command, then it counts once and remains the final verification step', () => {
    expect(
      analyzeVerificationCommand('node scripts/lint.mjs && node scripts/lint.mjs', checks)
    ).toMatchObject({
      isVerification: true,
      matchedExpected: [checks[1]],
      hasTrailingNonVerificationSegment: false
    })
  })

  it('user runs biome verification commands when analyzing shell commands, then biome suites are recognized while no-ops are ignored', () => {
    expect(analyzeShellCommand('biome check src/').isVerificationSuite).toBe(true)
    expect(analyzeShellCommand('CI=1 biome lint .').isVerificationSuite).toBe(true)
    expect(analyzeShellCommand('biome --version').isVerificationSuite).toBe(false)
    expect(analyzeShellCommand('echo "biome check src/"').isVerificationSuite).toBe(false)
  })

  it('user records passing expected checks when tree hashes match, then receipts seal cleanly and skipped output is detected', () => {
    const passed = new Map<string, VerdictReceiptCheck>()
    const first = recordExpectedChecksPass({
      expectedChecks: checks.slice(0, 2),
      matchedExpected: [checks[0]],
      passedExpectedChecks: passed,
      priorTreeSha: null,
      currentTreeSha: 'sha-1',
      command: 'pytest -q'
    })
    expect(first).toEqual({ nextTreeSha: 'sha-1', allPassed: false })

    const second = recordExpectedChecksPass({
      expectedChecks: checks.slice(0, 2),
      matchedExpected: [checks[1]],
      passedExpectedChecks: passed,
      priorTreeSha: first.nextTreeSha,
      currentTreeSha: 'sha-1',
      command: 'node scripts/lint.mjs'
    })
    expect(second).toEqual({ nextTreeSha: 'sha-1', allPassed: true })

    const receipt = buildPassedVerificationReceipt({
      scenarioId: 'scenario-1',
      expectedChecks: checks.slice(0, 2),
      passedExpectedChecks: passed,
      lastPassingVerifyCommand: 'node scripts/lint.mjs',
      currentTreeSha: 'sha-1',
      verifiedTreeSha: 'sha-1'
    })
    expect(verifyVerdictReceipt(receipt, ['pytest', 'lint'])).toEqual({
      valid: true,
      reasons: []
    })

    expect(hasSkippedTestsInOutput('Tests  1 skipped (5)')).toBe(true)
    expect(hasSkippedTestsInOutput('Tests  5 passed (5)')).toBe(false)
  })
})
