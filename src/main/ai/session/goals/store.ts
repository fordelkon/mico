import { CasBlobStore } from '@main/data/sessions/cas-blobs'
import type { SessionDatabase } from '@main/data/sessions/database'
import { beginTx } from '@main/data/sessions/mvcc'
import { prepareCached } from '@main/data/sqlite-database'
import type Database from 'better-sqlite3'
import { DEFAULT_BRANCH_ID, StringArraySchema } from '../persistence/primitives'
import {
  insertRunningGoalAttempt,
  writeGoalAttemptTurnDelta,
  writeGoalVerificationResult
} from './attempt-commits'
import {
  type GoalChildRunSummary,
  queryGoalChildRun,
  readGoalFinalReport,
  recoverActiveGoalsInDb
} from './recovery'
import {
  type CreateGoalInput,
  DEFAULT_GOAL_BUDGET,
  type GoalAttemptRecord,
  type GoalAttemptRow,
  type GoalAttemptStatus,
  GoalAttemptStatusSchema,
  GoalBudgetSchema,
  type GoalRecord,
  type GoalRow,
  type GoalStatus,
  GoalStatusSchema,
  goalRequestId,
  type ListGoalsOptions,
  type RecoveredGoalsSummary,
  type ResumeGoalOptions,
  type RuntimeVerdictReceipt,
  RuntimeVerdictReceiptSchema,
  TERMINAL_GOAL_STATUSES
} from './types'
import { normalizeNonEmptyStrings } from './verifier'

const GOAL_SELECT_COLUMNS = `
  id, session_id, branch_id, title, prompt, status,
  required_checks_json, locked_test_globs_json, budget_json,
  spent_turns, spent_steps, spent_duration_ms, spent_cost_usd,
  consecutive_failures, worktree_path, receipt_json, last_error,
  created_tx, updated_tx, created_at, updated_at
`

const GOAL_ATTEMPT_SELECT_COLUMNS = `
  id, goal_id, attempt_number, run_id, status, steps_used, duration_ms,
  verification_summary, receipt_sha256, started_at, finished_at
`

interface CommittedAttemptState {
  readonly goal: GoalRecord
  readonly attempt?: GoalAttemptRecord
}

