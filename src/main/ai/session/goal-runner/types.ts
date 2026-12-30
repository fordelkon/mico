import type { SessionDatabase } from '@main/data/sessions/database'
import type {
  VerdictReceipt,
  VerdictReceiptCheck,
  VerdictReceiptVerification
} from '@mico/agent-runtime'
import * as z from 'zod'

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

function goalRequestId(attemptId: string): string {
  return 'research-goal:' + attemptId
}

export {
  DEFAULT_BRANCH_ID,
  DEFAULT_GOAL_BUDGET,
  GoalAttemptStatusSchema,
  GoalBudgetSchema,
  GoalStatusSchema,
  goalRequestId,
  RuntimeVerdictReceiptSchema,
  StringArraySchema,
  TERMINAL_GOAL_STATUSES
}
export type {
  CreateGoalInput,
  GoalAttemptRecord,
  GoalAttemptRow,
  GoalAttemptStatus,
  GoalBudget,
  GoalExecutionDriver,
  GoalRecord,
  GoalRow,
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
