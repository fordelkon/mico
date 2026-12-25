import { randomUUID } from 'node:crypto'
import { CasBlobStore } from '@main/data/cas-blob-store'
import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import {
  buildVerdictReceipt,
  type VerdictReceipt,
  type VerdictReceiptCheck,
  type VerdictReceiptVerification,
  verifyVerdictReceipt
} from '@mico/coding-agent'
import * as z from 'zod'
import {
  assertDigestMatches,
  buildModelStepDigestPayload,
  type ModelStepUsageColumns,
  readVerifiedBlob,
  reconstructUsageFromRow
} from './journal/event-integrity'

const DEFAULT_BRANCH_ID = 'main'

const GoalStatusSchema = z.enum([
  'active',
  'verifying',
  'waiting_approval',
  'waiting_reconciliation',
  'hibernated',
  'paused',
  'completed',
  'failed',
  'cancelled'
])

const GoalAttemptStatusSchema = z.enum([
  'running',
  'verified',
  'verification_failed',
  'waiting_approval',
  'waiting_reconciliation',
  'failed',
  'cancelled'
])

const GoalBudgetSchema = z.strictObject({
  maxTotalTurns: z.number().int().positive(),
  maxTotalSteps: z.number().int().positive(),
  maxWallClockMs: z.number().int().positive(),
  maxBudgetUsd: z.number().positive(),
  maxConsecutiveFailedAttempts: z.number().int().positive()
})

const StringArraySchema = z.array(z.string())

const VerdictCheckStatusSchema = z.enum(['pass', 'fail', 'skipped', 'missing', 'unmeasurable'])

const VerdictReceiptCheckSchema = z.strictObject({
  name: z.string(),
  status: VerdictCheckStatusSchema,
  command: z.string().optional(),
  exitCode: z.number().nullable().optional(),
  detail: z.string().optional()
})

const RuntimeVerdictReceiptSchema = z.strictObject({
  schemaVersion: z.literal(1),
  scenarioId: z.string(),
  verdict: z.enum(['PASS', 'FAIL', 'UNMEASURABLE']),
  claimedTreeSha: z.string(),
  testedTreeSha: z.string(),
  requiredChecks: z.array(z.string()),
  observedChecks: z.array(VerdictReceiptCheckSchema),
  tamperedFiles: z.array(z.string()),
  strayFiles: z.array(z.string()),
  issuedAt: z.string(),
  receiptSha256: z.string()
})

type GoalStatus = z.infer<typeof GoalStatusSchema>
type GoalAttemptStatus = z.infer<typeof GoalAttemptStatusSchema>
type GoalBudget = z.infer<typeof GoalBudgetSchema>
type RuntimeVerdictReceipt = VerdictReceipt

const DEFAULT_GOAL_BUDGET: GoalBudget = {
  maxTotalTurns: 8,
  maxTotalSteps: 80,
  maxWallClockMs: 30 * 60_000,
  maxBudgetUsd: 2.0,
  maxConsecutiveFailedAttempts: 3
}

const TERMINAL_GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set([
  'completed',
  'failed',
  'cancelled'
])

type GoalRow = {
  id: string
  session_id: string
  branch_id: string
  title: string
  prompt: string
  status: GoalStatus
  required_checks_json: string
  locked_test_globs_json: string
  budget_json: string
  spent_turns: number
  spent_steps: number
  spent_duration_ms: number
  spent_cost_usd: number
  consecutive_failures: number
  worktree_path: string | null
  receipt_json: string | null
  last_error: string | null
  created_tx: number
  updated_tx: number
  created_at: number
  updated_at: number
}

type GoalAttemptRow = {
  id: string
  goal_id: string
  attempt_number: number
  run_id: string | null
  status: GoalAttemptStatus
  steps_used: number
  duration_ms: number
  verification_summary: string | null
  receipt_sha256: string | null
  started_at: number
  finished_at: number | null
}

interface GoalRecord {
  readonly id: string
  readonly sessionId: string
  readonly branchId: string
  readonly title: string
  readonly prompt: string
  readonly status: GoalStatus
  readonly requiredChecks: readonly string[]
  readonly lockedTestGlobs: readonly string[]
  readonly budget: GoalBudget
  readonly spentTurns: number
  readonly spentSteps: number
  readonly spentDurationMs: number
  readonly spentCostUsd: number
  readonly consecutiveFailures: number
  readonly worktreePath: string | null
  readonly receipt: RuntimeVerdictReceipt | null
  readonly lastError: string | null
  readonly createdTx: number
  readonly updatedTx: number
  readonly createdAt: number
  readonly updatedAt: number
}

