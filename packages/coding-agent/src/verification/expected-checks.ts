import {
  buildVerdictReceipt,
  type RuntimeVerdictReceipt,
  type VerdictReceiptCheck
} from './receipt'

export interface ExpectedVerificationCheck {
  readonly name: string
  readonly commandPattern: RegExp | string
}

const NON_VERIFY_LEADING_SEGMENT_RE =
  /^(?:echo|printf|true|false|:|which|type|command|cat|head|tail|grep|rg|ls|wc|stat|file|#)\b/i
const NOOP_VERIFY_SEGMENT_FLAG_RE = /(?:^|\s)(?:--version|--help|-v|-h)(?=$|\s)/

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

export function splitTopLevelCommandChain(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      current += ch
      escaped = true
      continue
    }
    if (quote !== null) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === ';' || ch === '\n') {
      segments.push(current)
      current = ''
      continue
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      segments.push(current)
      current = ''
      i += 1
      continue
    }
    current += ch
  }
  if (current) segments.push(current)
  return segments
}

export function stripLeadingEnvAssignments(segment: string): string {
  return segment
    .trim()
    .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s]*)\s+)+/, '')
    .trim()
}

function matchesCommandPattern(segment: string, pattern: RegExp | string): boolean {
  if (pattern instanceof RegExp) {
    const stateless = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
    return stateless.test(segment)
  }
  return segment.includes(pattern)
}

export function findMatchingExpectedChecks(
  command: string,
  expectedChecks: readonly ExpectedVerificationCheck[]
): ExpectedVerificationCheck[] {
  if (expectedChecks.length === 0 || !command.trim()) return []
  const segments = splitTopLevelCommandChain(command)
    .map((segment) => stripLeadingEnvAssignments(segment))
    .filter((segment) => segment.length > 0)

  const matched: ExpectedVerificationCheck[] = []
  const seen = new Set<string>()
  for (const segment of segments) {
    if (NON_VERIFY_LEADING_SEGMENT_RE.test(segment)) continue
    if (NOOP_VERIFY_SEGMENT_FLAG_RE.test(segment)) continue
    for (const check of expectedChecks) {
      if (seen.has(check.name)) continue
      if (matchesCommandPattern(segment, check.commandPattern)) {
        seen.add(check.name)
        matched.push(check)
      }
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
  expectedChecks: readonly ExpectedVerificationCheck[],
  isVerificationCommand: (segment: string) => boolean
): boolean {
  const nonEmpty = splitTopLevelCommandChain(command)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)
  if (nonEmpty.length <= 1) return false
  let lastVerifyIndex = -1
  for (let i = 0; i < nonEmpty.length; i += 1) {
    if (
      isVerificationCommand(nonEmpty[i]) ||
      findMatchingExpectedChecks(nonEmpty[i], expectedChecks).length > 0
    ) {
      lastVerifyIndex = i
    }
  }
  return lastVerifyIndex !== -1 && lastVerifyIndex < nonEmpty.length - 1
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
