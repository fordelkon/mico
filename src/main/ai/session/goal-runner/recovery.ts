import { CasBlobStore } from '@main/data/cas-blob-store'
import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import * as z from 'zod'
import {
  assertDigestMatches,
  buildModelStepDigestPayload,
  type ModelStepUsageColumns,
  readVerifiedBlob,
  reconstructUsageFromRow
} from '../journal/event-integrity'
import {
  type GoalRecord,
  type GoalRow,
  goalRequestId,
  type ListGoalsOptions,
  type RecoveredGoalsSummary
} from './types'

interface GoalChildRunSummary {
  readonly runId: string
  readonly status: string
  readonly stepsUsed: number
  readonly durationMs: number
}

function queryGoalChildRun(
  database: SessionDatabase,
  goal: GoalRecord,
  requestId: string
): GoalChildRunSummary | undefined {
  return database.connection
    .prepare<[string, string, string], GoalChildRunSummary>(
      `SELECT r.id AS runId, r.status,
           MAX(0, CASE WHEN r.status = 'interrupted'
             THEN COALESCE((SELECT MAX(m.created_at) FROM model_steps m WHERE m.run_id = r.id), r.request_started_at, r.started_at)
             ELSE r.finished_at END - r.started_at) AS durationMs,
           (SELECT COUNT(*) FROM model_steps m WHERE m.run_id = r.id AND m.source_kind = 'model_step')
           + COALESCE((SELECT SUM(s.steps_used) FROM subagent_runs s WHERE s.parent_run_id = r.id), 0) AS stepsUsed
       FROM runs r WHERE r.session_id = ? AND r.branch_id = ? AND r.request_id = ?
         AND r.finished_at IS NOT NULL`
    )
    .get(goal.sessionId, goal.branchId, requestId)
}

/** Only the last accepted model step can supply evidence for a report. */
function readGoalFinalReport(database: SessionDatabase, runId: string): string {
  const db = database.connection
  const step = db
    .prepare<
      [string],
      ModelStepUsageColumns & {
        step_index: number
        assistant_blob_digest: string
        payload_digest: string
        has_tool_calls: number
      }
    >(`SELECT step_index, assistant_blob_digest, payload_digest, has_tool_calls,
              input_tokens, output_tokens, reasoning_tokens, cached_input_tokens,
              cache_write_tokens, total_tokens
       FROM model_steps WHERE run_id = ? AND source_kind = 'model_step'
       ORDER BY step_index DESC LIMIT 1`)
    .get(runId)
  if (!step || step.has_tool_calls) return ''
  const assistantJson = readVerifiedBlob(new CasBlobStore(db), step.assistant_blob_digest)
  assertDigestMatches(
    buildModelStepDigestPayload({
      stepIndex: step.step_index,
      assistantJson,
      usage: reconstructUsageFromRow(step)
    }),
    step.payload_digest
  )
  const report = z
    .object({
      role: z.literal('assistant'),
      parts: z.array(z.object({ type: z.string(), text: z.string().optional() }))
    })
    .parse(JSON.parse(assistantJson))
  return report.parts
    .flatMap((part) => (part.type === 'text' && part.text ? [part.text] : []))
    .join('')
}

/**
 * Startup recovery pass after process restart.
 * Marks orphaned `'running'` attempt rows as `'failed'`, returns goals stuck in `'verifying'`
 * back to `'active'` so verification re-runs deterministically, and classifies all non-terminal goals.
 */
function recoverActiveGoalsInDb(input: {
  readonly database: SessionDatabase
  readonly selectColumns: string
  readonly effectiveNow: number
  readonly requireGoal: (goalId: string) => GoalRecord
  readonly listGoals: (options: ListGoalsOptions) => GoalRecord[]
}): RecoveredGoalsSummary {
  const { database, selectColumns, effectiveNow, requireGoal, listGoals } = input
  return database.transaction(() => {
    const db = database.connection

    // A process can stop after turn admission but before the driver returns the run ID.
    const interrupted = db
      .prepare<[], { id: string; goalId: string }>(
        "SELECT id, goal_id AS goalId FROM goal_attempts WHERE status = 'running' AND run_id IS NULL"
      )
      .all()
    for (const attempt of interrupted) {
      const goal = requireGoal(attempt.goalId)
      const run = queryGoalChildRun(database, goal, goalRequestId(attempt.id))
      if (!run) continue
      const txId = beginTx(db, {
        sessionId: goal.sessionId,
        actor: 'system',
        op: 'goal_state_changed',
        now: effectiveNow
      })
      db.prepare(
        `UPDATE goal_attempts SET run_id = ?, steps_used = ?, duration_ms = ? WHERE id = ?`
      ).run(run.runId, run.stepsUsed, run.durationMs, attempt.id)
      db.prepare(`UPDATE goals SET spent_turns = spent_turns + 1, spent_steps = spent_steps + ?,
        spent_duration_ms = spent_duration_ms + ?, consecutive_failures = consecutive_failures + 1,
        last_error = 'Research was interrupted. Review the conversation before trying again.',
        updated_tx = ?, updated_at = ? WHERE id = ?`).run(
        run.stepsUsed,
        run.durationMs,
        txId,
        effectiveNow,
        goal.id
      )
    }

    const interruptedResult = db
      .prepare(
        `UPDATE goal_attempts
         SET status = 'failed',
             verification_summary = COALESCE(verification_summary, 'Interrupted by process restart.'),
             finished_at = ?
         WHERE status = 'running'`
      )
      .run(effectiveNow)

    const stuckVerifying = db
      .prepare<[], GoalRow>(`SELECT ${selectColumns} FROM goals WHERE status = 'verifying'`)
      .all()

    for (const row of stuckVerifying) {
      const txId = beginTx(db, {
        sessionId: row.session_id,
        actor: 'system',
        op: 'goal_state_changed',
        now: effectiveNow
      })
      db.prepare(
        `UPDATE goals
         SET status = 'active',
             last_error = 'Recovered after restart during verification; re-verification required.',
             updated_tx = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(txId, effectiveNow, row.id)
    }

    return {
      resumable: listGoals({ statuses: ['active'] }),
      waitingApproval: listGoals({ statuses: ['waiting_approval', 'hibernated'] }),
      waitingReconciliation: listGoals({ statuses: ['waiting_reconciliation'] }),
      interruptedAttempts: interruptedResult.changes
    }
  })
}

export type { GoalChildRunSummary }
export { queryGoalChildRun, readGoalFinalReport, recoverActiveGoalsInDb }
