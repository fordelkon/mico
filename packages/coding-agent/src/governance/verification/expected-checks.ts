import {
  analyzeShellCommand,
  isAnalyzedVerificationSimpleCommand,
  isVerificationCandidateSimpleCommand
} from '../shell/analyzed-command'
import type { ShellSimpleCommand } from '../shell/types'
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
    const stateless = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
    return stateless.test(segment)
  }
  return segment.includes(pattern)
}

function formatSimpleCommandRaw(cmd: ShellSimpleCommand): string {
  return cmd.words
    .map((word) => word.raw)
    .join(' ')
    .trim()
}

function findMatchingExpectedChecksForCommand(
  cmd: ShellSimpleCommand,
  expectedChecks: readonly ExpectedVerificationCheck[],
  seen?: Set<string>
): ExpectedVerificationCheck[] {
  if (expectedChecks.length === 0 || !isVerificationCandidateSimpleCommand(cmd)) return []
  const normalizedText = cmd.words
    .map((word) => word.value)
    .join(' ')
    .trim()
  const rawText = formatSimpleCommandRaw(cmd)
  const matched: ExpectedVerificationCheck[] = []
  for (const check of expectedChecks) {
    if (seen?.has(check.name)) continue
    if (
      matchesCommandPattern(normalizedText, check.commandPattern) ||
      (rawText !== normalizedText && matchesCommandPattern(rawText, check.commandPattern))
    ) {
      seen?.add(check.name)
      matched.push(check)
    }
  }
  return matched
}

export function findMatchingExpectedChecks(
  command: string,
  expectedChecks: readonly ExpectedVerificationCheck[]
): ExpectedVerificationCheck[] {
  if (expectedChecks.length === 0 || !command.trim()) return []
  const { program } = analyzeShellCommand(command)
  const matched: ExpectedVerificationCheck[] = []
  const seen = new Set<string>()
  for (const pipeline of program.pipelines) {
    for (const cmd of pipeline.commands) {
      matched.push(...findMatchingExpectedChecksForCommand(cmd, expectedChecks, seen))
    }
  }
  return matched
}

export function hasSkippedTestsInOutput(output: string): boolean {
  if (!output) return false
  return SKIPPED_TEST_OUTPUT_PATTERNS.some((pattern) => pattern.test(output))
}

export function hasTrailingNonVerificationSegment(
  command: string,
  expectedChecks: readonly ExpectedVerificationCheck[] = [],
  isVerificationCommand?: (segment: string) => boolean
): boolean {
  const { program } = analyzeShellCommand(command)
  if (program.pipelines.length <= 1) return false
  let lastVerifyIndex = -1
  for (let i = 0; i < program.pipelines.length; i += 1) {
    const pipeline = program.pipelines[i]
    const isVerifyPipeline = pipeline.commands.some((cmd) => {
      if (isVerificationCommand !== undefined) {
        const segment = formatSimpleCommandRaw(cmd)
        if (segment.length > 0 && isVerificationCommand(segment)) return true
      } else if (isAnalyzedVerificationSimpleCommand(cmd)) {
        return true
      }
      return findMatchingExpectedChecksForCommand(cmd, expectedChecks).length > 0
    })
    if (isVerifyPipeline) {
      lastVerifyIndex = i
    }
  }
  return lastVerifyIndex !== -1 && lastVerifyIndex < program.pipelines.length - 1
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