interface GoalAttemptRecord {
  readonly id: string
  readonly goalId: string
  readonly attemptNumber: number
  readonly runId: string | null
  readonly status: GoalAttemptStatus
  readonly stepsUsed: number
  readonly durationMs: number
  readonly verificationSummary: string | null
  readonly receiptSha256: string | null
  readonly startedAt: number
  readonly finishedAt: number | null
}

interface GoalRunnerOptions {
  readonly database: SessionDatabase
  readonly createId?: () => string
  readonly now?: () => number
}

interface CreateGoalInput {
  readonly id?: string
  readonly sessionId: string
  readonly branchId?: string
  readonly title: string
  readonly prompt: string
  readonly requiredChecks: readonly string[]
  readonly lockedTestGlobs?: readonly string[]
  readonly budget?: Partial<GoalBudget>
  readonly worktreePath?: string | null
  readonly now?: number
  readonly actor?: string
}

interface ListGoalsOptions {
  readonly sessionId?: string
  readonly branchId?: string
  readonly statuses?: readonly GoalStatus[]
}

interface ResumeGoalOptions {
  readonly resetStagnation?: boolean
  readonly now?: number
  readonly actor?: string
}

interface GoalTurnRequest {
  readonly requestId: string
  readonly goal: GoalRecord
  readonly attemptNumber: number
  readonly prompt: string
  readonly feedback?: string
  readonly remainingSteps: number
  readonly signal: AbortSignal
}

type GoalTurnResult =
  | {
      readonly outcome: 'completed'
      readonly runId?: string | null
      readonly stepsUsed: number
      readonly durationMs: number
      readonly approvalWaitMs?: number
      readonly costUsd?: number
      readonly claimedTreeSha?: string
    }
  | {
      readonly outcome: 'waiting_approval'
      readonly runId?: string | null
      readonly approvalId?: string
      readonly stepsUsed: number
      readonly durationMs: number
      readonly approvalWaitMs?: number
      readonly costUsd?: number
      readonly reason?: string
    }
  | {
      readonly outcome: 'hibernated'
      readonly runId?: string | null
      readonly approvalId?: string
      readonly stepsUsed: number
      readonly durationMs: number
      readonly approvalWaitMs?: number
      readonly costUsd?: number
      readonly reason?: string
    }
  | {
      readonly outcome: 'failed'
      readonly runId?: string | null
      readonly stepsUsed: number
      readonly durationMs: number
      readonly approvalWaitMs?: number
      readonly costUsd?: number
      readonly error: string
    }
  | {
      readonly outcome: 'cancelled'
      readonly runId?: string | null
      readonly stepsUsed: number
      readonly durationMs: number
      readonly approvalWaitMs?: number
      readonly costUsd?: number
      readonly reason?: string
    }

interface GoalVerificationRequest {
  readonly goal: GoalRecord
  readonly attemptNumber: number
  readonly requiredChecks: readonly string[]
  readonly lockedTestGlobs: readonly string[]
  readonly claimedTreeSha?: string
  readonly signal: AbortSignal
}

interface GoalVerificationOutput {
  readonly verdict: RuntimeVerdictReceipt['verdict']
  readonly claimedTreeSha: string
  readonly testedTreeSha: string
  readonly observedChecks: readonly VerdictReceiptCheck[]
  readonly tamperedFiles: readonly string[]
  readonly strayFiles?: readonly string[]
  readonly durationMs?: number
  readonly summary?: string
  readonly issuedAt?: string
}

interface GoalExecutionDriver {
  hasUnknownToolOutcomes(sessionId: string): boolean | Promise<boolean>
  executeTurn(request: GoalTurnRequest): Promise<GoalTurnResult>
  verifyChecks(request: GoalVerificationRequest): Promise<GoalVerificationOutput>
}

type GoalStopReason =
  | 'continue'
  | 'completed'
  | 'paused'
  | 'budget_exceeded'
  | 'waiting_approval'
  | 'hibernated'
  | 'waiting_reconciliation'
  | 'failed'
  | 'cancelled'
  | 'aborted'
  | 'not_active'

interface GoalStepResult {
  readonly goal: GoalRecord
  readonly attempt?: GoalAttemptRecord
  readonly receipt?: RuntimeVerdictReceipt
  readonly receiptVerification?: VerdictReceiptVerification
  readonly stopped: boolean
  readonly stopReason: GoalStopReason
  readonly budgetReason?: string
}

