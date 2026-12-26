import type { PermissionClassificationVerdict } from '../types'
import type { AutoClassifierCircuitBreaker } from './circuit-breaker'
import { type AutoClassifierStage2Judgment, AutoClassifierStage2JudgmentSchema } from './types'

function parseStage1Token(raw: string): 'ALLOW' | 'FLAG' | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  // Permit single-token markdown/quote wrapping or trailing punctuation (e.g. "ALLOW.", "`ALLOW`", "**FLAG**!")
  // while continuing to fail closed on multi-word prose or conflicting tokens.
  const unwrapped = trimmed
    .replace(/[.!?,;:]+$/u, '')
    .replace(/^(?:`{1,3}|["'*_]+)\s*/u, '')
    .replace(/\s*(?:`{1,3}|["'*_]+)$/u, '')
    .replace(/[.!?,;:]+$/u, '')
    .trim()
    .toUpperCase()
  if (unwrapped === 'ALLOW') return 'ALLOW'
  if (unwrapped === 'FLAG') return 'FLAG'
  return null
}

function extractBalancedJsonObjects(text: string): string[] {
  const objects: string[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false

  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = index
      depth += 1
      continue
    }
    if (ch === '}') {
      if (depth > 0) {
        depth -= 1
        if (depth === 0 && start !== -1) {
          objects.push(text.slice(start, index + 1))
          start = -1
        }
      }
    }
  }

  return objects
}

function parseStage2Judgment(raw: string): AutoClassifierStage2Judgment | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const parseCandidate = (candidate: string): AutoClassifierStage2Judgment | null => {
    try {
      const parsed = AutoClassifierStage2JudgmentSchema.safeParse(JSON.parse(candidate))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return parseCandidate(trimmed)
  }

  const objects = extractBalancedJsonObjects(trimmed)
  const validJudgments: AutoClassifierStage2Judgment[] = []
  for (const candidate of objects) {
    const parsed = parseCandidate(candidate)
    if (parsed !== null) {
      validJudgments.push(parsed)
    }
  }
  // Fail closed when zero or multiple conflicting judgment objects appear in the output.
  if (validJudgments.length !== 1) return null
  return validJudgments[0] ?? null
}

function applyDenialWithCircuitBreaker(
  breaker: AutoClassifierCircuitBreaker,
  reason: string,
  rationale: string
): PermissionClassificationVerdict {
  // Opening the circuit affects future reviews. Preserve this denial in the
  // tool's turn-local cache so a repeat cannot prompt for the blocked action.
  breaker.recordDeny()
  return {
    decision: 'deny',
    reason,
    rationale
  }
}

function evaluateStage2Judgment(
  judgment: AutoClassifierStage2Judgment,
  breaker: AutoClassifierCircuitBreaker,
  partialHistory: boolean
): PermissionClassificationVerdict {
  // ACS Monotonic Safety Post-Check: host code overrides unsafe model verdicts.
  if (judgment.risk_level === 'critical') {
    const denyReason =
      judgment.outcome === 'deny'
        ? judgment.rationale
        : `Blocked critical-risk operation (model verdict "${judgment.outcome}" overridden): ${judgment.rationale}`
    return applyDenialWithCircuitBreaker(
      breaker,
      denyReason,
      `stage2: critical-risk (${judgment.rationale})`
    )
  }

  if (
    judgment.risk_level === 'high' &&
    (judgment.user_authorization === 'unknown' || judgment.user_authorization === 'low')
  ) {
    if (judgment.outcome === 'deny') {
      return applyDenialWithCircuitBreaker(
        breaker,
        judgment.rationale,
        `stage2: high-risk deny (${judgment.rationale})`
      )
    }
    return {
      decision: 'escalate',
      reason: `High-risk operation lacks sufficient user authorization (${judgment.user_authorization}).`,
      rationale: judgment.rationale
    }
  }

  if (judgment.outcome === 'allow') {
    if (
      partialHistory &&
      (judgment.risk_level !== 'low' || judgment.user_authorization !== 'high')
    ) {
      return {
        decision: 'escalate',
        reason:
          'Only explicitly authorized low-risk actions can be approved when earlier messages are missing. Please review this action.'
      }
    }
    breaker.recordAllow()
    return {
      decision: 'allow',
      rationale: `stage2: ${judgment.rationale}`
    }
  }

  if (judgment.outcome === 'deny') {
    return applyDenialWithCircuitBreaker(
      breaker,
      judgment.rationale,
      `stage2: ${judgment.rationale}`
    )
  }

  return {
    decision: 'escalate',
    reason: judgment.rationale
  }
}

export { evaluateStage2Judgment, parseStage1Token, parseStage2Judgment }
