import { randomUUID } from 'node:crypto'
import { GoalStore } from './store'
import {
  type CreateGoalInput,
  type GoalAttemptRecord,
  type GoalExecutionDriver,
  type GoalRecord,
  type GoalRunnerOptions,
  type GoalRunSummary,
  type GoalStatus,
  type GoalStepResult,
  type GoalTurnResult,
  goalRequestId,
  type ListGoalsOptions,
  type RecoveredGoalsSummary,
  type ResumeGoalOptions
} from './types'
import {
  buildGoalStepResult,
  clampNonNegativeFloat,
  clampNonNegativeInt,
  computeActiveDurationMs,
  evaluateBudgetOrStagnation,
  formatVerificationFailureSummary,
  runAndSealVerification
} from './verifier'

/**
 * SQLite-backed durable `GoalRunner` outer Blueprint loop over `goals` and `goal_attempts`.
 *
 * Enforces:
 * - Unknown-outcome barrier (`waiting_reconciliation`) before starting or verifying any turn.
 * - Cumulative fail-closed budgets (turns, steps, active wall-clock excluding HITL wait, USD, stagnation).
 * - Independent deterministic verification sealed with tamper-evident `RuntimeVerdictReceipt`.
 * - Crash/restart recovery (`recoverActiveGoals`) cleaning up interrupted attempts and resuming safely.
 */
class GoalRunner {
  private readonly store: GoalStore
  private readonly createId: () => string
  private readonly now: () => number

  constructor(options: GoalRunnerOptions) {
    this.createId = options.createId ?? (() => randomUUID())
    this.now = options.now ?? (() => Date.now())
    this.store = new GoalStore({
      database: options.database,
      getBlobs: options.getBlobs,
      createId: this.createId,
      now: this.now
    })
  }

  createGoal(input: CreateGoalInput): GoalRecord {
    return this.store.createGoal(input)
  }

  getGoal(goalId: string): GoalRecord | null {
    return this.store.getGoal(goalId)
  }

  getChildRun(goal: GoalRecord, requestId: string) {
    return this.store.getChildRun(goal, requestId)
  }

  isGoalRun(run: {
    readonly id: string
    readonly session_id: string
    readonly branch_id?: string
    readonly request_id?: string
  }): boolean {
    return this.store.isGoalRun(run)
  }

  readFinalReport(runId: string): string {
    return this.store.readFinalReport(runId)
  }

  listGoals(options: ListGoalsOptions = {}): GoalRecord[] {
    return this.store.listGoals(options)
  }

  listAttempts(goalId: string): GoalAttemptRecord[] {
    return this.store.listAttempts(goalId)
  }

  pauseGoal(goalId: string, reason?: string, now?: number): GoalRecord {
    return this.store.pauseGoal(goalId, reason, now)
  }

  resumeGoal(goalId: string, options: ResumeGoalOptions = {}): GoalRecord {
    return this.store.resumeGoal(goalId, options)
  }

  cancelGoal(goalId: string, reason?: string, now?: number): GoalRecord {
    return this.store.cancelGoal(goalId, reason, now)
  }

  recoverActiveGoals(now?: number): RecoveredGoalsSummary {
    return this.store.recoverActiveGoals(now)
  }

