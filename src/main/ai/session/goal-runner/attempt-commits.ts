import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import type {
  GoalAttemptRecord,
  GoalAttemptStatus,
  GoalRecord,
  GoalStatus,
  RuntimeVerdictReceipt
} from './types'

interface CommittedAttemptState {
  readonly goal: GoalRecord
  readonly attempt?: GoalAttemptRecord
}

interface AttemptCommitReaders {
  readonly requireGoal: (goalId: string) => GoalRecord
  readonly getAttempt: (attemptId: string) => GoalAttemptRecord | undefined
}

function insertRunningGoalAttempt(
  database: SessionDatabase,
  goalId: string,
  attemptId: string,
  attemptNumber: number,
  startedAt: number
): void {
  database.transaction(() => {
    database.connection
      .prepare(
        `INSERT INTO goal_attempts (
           id, goal_id, attempt_number, run_id, status, steps_used, duration_ms,
           verification_summary, receipt_sha256, started_at, finished_at
         ) VALUES (?, ?, ?, NULL, 'running', 0, 0, NULL, NULL, ?, NULL)`
      )
      .run(attemptId, goalId, attemptNumber, startedAt)
  })
}

function commitGoalAttemptTurnDelta(
  database: SessionDatabase,
  readers: AttemptCommitReaders,
  input: {
    readonly goal: GoalRecord
    readonly attemptId: string
    readonly runId: string | null
    readonly attemptStatus: GoalAttemptStatus
    readonly goalStatus: GoalStatus
    readonly stepsDelta: number
    readonly durationDeltaMs: number
    readonly costDelta: number
    readonly summary: string
    readonly consecutiveFailures?: number
    readonly goalLastError?: string
    readonly now: number
  }
): CommittedAttemptState {
  return database.transaction(() => {
    const db = database.connection
    const txId = beginTx(db, {
      sessionId: input.goal.sessionId,
      actor: 'system',
      op: 'goal_state_changed',
      now: input.now
    })
    db.prepare(
      `UPDATE goal_attempts
       SET run_id = ?,
           status = ?,
           steps_used = ?,
           duration_ms = ?,
           verification_summary = ?,
           finished_at = ?
       WHERE id = ?`
    ).run(
      input.runId,
      input.attemptStatus,
      input.stepsDelta,
      input.durationDeltaMs,
      input.summary,
      input.now,
      input.attemptId
    )
    const nextFailures = input.consecutiveFailures ?? input.goal.consecutiveFailures
    db.prepare(
      `UPDATE goals
       SET status = ?,
           spent_turns = spent_turns + 1,
           spent_steps = spent_steps + ?,
           spent_duration_ms = spent_duration_ms + ?,
           spent_cost_usd = spent_cost_usd + ?,
           consecutive_failures = ?,
           last_error = ?,
           updated_tx = ?,
           updated_at = ?
       WHERE id = ?`
    ).run(
      input.goalStatus,
      input.stepsDelta,
      input.durationDeltaMs,
      input.costDelta,
      nextFailures,
      input.goalLastError ?? input.summary,
      txId,
      input.now,
      input.goal.id
    )
    return {
      goal: readers.requireGoal(input.goal.id),
      attempt: readers.getAttempt(input.attemptId)
    }
  })
}

function commitGoalVerificationResult(
  database: SessionDatabase,
  readers: AttemptCommitReaders,
  input: {
    readonly goal: GoalRecord
    readonly attemptId: string
    readonly runId: string | null
    readonly passed: boolean
    readonly goalStatus: GoalStatus
    readonly stepsDelta: number
    readonly totalActiveDurationMs: number
    readonly nextSpentTurns: number
    readonly nextSpentSteps: number
    readonly nextSpentDurationMs: number
    readonly nextSpentCostUsd: number
    readonly nextFailures: number
    readonly summary: string
    readonly goalLastError: string | null
    readonly receipt: RuntimeVerdictReceipt
    readonly finishedAt: number
  }
): CommittedAttemptState {
  return database.transaction(() => {
    const db = database.connection
    const txId = beginTx(db, {
      sessionId: input.goal.sessionId,
      actor: 'system',
      op: 'goal_state_changed',
      now: input.finishedAt
    })
    db.prepare(
      `UPDATE goal_attempts
       SET run_id = ?,
           status = ?,
           steps_used = ?,
           duration_ms = ?,
           verification_summary = ?,
           receipt_sha256 = ?,
           finished_at = ?
       WHERE id = ?`
    ).run(
      input.runId,
      input.passed ? 'verified' : 'verification_failed',
      input.stepsDelta,
      input.totalActiveDurationMs,
      input.summary,
      input.receipt.receiptSha256,
      input.finishedAt,
      input.attemptId
    )
    if (input.passed) {
      db.prepare(
        `UPDATE goals
         SET status = 'completed',
             spent_turns = ?,
             spent_steps = ?,
             spent_duration_ms = ?,
             spent_cost_usd = ?,
             consecutive_failures = 0,
             receipt_json = ?,
             last_error = NULL,
             updated_tx = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(
        input.nextSpentTurns,
        input.nextSpentSteps,
        input.nextSpentDurationMs,
        input.nextSpentCostUsd,
        JSON.stringify(input.receipt),
        txId,
        input.finishedAt,
        input.goal.id
      )
    } else {
      db.prepare(
        `UPDATE goals
         SET status = ?,
             spent_turns = ?,
             spent_steps = ?,
             spent_duration_ms = ?,
             spent_cost_usd = ?,
             consecutive_failures = ?,
             last_error = ?,
             updated_tx = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(
        input.goalStatus,
        input.nextSpentTurns,
        input.nextSpentSteps,
        input.nextSpentDurationMs,
        input.nextSpentCostUsd,
        input.nextFailures,
        input.goalLastError,
        txId,
        input.finishedAt,
        input.goal.id
      )
    }
    return {
      goal: readers.requireGoal(input.goal.id),
      attempt: readers.getAttempt(input.attemptId)
    }
  })
}

export type { CommittedAttemptState }
export { commitGoalAttemptTurnDelta, commitGoalVerificationResult, insertRunningGoalAttempt }
