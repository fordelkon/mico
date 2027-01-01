import { describe, expect, it } from 'vitest'
import { analyzeShellCommand } from '../shell/analyzed-command'
import {
  buildPassedVerificationReceipt,
  findMatchingExpectedChecks,
  hasSkippedTestsInOutput,
  hasTrailingNonVerificationSegment,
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

  it('user passes quoted vs unquoted no-op flags when matching expected checks, then only unquoted no-op flags are rejected', () => {
    expect(findMatchingExpectedChecks('pytest --version', checks)).toEqual([])
    expect(findMatchingExpectedChecks('pytest --help', checks)).toEqual([])
    expect(findMatchingExpectedChecks('pytest -v', checks)).toEqual([])
    expect(findMatchingExpectedChecks('pytest -h', checks)).toEqual([])
    expect(findMatchingExpectedChecks('echo "pytest --version"', checks)).toEqual([])
    expect(findMatchingExpectedChecks('printf "scripts/lint.mjs"', checks)).toEqual([])
    expect(findMatchingExpectedChecks('# pytest -q', checks)).toEqual([])

    expect(
      findMatchingExpectedChecks('pytest -k "--version"', checks).map((check) => check.name)
    ).toEqual(['pytest'])
    expect(
      findMatchingExpectedChecks('pytest -k "handles --version flag"', checks).map(
        (check) => check.name
      )
    ).toEqual(['pytest'])
  })

  it('user prefixes checks with environment assignments when running verification, then leading env vars are stripped via AST', () => {
    expect(
      findMatchingExpectedChecks('CI=1 NODE_ENV="test" pytest -q tests/unit', checks).map(
        (check) => check.name
      )
    ).toEqual(['pytest'])
    expect(
      findMatchingExpectedChecks("FOO='a b' node scripts/lint.mjs", checks).map(
        (check) => check.name
      )
    ).toEqual(['lint'])
  })

  it('user chains or pipes commands when running checks, then every real verification stage matches without false positives from echo or grep', () => {
    expect(
      findMatchingExpectedChecks(
        'cd packages/api && CI=1 pytest -q && biome check src/',
        checks
      ).map((check) => check.name)
    ).toEqual(['pytest', 'biome'])
    expect(
      findMatchingExpectedChecks('set -o pipefail; pytest -q | tee test.log', checks).map(
        (check) => check.name
      )
    ).toEqual(['pytest'])
    expect(findMatchingExpectedChecks('echo "pytest -q" | grep pytest', checks)).toEqual([])
    expect(
      findMatchingExpectedChecks('pytest -q && pytest tests/extra.py', checks).map(
        (check) => check.name
      )
    ).toEqual(['pytest'])
  })

  it('user runs compound commands when trailing non-verification segments exist or are absent, then trailing mutations are detected accurately', () => {
    expect(hasTrailingNonVerificationSegment('node --test test/a.test.mjs', checks)).toBe(false)
    expect(hasTrailingNonVerificationSegment('cd pkg && node --test test/a.test.mjs', checks)).toBe(
      false
    )
    expect(
      hasTrailingNonVerificationSegment('node --test test/a.test.mjs && biome check src/', checks)
    ).toBe(false)
    expect(
      hasTrailingNonVerificationSegment(
        'node --test test/a.test.mjs && node scripts/lint.mjs',
        checks
      )
    ).toBe(false)
    expect(hasTrailingNonVerificationSegment('pytest -k "a && b"', checks)).toBe(false)
    expect(
      hasTrailingNonVerificationSegment('node --test test/a.test.mjs # trailing comment', checks)
    ).toBe(false)

    expect(
      hasTrailingNonVerificationSegment(
        'node --test test/a.test.mjs && node -e "fs.writeFileSync()"',
        checks
      )
    ).toBe(true)
    expect(
      hasTrailingNonVerificationSegment(
        'node --test test/a.test.mjs && node scripts/lint.mjs && echo done',
        checks
      )
    ).toBe(true)
    expect(hasTrailingNonVerificationSegment('biome check src/ && touch dirty.txt', checks)).toBe(
      true
    )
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