function toGoalRecord(row: GoalRow): GoalRecord {
  const status = GoalStatusSchema.parse(row.status)
  const requiredChecks = StringArraySchema.parse(JSON.parse(row.required_checks_json))
  const lockedTestGlobs = StringArraySchema.parse(JSON.parse(row.locked_test_globs_json))
  const budget = GoalBudgetSchema.parse(JSON.parse(row.budget_json))
  const receipt =
    row.receipt_json !== null
      ? RuntimeVerdictReceiptSchema.parse(JSON.parse(row.receipt_json))
      : null
  return {
    id: row.id,
    sessionId: row.session_id,
    branchId: row.branch_id,
    title: row.title,
    prompt: row.prompt,
    status,
    requiredChecks,
    lockedTestGlobs,
    budget,
    spentTurns: row.spent_turns,
    spentSteps: row.spent_steps,
    spentDurationMs: row.spent_duration_ms,
    spentCostUsd: row.spent_cost_usd,
    consecutiveFailures: row.consecutive_failures,
    worktreePath: row.worktree_path,
    receipt,
    lastError: row.last_error,
    createdTx: row.created_tx,
    updatedTx: row.updated_tx,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function toGoalAttemptRecord(row: GoalAttemptRow): GoalAttemptRecord {
  return {
    id: row.id,
    goalId: row.goal_id,
    attemptNumber: row.attempt_number,
    runId: row.run_id,
    status: GoalAttemptStatusSchema.parse(row.status),
    stepsUsed: row.steps_used,
    durationMs: row.duration_ms,
    verificationSummary: row.verification_summary,
    receiptSha256: row.receipt_sha256,
    startedAt: row.started_at,
    finishedAt: row.finished_at
  }
}

interface GoalStoreDependencies {
  readonly database: SessionDatabase
  readonly getBlobs?: () => CasBlobStore
  readonly createId: () => string
  readonly now: () => number
}

/** SQLite persistence and lifecycle transitions for `GoalRunner`. */
class GoalStore {
  private readonly database: SessionDatabase
  private readonly getBlobs?: () => CasBlobStore
  private readonly createId: () => string
  private readonly now: () => number
  private fallbackBlobs: { connection: Database.Database; store: CasBlobStore } | undefined

  constructor(dependencies: GoalStoreDependencies) {
    this.database = dependencies.database
    this.getBlobs = dependencies.getBlobs
    this.createId = dependencies.createId
    this.now = dependencies.now
  }

  private resolveBlobs(): CasBlobStore {
    if (this.getBlobs) return this.getBlobs()
    const db = this.database.connection
    if (!this.fallbackBlobs || this.fallbackBlobs.connection !== db) {
      this.fallbackBlobs = { connection: db, store: new CasBlobStore(db) }
    }
    return this.fallbackBlobs.store
  }

  private getGoalRow(goalId: string): GoalRow | undefined {
    return this.database.connection
      .prepare<[string], GoalRow>(`SELECT ${GOAL_SELECT_COLUMNS} FROM goals WHERE id = ?`)
      .get(goalId)
  }

  requireGoal(goalId: string): GoalRecord {
    const row = this.getGoalRow(goalId)
    if (!row) {
      throw new Error(`Goal "${goalId}" was not found.`)
    }
    return toGoalRecord(row)
  }

  getAttempt(attemptId: string): GoalAttemptRecord | undefined {
    const row = this.database.connection
      .prepare<[string], GoalAttemptRow>(
        `SELECT ${GOAL_ATTEMPT_SELECT_COLUMNS} FROM goal_attempts WHERE id = ?`
      )
      .get(attemptId)
    return row ? toGoalAttemptRecord(row) : undefined
  }

  createGoal(input: CreateGoalInput): GoalRecord {
    const title = input.title.trim()
    const prompt = input.prompt.trim()
    if (title.length === 0) throw new Error('Goal title must be non-empty.')
    if (prompt.length === 0) throw new Error('Goal prompt must be non-empty.')

    const requiredChecks = normalizeNonEmptyStrings(input.requiredChecks)
    const lockedTestGlobs = normalizeNonEmptyStrings(input.lockedTestGlobs ?? [])
    const budget = GoalBudgetSchema.parse({
      ...DEFAULT_GOAL_BUDGET,
      ...input.budget
    })

    return this.database.transaction(() => {
      const db = this.database.connection
      const id = input.id ?? this.createId()
      const now = input.now ?? this.now()
      const branchId = input.branchId ?? DEFAULT_BRANCH_ID
      const txId = beginTx(db, {
        sessionId: input.sessionId,
        actor: input.actor ?? 'user',
        op: 'goal_state_changed',
        now
      })

      db.prepare(
        `INSERT INTO goals (
           id, session_id, branch_id, title, prompt, status,
           required_checks_json, locked_test_globs_json, budget_json,
           spent_turns, spent_steps, spent_duration_ms, spent_cost_usd,
           consecutive_failures, worktree_path, receipt_json, last_error,
           created_tx, updated_tx, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, 0, 0, 0, 0, 0, ?, NULL, NULL, ?, ?, ?, ?)`
      ).run(
        id,
        input.sessionId,
        branchId,
        title,
        prompt,
        JSON.stringify(requiredChecks),
        JSON.stringify(lockedTestGlobs),
        JSON.stringify(budget),
        input.worktreePath ?? null,
        txId,
        txId,
        now,
        now
      )

      return this.requireGoal(id)
    })
  }

  getGoal(goalId: string): GoalRecord | null {
    const row = this.getGoalRow(goalId)
    return row ? toGoalRecord(row) : null
  }

  getChildRun(goal: GoalRecord, requestId: string): GoalChildRunSummary | undefined {
    return queryGoalChildRun(this.database, goal, requestId)
  }

  isGoalRun(run: {
    readonly id: string
    readonly session_id: string
    readonly branch_id?: string
    readonly request_id?: string
  }): boolean {
    // A crash can leave the attempt without a run ID until goal recovery links it.
    const attempts = prepareCached<[string, string, string], { id: string; run_id: string | null }>(
      this.database.connection,
      `SELECT a.id, a.run_id FROM goals g JOIN goal_attempts a ON a.goal_id = g.id
       WHERE g.session_id = ? AND g.branch_id = ?
         AND (a.run_id = ? OR (a.run_id IS NULL AND a.status = 'running'))`
    ).all(run.session_id, run.branch_id ?? DEFAULT_BRANCH_ID, run.id)
    return attempts.some(
      (attempt) => attempt.run_id === run.id || goalRequestId(attempt.id) === run.request_id
    )
  }

  readFinalReport(runId: string): string {
    return readGoalFinalReport(this.database, runId, this.resolveBlobs())
  }

  listGoals(options: ListGoalsOptions = {}): GoalRecord[] {
    const conditions: string[] = []
    const params: Array<string | number> = []

    if (options.sessionId !== undefined) {
      conditions.push('session_id = ?')
      params.push(options.sessionId)
    }
    if (options.branchId !== undefined) {
      conditions.push('branch_id = ?')
      params.push(options.branchId)
    }
    if (options.statuses && options.statuses.length > 0) {
      const placeholders = options.statuses.map(() => '?').join(', ')
      conditions.push(`status IN (${placeholders})`)
      params.push(...options.statuses)
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = this.database.connection
      .prepare<Array<string | number>, GoalRow>(
        `SELECT ${GOAL_SELECT_COLUMNS}
         FROM goals
         ${whereClause}
         ORDER BY updated_at DESC, id ASC`
      )
      .all(...params)
    return rows.map(toGoalRecord)
  }

  listAttempts(goalId: string): GoalAttemptRecord[] {
    const rows = this.database.connection
      .prepare<[string], GoalAttemptRow>(
        `SELECT ${GOAL_ATTEMPT_SELECT_COLUMNS}
         FROM goal_attempts
         WHERE goal_id = ?
         ORDER BY attempt_number ASC`
      )
      .all(goalId)
    return rows.map(toGoalAttemptRecord)
  }

  pauseGoal(goalId: string, reason?: string, now?: number): GoalRecord {
    return this.database.transaction(() => {
      const goal = this.requireGoal(goalId)
      if (TERMINAL_GOAL_STATUSES.has(goal.status)) {
        throw new Error(`Cannot pause goal "${goalId}" in terminal status "${goal.status}".`)
      }
      const db = this.database.connection
      const effectiveNow = now ?? this.now()
      const txId = beginTx(db, {
        sessionId: goal.sessionId,
        actor: 'user',
        op: 'goal_state_changed',
        now: effectiveNow
      })
      db.prepare(
        `UPDATE goals
         SET status = 'paused',
             last_error = COALESCE(?, last_error),
             updated_tx = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(reason ?? null, txId, effectiveNow, goalId)
      return this.requireGoal(goalId)
    })
  }

  resumeGoal(goalId: string, options: ResumeGoalOptions = {}): GoalRecord {
    return this.database.transaction(() => {
      const goal = this.requireGoal(goalId)
      if (TERMINAL_GOAL_STATUSES.has(goal.status)) {
        throw new Error(`Cannot resume goal "${goalId}" in terminal status "${goal.status}".`)
      }
      const db = this.database.connection
      const effectiveNow = options.now ?? this.now()
      const resetStagnation = options.resetStagnation ?? goal.status === 'paused'
      const nextFailures = resetStagnation ? 0 : goal.consecutiveFailures
      const txId = beginTx(db, {
        sessionId: goal.sessionId,
        actor: options.actor ?? 'user',
        op: 'goal_state_changed',
        now: effectiveNow
      })
      db.prepare(
        `UPDATE goals
         SET status = 'active',
             consecutive_failures = ?,
             updated_tx = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(nextFailures, txId, effectiveNow, goalId)
      return this.requireGoal(goalId)
    })
  }

  cancelGoal(goalId: string, reason?: string, now?: number): GoalRecord {
    return this.database.transaction(() => {
      const goal = this.requireGoal(goalId)
      if (goal.status === 'completed' || goal.status === 'failed') {
        throw new Error(`Cannot cancel goal "${goalId}" in terminal status "${goal.status}".`)
      }
      if (goal.status === 'cancelled') return goal

      const db = this.database.connection
      const effectiveNow = now ?? this.now()
      const txId = beginTx(db, {
        sessionId: goal.sessionId,
        actor: 'user',
        op: 'goal_state_changed',
        now: effectiveNow
      })
      db.prepare(
        `UPDATE goal_attempts
         SET status = 'cancelled',
             verification_summary = COALESCE(verification_summary, ?),
             finished_at = ?
         WHERE goal_id = ? AND status = 'running'`
      ).run(reason ?? 'Goal cancelled.', effectiveNow, goalId)
      db.prepare(
        `UPDATE goals
         SET status = 'cancelled',
             last_error = ?,
             updated_tx = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(reason ?? 'Goal cancelled.', txId, effectiveNow, goalId)
      return this.requireGoal(goalId)
    })
  }

  recoverActiveGoals(now?: number): RecoveredGoalsSummary {
    return recoverActiveGoalsInDb({
      database: this.database,
      selectColumns: GOAL_SELECT_COLUMNS,
      effectiveNow: now ?? this.now(),
      requireGoal: (id) => this.requireGoal(id),
      listGoals: (options) => this.listGoals(options)
    })
  }

  transitionGoalStatus(
    goalId: string,
    status: GoalStatus,
    lastError: string | null,
    actor = 'system'
  ): GoalRecord {
    return this.database.transaction(() => {
      const goal = this.requireGoal(goalId)
      const db = this.database.connection
      const now = this.now()
      const txId = beginTx(db, {
        sessionId: goal.sessionId,
        actor,
        op: 'goal_state_changed',
        now
      })
      db.prepare(
        `UPDATE goals
         SET status = ?,
             last_error = ?,
             updated_tx = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(status, lastError, txId, now, goalId)
      return this.requireGoal(goalId)
    })
  }

  insertRunningAttempt(goalId: string, attemptId: string, attemptNumber: number): void {
    this.database.transaction(() => {
      insertRunningGoalAttempt(
        this.database.connection,
        goalId,
        attemptId,
        attemptNumber,
        this.now()
      )
    })
  }

  commitAttemptTurnDelta(input: {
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
  }): CommittedAttemptState {
    return this.database.transaction(() => {
      writeGoalAttemptTurnDelta(this.database.connection, { ...input, now: this.now() })
      return {
        goal: this.requireGoal(input.goal.id),
        attempt: this.getAttempt(input.attemptId)
      }
    })
  }

  commitVerificationResult(input: {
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
  }): CommittedAttemptState {
    return this.database.transaction(() => {
      writeGoalVerificationResult(this.database.connection, input)
      return {
        goal: this.requireGoal(input.goal.id),
        attempt: this.getAttempt(input.attemptId)
      }
    })
  }
}

export { GoalStore }
