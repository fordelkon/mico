import { analyzeShellCommand } from '../shell/analyzed-command'
import {
  isAnalyzedVerificationSimpleCommand,
  isVerificationCandidateSimpleCommand
} from '../shell/analysis/verification'
import {
  buildVerdictReceipt,
  type RuntimeVerdictReceipt,
  type VerdictReceiptCheck
} from './receipt'

export interface ExpectedVerificationCheck {
  readonly name: string
  readonly commandPattern: RegExp | string
}

const SKIPPED_TEST_OUTPUT_PATTERNS: readonly RegExp[] = [
  /^#\s+skipped\s+[1-9]\d*\s*$/m,
  /^(?:ok|not ok)\b[^\n]*#\s*SKIP\b/im,
  /[ℹi]\s+skipped\s+[1-9]\d*\b/i,
  /\b(?:Tests|Test Files)\s+[^\n]*\b[1-9]\d*\s+skipped\b/i,
  /\b[1-9]\d*\s+skipped\b[^\n]*\bin\s+\d/i,
  /={3,}[^\n]*\b[1-9]\d*\s+skipped\b[^\n]*={3,}/i,
  /^\s*---\s+SKIP:/m,
  /\btest result:[^\n]*\b[1-9]\d*\s+ignored\b/i
]

function matchesCommandPattern(segment: string, pattern: RegExp | string): boolean {
  if (pattern instanceof RegExp) {
    if (!pattern.global && !pattern.sticky) return pattern.test(segment)
    const stateless = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
    return stateless.test(segment)
  }
  return segment.includes(pattern)
}

/** A repeated required check still counts as verification in the last pipeline. */
export function analyzeVerificationCommand(
  command: string,
  expectedChecks: readonly ExpectedVerificationCheck[]
) {
  const { program, isVerificationSuite, isReadOnly, hasMaskedExitCode } =
    analyzeShellCommand(command)
  const lastPipeline = program.pipelines.at(-1)
  const matched = new Map<string, ExpectedVerificationCheck>()
  let endsWithCheck = false
  if (expectedChecks.length > 0) {
    for (const pipeline of program.pipelines) {
      for (const cmd of pipeline.commands) {
        if (!isVerificationCandidateSimpleCommand(cmd)) continue
        const normalized = cmd.words
          .map((word) => word.value)
          .join(' ')
          .trim()
        const raw = cmd.words
          .map((word) => word.raw)
          .join(' ')
          .trim()
        for (const check of expectedChecks) {
          if (
            matchesCommandPattern(normalized, check.commandPattern) ||
            (raw !== normalized && matchesCommandPattern(raw, check.commandPattern))
          ) {
            if (!matched.has(check.name)) matched.set(check.name, check)
            if (pipeline === lastPipeline) endsWithCheck = true
          }
        }
      }
    }
  }
  const isVerification = isVerificationSuite || matched.size > 0
  return {
    isReadOnly,
    hasMaskedExitCode,
    isVerification,
    matchedExpected: [...matched.values()],
    hasTrailingNonVerificationSegment:
      isVerification &&
      program.pipelines.length > 1 &&
      !endsWithCheck &&
      !lastPipeline?.commands.some(isAnalyzedVerificationSimpleCommand)
  }
}

export function hasSkippedTestsInOutput(output: string): boolean {
  if (!output) return false
  return SKIPPED_TEST_OUTPUT_PATTERNS.some((pattern) => pattern.test(output))
}

export interface BuildPassedVerificationReceiptInput {
  readonly scenarioId: string
  readonly expectedChecks: readonly ExpectedVerificationCheck[]
  readonly passedExpectedChecks: ReadonlyMap<string, VerdictReceiptCheck>
  readonly lastPassingVerifyCommand: string | null
  readonly currentTreeSha: string
  readonly verifiedTreeSha: string
}

export function buildPassedVerificationReceipt(
  input: BuildPassedVerificationReceiptInput
): RuntimeVerdictReceipt {
  const hasExpectedChecks = input.expectedChecks.length > 0
  const requiredCheckNames = hasExpectedChecks
    ? input.expectedChecks.map((check) => check.name)
    : ['verification']
  const observedChecks: VerdictReceiptCheck[] = hasExpectedChecks
    ? input.expectedChecks.map(
        (check) =>
          input.passedExpectedChecks.get(check.name) ?? {
            name: check.name,
            status: 'missing'
          }
      )
    : [
        input.lastPassingVerifyCommand !== null
          ? {
              name: 'verification',
              status: 'pass',
              command: input.lastPassingVerifyCommand,
              exitCode: 0
            }
          : { name: 'verification', status: 'pass', exitCode: 0 }
      ]
  return buildVerdictReceipt({
    scenarioId: input.scenarioId,
    verdict: 'PASS',
    claimedTreeSha: input.currentTreeSha,
    testedTreeSha: input.verifiedTreeSha,
    requiredChecks: requiredCheckNames,
    observedChecks,
    tamperedFiles: [],
    strayFiles: []
  })
}

export function listMissingExpectedCheckNames(
  expectedChecks: readonly ExpectedVerificationCheck[],
  passedExpectedChecks: ReadonlyMap<string, VerdictReceiptCheck>
): string[] {
  return expectedChecks
    .filter((check) => passedExpectedChecks.get(check.name)?.status !== 'pass')
    .map((check) => check.name)
}

export interface RecordExpectedChecksPassInput {
  readonly expectedChecks: readonly ExpectedVerificationCheck[]
  readonly matchedExpected: readonly ExpectedVerificationCheck[]
  readonly passedExpectedChecks: Map<string, VerdictReceiptCheck>
  readonly priorTreeSha: string | null
  readonly currentTreeSha: string | null
  readonly command: string
}

export interface RecordExpectedChecksPassResult {
  readonly nextTreeSha: string | null
  readonly allPassed: boolean
}

export function recordExpectedChecksPass(
  input: RecordExpectedChecksPassInput
): RecordExpectedChecksPassResult {
  if (input.priorTreeSha !== input.currentTreeSha) {
    input.passedExpectedChecks.clear()
  }
  for (const check of input.matchedExpected) {
    input.passedExpectedChecks.set(check.name, {
      name: check.name,
      status: 'pass',
      command: input.command,
      exitCode: 0
    })
  }
  return {
    nextTreeSha: input.currentTreeSha,
    allPassed:
      listMissingExpectedCheckNames(input.expectedChecks, input.passedExpectedChecks).length === 0
  }
}