interface GoalRunSummary {
  readonly goal: GoalRecord
  readonly attempts: readonly GoalAttemptRecord[]
  readonly lastStep: GoalStepResult
}

interface RecoveredGoalsSummary {
  readonly resumable: readonly GoalRecord[]
  readonly waitingApproval: readonly GoalRecord[]
  readonly waitingReconciliation: readonly GoalRecord[]
  readonly interruptedAttempts: number
}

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

function goalRequestId(attemptId: string): string {
  return 'research-goal:' + attemptId
}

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
  private readonly database: SessionDatabase
  private readonly createId: () => string
  private readonly now: () => number

  constructor(options: GoalRunnerOptions) {
    this.database = options.database
    this.createId = options.createId ?? (() => randomUUID())
    this.now = options.now ?? (() => Date.now())
  }

  private getGoalRow(goalId: string): GoalRow | undefined {
    return this.database.connection
      .prepare<[string], GoalRow>(`SELECT ${GOAL_SELECT_COLUMNS} FROM goals WHERE id = ?`)
      .get(goalId)
  }

  private requireGoal(goalId: string): GoalRecord {
    const row = this.getGoalRow(goalId)
    if (!row) {
      throw new Error(`Goal "${goalId}" was not found.`)
    }
    return toGoalRecord(row)
  }

  private getAttemptRow(attemptId: string): GoalAttemptRow | undefined {
    return this.database.connection
      .prepare<[string], GoalAttemptRow>(
        `SELECT ${GOAL_ATTEMPT_SELECT_COLUMNS} FROM goal_attempts WHERE id = ?`
      )
      .get(attemptId)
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

  getChildRun(goal: GoalRecord, requestId: string) {
    return this.database.connection
      .prepare<
        [string, string, string],
        {
          runId: string
          status: string
          stepsUsed: number
          durationMs: number
        }
      >(`SELECT r.id AS runId, r.status,
           MAX(0, CASE WHEN r.status = 'interrupted'
             THEN COALESCE((SELECT MAX(m.created_at) FROM model_steps m WHERE m.run_id = r.id), r.request_started_at, r.started_at)
             ELSE r.finished_at END - r.started_at) AS durationMs,
           (SELECT COUNT(*) FROM model_steps m WHERE m.run_id = r.id AND m.source_kind = 'model_step') AS stepsUsed
       FROM runs r WHERE r.session_id = ? AND r.branch_id = ? AND r.request_id = ?
         AND r.finished_at IS NOT NULL`)
      .get(goal.sessionId, goal.branchId, requestId)
  }

  /** Only the last accepted model step can supply evidence for a report. */
  readFinalReport(runId: string): string {
    const db = this.database.connection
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

  /**
   * Startup recovery pass after process restart.
   * Marks orphaned `'running'` attempt rows as `'failed'`, returns goals stuck in `'verifying'`
   * back to `'active'` so verification re-runs deterministically, and classifies all non-terminal goals.
   */
  recoverActiveGoals(now?: number): RecoveredGoalsSummary {
    return this.database.transaction(() => {
      const db = this.database.connection
      const effectiveNow = now ?? this.now()

      // A process can stop after turn admission but before the driver returns the run ID.
      const interrupted = db
        .prepare<[], { id: string; goalId: string }>(
          "SELECT id, goal_id AS goalId FROM goal_attempts WHERE status = 'running' AND run_id IS NULL"
        )
        .all()
      for (const attempt of interrupted) {
        const goal = this.requireGoal(attempt.goalId)
        const run = this.getChildRun(goal, goalRequestId(attempt.id))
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
        .prepare<[], GoalRow>(`SELECT ${GOAL_SELECT_COLUMNS} FROM goals WHERE status = 'verifying'`)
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

      const resumable = this.listGoals({ statuses: ['active'] })
      const waitingApproval = this.listGoals({ statuses: ['waiting_approval', 'hibernated'] })
      const waitingReconciliation = this.listGoals({ statuses: ['waiting_reconciliation'] })

      return {
        resumable,
        waitingApproval,
        waitingReconciliation,
        interruptedAttempts: interruptedResult.changes
      }
    })
  }

  private transitionGoalStatus(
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

  async runGoalStep(
    goalId: string,
    driver: GoalExecutionDriver,
    signal: AbortSignal
  ): Promise<GoalStepResult> {
    const goal = this.requireGoal(goalId)
    if (goal.status !== 'active') {
      return {
        goal,
        stopped: true,
        stopReason: goal.status === 'completed' ? 'completed' : 'not_active'
      }
    }

    if (signal.aborted) {
      return {
        goal,
        stopped: true,
        stopReason: 'aborted'
      }
    }

    // 1. Unknown-outcome barrier: refuse to run or verify while unreconciled tool outcomes exist.
    const unknownBeforeTurn = await driver.hasUnknownToolOutcomes(goal.sessionId)
    if (unknownBeforeTurn) {
      const blocked = this.transitionGoalStatus(
        goalId,
        'waiting_reconciliation',
        'Unknown tool outcomes require reconciliation before continuing the goal.'
      )
      return {
        goal: blocked,
        stopped: true,
        stopReason: 'waiting_reconciliation'
      }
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
      const paused = this.transitionGoalStatus(goalId, 'paused', preBudgetReason)
      return {
        goal: paused,
        stopped: true,
        stopReason: 'budget_exceeded',
        budgetReason: preBudgetReason
      }
    }

    // 3. Allocate durable goal_attempts row and execute one bounded child turn.
    const priorAttempts = this.listAttempts(goalId)
    const lastAttempt = priorAttempts[priorAttempts.length - 1]
    const attemptNumber = (lastAttempt?.attemptNumber ?? 0) + 1
    const attemptId = this.createId()
    const attemptStartedAt = this.now()

    this.database.transaction(() => {
      this.database.connection
        .prepare(
          `INSERT INTO goal_attempts (
             id, goal_id, attempt_number, run_id, status, steps_used, duration_ms,
             verification_summary, receipt_sha256, started_at, finished_at
           ) VALUES (?, ?, ?, NULL, 'running', 0, 0, NULL, NULL, ?, NULL)`
        )
        .run(attemptId, goalId, attemptNumber, attemptStartedAt)
    })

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
      const committed = this.database.transaction(() => {
        const db = this.database.connection
        const now = this.now()
        const txId = beginTx(db, {
          sessionId: goal.sessionId,
          actor: 'system',
          op: 'goal_state_changed',
          now
        })
        const summary = 'Child turn left unknown tool outcomes requiring reconciliation.'
        db.prepare(
          `UPDATE goal_attempts
           SET run_id = ?,
               status = 'waiting_reconciliation',
               steps_used = ?,
               duration_ms = ?,
               verification_summary = ?,
               finished_at = ?
           WHERE id = ?`
        ).run(runId, stepsDelta, activeTurnDurationMs, summary, now, attemptId)
        db.prepare(
          `UPDATE goals
           SET status = 'waiting_reconciliation',
               spent_turns = spent_turns + 1,
               spent_steps = spent_steps + ?,
               spent_duration_ms = spent_duration_ms + ?,
               spent_cost_usd = spent_cost_usd + ?,
               last_error = ?,
               updated_tx = ?,
               updated_at = ?
           WHERE id = ?`
        ).run(stepsDelta, activeTurnDurationMs, costDelta, summary, txId, now, goalId)
        const updatedGoal = this.requireGoal(goalId)
        const updatedAttempt = this.getAttemptRow(attemptId)
        return {
          goal: updatedGoal,
          attempt: updatedAttempt ? toGoalAttemptRecord(updatedAttempt) : undefined
        }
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
      const committed = this.database.transaction(() => {
        const db = this.database.connection
        const now = this.now()
        const txId = beginTx(db, {
          sessionId: goal.sessionId,
          actor: 'system',
          op: 'goal_state_changed',
          now
        })
        db.prepare(
          `UPDATE goal_attempts
           SET run_id = ?,
               status = 'waiting_approval',
               steps_used = ?,
               duration_ms = ?,
               verification_summary = ?,
               finished_at = ?
           WHERE id = ?`
        ).run(runId, stepsDelta, activeTurnDurationMs, reason, now, attemptId)
        db.prepare(
          `UPDATE goals
           SET status = ?,
               spent_turns = spent_turns + 1,
               spent_steps = spent_steps + ?,
               spent_duration_ms = spent_duration_ms + ?,
               spent_cost_usd = spent_cost_usd + ?,
               last_error = ?,
               updated_tx = ?,
               updated_at = ?
           WHERE id = ?`
        ).run(nextStatus, stepsDelta, activeTurnDurationMs, costDelta, reason, txId, now, goalId)
        return {
          goal: this.requireGoal(goalId),
          attempt: this.getAttemptRow(attemptId)
        }
      })
      return buildGoalStepResult({
        goal: committed.goal,
        attempt: committed.attempt ? toGoalAttemptRecord(committed.attempt) : undefined,
        stopped: true,
        stopReason: nextStatus
      })
    }

    if (turnResult.outcome === 'cancelled') {
      const reason = turnResult.reason ?? 'Goal attempt cancelled.'
      const committed = this.database.transaction(() => {
        const db = this.database.connection
        const now = this.now()
        const txId = beginTx(db, {
          sessionId: goal.sessionId,
          actor: 'system',
          op: 'goal_state_changed',
          now
        })
        db.prepare(
          `UPDATE goal_attempts
           SET run_id = ?,
               status = 'cancelled',
               steps_used = ?,
               duration_ms = ?,
               verification_summary = ?,
               finished_at = ?
           WHERE id = ?`
        ).run(runId, stepsDelta, activeTurnDurationMs, reason, now, attemptId)
        db.prepare(
          `UPDATE goals
           SET status = 'cancelled',
               spent_turns = spent_turns + 1,
               spent_steps = spent_steps + ?,
               spent_duration_ms = spent_duration_ms + ?,
               spent_cost_usd = spent_cost_usd + ?,
               last_error = ?,
               updated_tx = ?,
               updated_at = ?
           WHERE id = ?`
        ).run(stepsDelta, activeTurnDurationMs, costDelta, reason, txId, now, goalId)
        return {
          goal: this.requireGoal(goalId),
          attempt: this.getAttemptRow(attemptId)
        }
      })
      return buildGoalStepResult({
        goal: committed.goal,
        attempt: committed.attempt ? toGoalAttemptRecord(committed.attempt) : undefined,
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
      const committed = this.database.transaction(() => {
        const db = this.database.connection
        const now = this.now()
        const txId = beginTx(db, {
          sessionId: goal.sessionId,
          actor: 'system',
          op: 'goal_state_changed',
          now
        })
        db.prepare(
          `UPDATE goal_attempts
           SET run_id = ?,
               status = 'failed',
               steps_used = ?,
               duration_ms = ?,
               verification_summary = ?,
               finished_at = ?
           WHERE id = ?`
        ).run(runId, stepsDelta, activeTurnDurationMs, turnResult.error, now, attemptId)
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
          nextStatus,
          nextSpentTurns,
          nextSpentSteps,
          nextSpentDurationMs,
          nextSpentCostUsd,
          nextFailures,
          postBudgetReason ?? turnResult.error,
          txId,
          now,
          goalId
        )
        return {
          goal: this.requireGoal(goalId),
          attempt: this.getAttemptRow(attemptId)
        }
      })
      return buildGoalStepResult({
        goal: committed.goal,
        attempt: committed.attempt ? toGoalAttemptRecord(committed.attempt) : undefined,
        stopped: postBudgetReason !== null,
        stopReason: postBudgetReason !== null ? 'budget_exceeded' : 'continue',
        budgetReason: postBudgetReason ?? undefined
      })
    }

    // 5. Run independent deterministic verification and seal RuntimeVerdictReceipt.
    this.transitionGoalStatus(goalId, 'verifying', goal.lastError)

    const claimedTreeSha = turnResult.claimedTreeSha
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
        const cancelled = this.cancelGoal(goalId, 'Goal cancelled during verification.')
        const attempt = this.getAttemptRow(attemptId)
        return attempt
          ? {
              goal: cancelled,
              attempt: toGoalAttemptRecord(attempt),
              stopped: true,
              stopReason: 'cancelled'
            }
          : {
              goal: cancelled,
              stopped: true,
              stopReason: 'cancelled'
            }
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

    const finishedAt = this.now()
    const totalActiveDurationMs =
      activeTurnDurationMs + clampNonNegativeInt(verification.durationMs ?? 0)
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

    const nextSpentTurns = goal.spentTurns + 1
    const nextSpentSteps = goal.spentSteps + stepsDelta
    const nextSpentDurationMs = goal.spentDurationMs + totalActiveDurationMs
    const nextSpentCostUsd = goal.spentCostUsd + costDelta

    // 6. Commit verification outcome atomically.
    if (receiptVerification.valid) {
      const committed = this.database.transaction(() => {
        const db = this.database.connection
        const txId = beginTx(db, {
          sessionId: goal.sessionId,
          actor: 'system',
          op: 'goal_state_changed',
          now: finishedAt
        })
        const summary = verification.summary ?? 'All required checks verified.'
        db.prepare(
          `UPDATE goal_attempts
           SET run_id = ?,
               status = 'verified',
               steps_used = ?,
               duration_ms = ?,
               verification_summary = ?,
               receipt_sha256 = ?,
               finished_at = ?
           WHERE id = ?`
        ).run(
          runId,
          stepsDelta,
          totalActiveDurationMs,
          summary,
          receipt.receiptSha256,
          finishedAt,
          attemptId
        )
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
          nextSpentTurns,
          nextSpentSteps,
          nextSpentDurationMs,
          nextSpentCostUsd,
          JSON.stringify(receipt),
          txId,
          finishedAt,
          goalId
        )
        return {
          goal: this.requireGoal(goalId),
          attempt: this.getAttemptRow(attemptId)
        }
      })

      return buildGoalStepResult({
        goal: committed.goal,
        attempt: committed.attempt ? toGoalAttemptRecord(committed.attempt) : undefined,
        receipt,
        receiptVerification,
        stopped: true,
        stopReason: 'completed'
      })
    }

    const nextFailures = goal.consecutiveFailures + 1
    const failureParts: string[] = []
    if (verification.summary && verification.summary.trim().length > 0) {
      failureParts.push(verification.summary.trim())
    }
    if (receiptVerification.reasons.length > 0) {
      failureParts.push(receiptVerification.reasons.join(' '))
    }
    const failureSummary =
      failureParts.length > 0 ? failureParts.join(' ') : 'Deterministic verification failed.'

    const postBudgetReason = evaluateBudgetOrStagnation(
      nextSpentTurns,
      nextSpentSteps,
      nextSpentDurationMs,
      nextSpentCostUsd,
      nextFailures,
      goal.budget
    )
    const nextStatus: GoalStatus = postBudgetReason !== null ? 'paused' : 'active'

    const committed = this.database.transaction(() => {
      const db = this.database.connection
      const txId = beginTx(db, {
        sessionId: goal.sessionId,
        actor: 'system',
        op: 'goal_state_changed',
        now: finishedAt
      })
      db.prepare(
        `UPDATE goal_attempts
         SET run_id = ?,
             status = 'verification_failed',
             steps_used = ?,
             duration_ms = ?,
             verification_summary = ?,
             receipt_sha256 = ?,
             finished_at = ?
         WHERE id = ?`
      ).run(
        runId,
        stepsDelta,
        totalActiveDurationMs,
        failureSummary,
        receipt.receiptSha256,
        finishedAt,
        attemptId
      )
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
        nextStatus,
        nextSpentTurns,
        nextSpentSteps,
        nextSpentDurationMs,
        nextSpentCostUsd,
        nextFailures,
        postBudgetReason ?? failureSummary,
        txId,
        finishedAt,
        goalId
      )
      return {
        goal: this.requireGoal(goalId),
        attempt: this.getAttemptRow(attemptId)
      }
    })

    return buildGoalStepResult({
      goal: committed.goal,
      attempt: committed.attempt ? toGoalAttemptRecord(committed.attempt) : undefined,
      receipt,
      receiptVerification,
      stopped: postBudgetReason !== null,
      stopReason: postBudgetReason !== null ? 'budget_exceeded' : 'continue',
      budgetReason: postBudgetReason ?? undefined
    })
  }

  async runGoalUntilStop(
    goalId: string,
    driver: GoalExecutionDriver,
    signal: AbortSignal
  ): Promise<GoalRunSummary> {
    const attempts: GoalAttemptRecord[] = []
    const initial = this.requireGoal(goalId)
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

export type {
  CreateGoalInput,
  GoalAttemptRecord,
  GoalAttemptStatus,
  GoalBudget,
  GoalExecutionDriver,
  GoalRecord,
  GoalRunnerOptions,
  GoalRunSummary,
  GoalStatus,
  GoalStepResult,
  GoalStopReason,
  GoalTurnRequest,
  GoalTurnResult,
  GoalVerificationOutput,
  GoalVerificationRequest,
  ListGoalsOptions,
  RecoveredGoalsSummary,
  ResumeGoalOptions,
  RuntimeVerdictReceipt
}
export {
  DEFAULT_GOAL_BUDGET,
  GoalAttemptStatusSchema,
  GoalBudgetSchema,
  GoalRunner,
  GoalStatusSchema,
  RuntimeVerdictReceiptSchema
}