  async runGoalStep(
    goalId: string,
    driver: GoalExecutionDriver,
    signal: AbortSignal
  ): Promise<GoalStepResult> {
    const goal = this.store.requireGoal(goalId)
    if (goal.status !== 'active') {
      return {
        goal,
        stopped: true,
        stopReason: goal.status === 'completed' ? 'completed' : 'not_active'
      }
    }

    if (signal.aborted) {
      return { goal, stopped: true, stopReason: 'aborted' }
    }

    // 1. Unknown-outcome barrier: refuse to run or verify while unreconciled tool outcomes exist.
    const unknownBeforeTurn = await driver.hasUnknownToolOutcomes(goal.sessionId)
    if (unknownBeforeTurn) {
      const blocked = this.store.transitionGoalStatus(
        goalId,
        'waiting_reconciliation',
        'Unknown tool outcomes require reconciliation before continuing the goal.'
      )
      return { goal: blocked, stopped: true, stopReason: 'waiting_reconciliation' }
    }

    // 2. Cumulative budget and stagnation guard before starting a child turn.
    const preBudgetReason = evaluateBudgetOrStagnation(
      goal.spentTurns,
      goal.spentSteps,
      goal.spentDurationMs,
      goal.spentCostUsd,
      goal.consecutiveFailures,
      goal.budget
    )
    if (preBudgetReason !== null) {
      const paused = this.store.transitionGoalStatus(goalId, 'paused', preBudgetReason)
      return {
        goal: paused,
        stopped: true,
        stopReason: 'budget_exceeded',
        budgetReason: preBudgetReason
      }
    }

    // 3. Allocate durable goal_attempts row and execute one bounded child turn.
    const priorAttempts = this.store.listAttempts(goalId)
    const lastAttempt = priorAttempts[priorAttempts.length - 1]
    const attemptNumber = (lastAttempt?.attemptNumber ?? 0) + 1
    const attemptId = this.createId()
    this.store.insertRunningAttempt(goalId, attemptId, attemptNumber)

    const feedback =
      lastAttempt &&
      (lastAttempt.status === 'verification_failed' || lastAttempt.status === 'failed')
        ? (lastAttempt.verificationSummary ?? goal.lastError ?? undefined)
        : undefined
    const remainingSteps = Math.max(1, goal.budget.maxTotalSteps - goal.spentSteps)

    let turnResult: GoalTurnResult
    try {
      const turnRequest = {
        goal,
        requestId: goalRequestId(attemptId),
        attemptNumber,
        prompt: goal.prompt,
        remainingSteps,
        signal
      }
      turnResult = await driver.executeTurn(
        feedback === undefined ? turnRequest : { ...turnRequest, feedback }
      )
    } catch (error) {
      if (signal.aborted) {
        turnResult = {
          outcome: 'cancelled',
          stepsUsed: 0,
          durationMs: 0,
          reason: 'Goal attempt aborted.'
        }
      } else {
        turnResult = {
          outcome: 'failed',
          stepsUsed: 0,
          durationMs: 0,
          error: error instanceof Error ? error.message : 'Goal turn execution failed.'
        }
      }
    }

    const stepsDelta = clampNonNegativeInt(turnResult.stepsUsed)
    const activeTurnDurationMs = computeActiveDurationMs(
      turnResult.durationMs,
      turnResult.approvalWaitMs
    )
    const costDelta = clampNonNegativeFloat(turnResult.costUsd ?? 0)
    const runId = turnResult.runId ?? null

    // Re-check unknown-outcome barrier after child turn settles.
    const unknownAfterTurn = await driver.hasUnknownToolOutcomes(goal.sessionId)
    if (unknownAfterTurn) {
      const committed = this.store.commitAttemptTurnDelta({
        goal,
        attemptId,
        runId,
        attemptStatus: 'waiting_reconciliation',
        goalStatus: 'waiting_reconciliation',
        stepsDelta,
        durationDeltaMs: activeTurnDurationMs,
        costDelta,
        summary: 'Child turn left unknown tool outcomes requiring reconciliation.'
      })
      return buildGoalStepResult({
        goal: committed.goal,
        attempt: committed.attempt,
        stopped: true,
        stopReason: 'waiting_reconciliation'
      })
    }

    // 4. Handle hibernated / waiting_approval / cancelled / failed child turn outcomes.
    if (turnResult.outcome === 'waiting_approval' || turnResult.outcome === 'hibernated') {
      const nextStatus = turnResult.outcome
      const reason = turnResult.reason ?? 'Waiting for durable tool approval.'
      const committed = this.store.commitAttemptTurnDelta({
        goal,
        attemptId,
        runId,
        attemptStatus: 'waiting_approval',
        goalStatus: nextStatus,
        stepsDelta,
        durationDeltaMs: activeTurnDurationMs,
        costDelta,
        summary: reason
      })
      return buildGoalStepResult({
        goal: committed.goal,
        attempt: committed.attempt,
        stopped: true,
        stopReason: nextStatus
      })
    }

    if (turnResult.outcome === 'cancelled') {
      const reason = turnResult.reason ?? 'Goal attempt cancelled.'
      const committed = this.store.commitAttemptTurnDelta({
        goal,
        attemptId,
        runId,
        attemptStatus: 'cancelled',
        goalStatus: 'cancelled',
        stepsDelta,
        durationDeltaMs: activeTurnDurationMs,
        costDelta,
        summary: reason
      })
      return buildGoalStepResult({
        goal: committed.goal,
        attempt: committed.attempt,
        stopped: true,
        stopReason: 'cancelled'
      })
    }

    if (turnResult.outcome === 'failed') {
      const nextSpentTurns = goal.spentTurns + 1
      const nextSpentSteps = goal.spentSteps + stepsDelta
      const nextSpentDurationMs = goal.spentDurationMs + activeTurnDurationMs
      const nextSpentCostUsd = goal.spentCostUsd + costDelta
      const nextFailures = goal.consecutiveFailures + 1
      const postBudgetReason = evaluateBudgetOrStagnation(
        nextSpentTurns,
        nextSpentSteps,
        nextSpentDurationMs,
        nextSpentCostUsd,
        nextFailures,
        goal.budget
      )
      const nextStatus: GoalStatus = postBudgetReason !== null ? 'paused' : 'active'
      const committed = this.store.commitAttemptTurnDelta({
        goal,
        attemptId,
        runId,
        attemptStatus: 'failed',
        goalStatus: nextStatus,
        stepsDelta,
        durationDeltaMs: activeTurnDurationMs,
        costDelta,
        summary: turnResult.error,
        consecutiveFailures: nextFailures,
        goalLastError: postBudgetReason ?? turnResult.error
      })
      return buildGoalStepResult({
        goal: committed.goal,
        attempt: committed.attempt,
        stopped: postBudgetReason !== null,
        stopReason: postBudgetReason !== null ? 'budget_exceeded' : 'continue',
        budgetReason: postBudgetReason ?? undefined
      })
    }

    // 5. Run independent deterministic verification and seal RuntimeVerdictReceipt.
    this.store.transitionGoalStatus(goalId, 'verifying', goal.lastError)
    const outcome = await runAndSealVerification({
      goal,
      attemptNumber,
      claimedTreeSha: turnResult.claimedTreeSha,
      availableMs: goal.budget.maxWallClockMs - goal.spentDurationMs - activeTurnDurationMs,
      driver,
      signal,
      now: this.now
    })
    if (outcome.kind !== 'completed') {
      const cancelled = outcome.kind === 'aborted'
      const status = cancelled ? 'cancelled' : 'waiting_reconciliation'
      const committed = this.store.commitAttemptTurnDelta({
        goal,
        attemptId,
        runId,
        attemptStatus: status,
        goalStatus: status,
        stepsDelta,
        durationDeltaMs: activeTurnDurationMs,
        costDelta,
        summary: cancelled
          ? 'Goal cancelled during verification.'
          : 'Reconcile unknown tool outcomes before verifying again.'
      })
      return buildGoalStepResult({
        goal: committed.goal,
        attempt: committed.attempt,
        stopped: true,
        stopReason: status
      })
    }

    const { verification, receipt, receiptVerification, finishedAt } = outcome
    const totalActiveDurationMs =
      activeTurnDurationMs + clampNonNegativeInt(verification.durationMs ?? 0)
    const nextSpentTurns = goal.spentTurns + 1
    const nextSpentSteps = goal.spentSteps + stepsDelta
    const nextSpentDurationMs = goal.spentDurationMs + totalActiveDurationMs
    const nextSpentCostUsd = goal.spentCostUsd + costDelta

    // 6. Commit verification outcome atomically.
    if (receiptVerification.valid) {
      const committed = this.store.commitVerificationResult({
        goal,
        attemptId,
        runId,
        passed: true,
        goalStatus: 'completed',
        stepsDelta,
        totalActiveDurationMs,
        nextSpentTurns,
        nextSpentSteps,
        nextSpentDurationMs,
        nextSpentCostUsd,
        nextFailures: 0,
        summary: verification.summary ?? 'All required checks verified.',
        goalLastError: null,
        receipt,
        finishedAt
      })
      return buildGoalStepResult({
        goal: committed.goal,
        attempt: committed.attempt,
        receipt,
        receiptVerification,
        stopped: true,
        stopReason: 'completed'
      })
    }

    const nextFailures = goal.consecutiveFailures + 1
    const failureSummary = formatVerificationFailureSummary(verification, receiptVerification)
    const unavailable = verification.verdict === 'UNMEASURABLE'
    const postBudgetReason = evaluateBudgetOrStagnation(
      nextSpentTurns,
      nextSpentSteps,
      nextSpentDurationMs,
      nextSpentCostUsd,
      nextFailures,
      goal.budget
    )
    const nextStatus: GoalStatus = unavailable || postBudgetReason !== null ? 'paused' : 'active'

    const committed = this.store.commitVerificationResult({
      goal,
      attemptId,
      runId,
      passed: false,
      goalStatus: nextStatus,
      stepsDelta,
      totalActiveDurationMs,
      nextSpentTurns,
      nextSpentSteps,
      nextSpentDurationMs,
      nextSpentCostUsd,
      nextFailures,
      summary: failureSummary,
      goalLastError: postBudgetReason ?? failureSummary,
      receipt,
      finishedAt
    })
    return buildGoalStepResult({
      goal: committed.goal,
      attempt: committed.attempt,
      receipt,
      receiptVerification,
      stopped: nextStatus === 'paused',
      stopReason:
        postBudgetReason !== null ? 'budget_exceeded' : unavailable ? 'paused' : 'continue',
      budgetReason: postBudgetReason ?? undefined
    })
  }

  async runGoalUntilStop(
    goalId: string,
    driver: GoalExecutionDriver,
    signal: AbortSignal
  ): Promise<GoalRunSummary> {
    const attempts: GoalAttemptRecord[] = []
    const initial = this.store.requireGoal(goalId)
    const maxIterations = Math.max(1, initial.budget.maxTotalTurns + 2)

    let lastStep: GoalStepResult = {
      goal: initial,
      stopped: true,
      stopReason: 'not_active'
    }

    for (let iteration = 0; iteration < maxIterations; iteration++) {
      lastStep = await this.runGoalStep(goalId, driver, signal)
      if (lastStep.attempt) {
        attempts.push(lastStep.attempt)
      }
      if (lastStep.stopped) break
    }

    return {
      goal: lastStep.goal,
      attempts,
      lastStep
    }
  }
}

export { GoalRunner }
