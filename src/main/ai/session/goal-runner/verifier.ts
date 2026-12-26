import {
  buildVerdictReceipt,
  type VerdictReceiptVerification,
  verifyVerdictReceipt
} from '@mico/coding-agent'
import type {
  GoalAttemptRecord,
  GoalBudget,
  GoalExecutionDriver,
  GoalRecord,
  GoalStepResult,
  GoalStopReason,
  GoalVerificationOutput,
  GoalVerificationRequest,
  RuntimeVerdictReceipt
} from './types'

function normalizeNonEmptyStrings(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of items) {
    const trimmed = item.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.trunc(value))
}

function clampNonNegativeFloat(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, value)
}

function computeActiveDurationMs(durationMs: number, approvalWaitMs?: number): number {
  const total = clampNonNegativeInt(durationMs)
  const wait = clampNonNegativeInt(approvalWaitMs ?? 0)
  return Math.max(0, total - wait)
}

function evaluateBudgetOrStagnation(
  spentTurns: number,
  spentSteps: number,
  spentDurationMs: number,
  spentCostUsd: number,
  consecutiveFailures: number,
  budget: GoalBudget
): string | null {
  if (spentTurns >= budget.maxTotalTurns) {
    return `Goal turn budget exhausted (${spentTurns}/${budget.maxTotalTurns}).`
  }
  if (spentSteps >= budget.maxTotalSteps) {
    return `Goal step budget exhausted (${spentSteps}/${budget.maxTotalSteps}).`
  }
  if (spentDurationMs >= budget.maxWallClockMs) {
    return `Goal active wall-clock budget exhausted (${spentDurationMs}ms/${budget.maxWallClockMs}ms).`
  }
  if (spentCostUsd >= budget.maxBudgetUsd) {
    return `Goal cost budget exhausted ($${spentCostUsd.toFixed(4)}/$${budget.maxBudgetUsd.toFixed(4)}).`
  }
  if (consecutiveFailures >= budget.maxConsecutiveFailedAttempts) {
    return `Goal stagnation limit reached (${consecutiveFailures}/${budget.maxConsecutiveFailedAttempts} consecutive failed attempts).`
  }
  return null
}

type MutableGoalStepResult = {
  goal: GoalRecord
  attempt?: GoalAttemptRecord
  receipt?: RuntimeVerdictReceipt
  receiptVerification?: VerdictReceiptVerification
  stopped: boolean
  stopReason: GoalStopReason
  budgetReason?: string
}

function buildGoalStepResult(input: MutableGoalStepResult): GoalStepResult {
  const result: MutableGoalStepResult = {
    goal: input.goal,
    stopped: input.stopped,
    stopReason: input.stopReason
  }
  if (input.attempt !== undefined) result.attempt = input.attempt
  if (input.receipt !== undefined) result.receipt = input.receipt
  if (input.receiptVerification !== undefined) {
    result.receiptVerification = input.receiptVerification
  }
  if (input.budgetReason !== undefined) result.budgetReason = input.budgetReason
  return result
}

type GoalVerificationOutcome =
  | { readonly kind: 'aborted' }
  | {
      readonly kind: 'completed'
      readonly verification: GoalVerificationOutput
      readonly receipt: RuntimeVerdictReceipt
      readonly receiptVerification: VerdictReceiptVerification
      readonly finishedAt: number
    }

async function runAndSealVerification(input: {
  readonly goal: GoalRecord
  readonly attemptNumber: number
  readonly claimedTreeSha?: string
  readonly driver: GoalExecutionDriver
  readonly signal: AbortSignal
  readonly now: () => number
}): Promise<GoalVerificationOutcome> {
  const { goal, attemptNumber, claimedTreeSha, driver, signal, now } = input
  let verification: GoalVerificationOutput
  try {
    const verifyRequest: GoalVerificationRequest =
      claimedTreeSha !== undefined
        ? {
            goal,
            attemptNumber,
            requiredChecks: goal.requiredChecks,
            lockedTestGlobs: goal.lockedTestGlobs,
            claimedTreeSha,
            signal
          }
        : {
            goal,
            attemptNumber,
            requiredChecks: goal.requiredChecks,
            lockedTestGlobs: goal.lockedTestGlobs,
            signal
          }
    verification = await driver.verifyChecks(verifyRequest)
  } catch (error) {
    if (signal.aborted) {
      return { kind: 'aborted' }
    }
    verification = {
      verdict: 'UNMEASURABLE',
      claimedTreeSha: claimedTreeSha ?? '',
      testedTreeSha: '',
      observedChecks: [],
      tamperedFiles: [],
      summary: error instanceof Error ? error.message : 'Deterministic verifier threw an error.'
    }
  }

  const finishedAt = now()
  const receipt = buildVerdictReceipt({
    scenarioId: goal.id,
    verdict: verification.verdict,
    claimedTreeSha: verification.claimedTreeSha,
    testedTreeSha: verification.testedTreeSha,
    requiredChecks: goal.requiredChecks,
    observedChecks: verification.observedChecks,
    tamperedFiles: verification.tamperedFiles,
    strayFiles: verification.strayFiles ?? [],
    issuedAt: verification.issuedAt ?? new Date(finishedAt).toISOString()
  })
  const receiptVerification = verifyVerdictReceipt(receipt, goal.requiredChecks)
  return { kind: 'completed', verification, receipt, receiptVerification, finishedAt }
}

function formatVerificationFailureSummary(
  verification: GoalVerificationOutput,
  receiptVerification: VerdictReceiptVerification
): string {
  const failureParts: string[] = []
  if (verification.summary && verification.summary.trim().length > 0) {
    failureParts.push(verification.summary.trim())
  }
  if (receiptVerification.reasons.length > 0) {
    failureParts.push(receiptVerification.reasons.join(' '))
  }
  return failureParts.length > 0 ? failureParts.join(' ') : 'Deterministic verification failed.'
}

export {
  buildGoalStepResult,
  clampNonNegativeFloat,
  clampNonNegativeInt,
  computeActiveDurationMs,
  evaluateBudgetOrStagnation,
  formatVerificationFailureSummary,
  normalizeNonEmptyStrings,
  runAndSealVerification
}
