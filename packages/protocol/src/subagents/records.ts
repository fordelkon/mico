import type { JsonObject, JsonValue } from '../primitives/json'
import type { ApprovalMode, SandboxMode } from '../permissions/permissions'

/** Default step and timeout budgets for writable workers and desktop agent settings. */
const DEFAULT_SUBAGENT_STEPS = 24
const DEFAULT_SUBAGENT_TIMEOUT_SECONDS = 600
/** Hard cap matching the Microsoft multi-agent handoff cliff (>4 handoffs degrades reliability). */
const MAX_DELEGATION_DEPTH = 4
/** Concurrent workers per session, independent of the optional per-turn start limit. */
const DEFAULT_SUBAGENT_MAX_ACTIVE_WORKERS = 8
/** Upper bounds for a single assignment, including overrides requested by the model. */
const MAX_SUBAGENT_STEPS = 200
const MAX_SUBAGENT_TIMEOUT_SECONDS = 14_400
/** Outputs exceeding 8 KiB spill to CAS via an artifact handle with a bounded preview. */
const SUBAGENT_SPILL_BYTES = 8 * 1024
/** Inline preview ceiling when a worker report spills to CAS. */
const SUBAGENT_PREVIEW_CHARS = 2_048
/** Maximum number of workspace-relative owned path/glob leases per writable subagent call. */
const MAX_OWNED_PATHS = 32
/** Maximum character length for a writable subagent's patch verification command. */
const MAX_VERIFY_COMMAND_CHARS = 1_024

const BUILTIN_SUBAGENT_ROLES = ['explorer', 'planner', 'verifier', 'adversary', 'coder'] as const
const SUBAGENT_CONTEXT_MODES = ['isolated', 'fork'] as const
const SUBAGENT_ISOLATION_MODES = ['shared-readonly', 'shared-workspace', 'worktree'] as const
const SUBAGENT_MERGE_MODES = ['auto', 'manual'] as const
const SUBAGENT_OUTPUT_FORMATS = ['markdown', 'json'] as const
const SUBAGENT_SEND_INTENTS = ['inform', 'steer', 'ask', 'reply', 'resume'] as const
const SUBAGENT_MESSAGE_KINDS = ['note', 'finding', 'coordinate', 'question', 'blocked'] as const
const SUBAGENT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const ACTIVE_SUBAGENT_RUN_STATES = [
  'queued',
  'running',
  'waiting_approval',
  'waiting_parent',
  'wrapping_up'
] as const
const SETTLED_SUBAGENT_RUN_STATES = [
  'needs_decision',
  'partial_budget',
  'waiting_merge',
  'completed',
  'failed',
  'timeout',
  'aborted',
  'merged',
  'discarded'
] as const
const SUBAGENT_RUN_STATES = [...ACTIVE_SUBAGENT_RUN_STATES, ...SETTLED_SUBAGENT_RUN_STATES] as const
const SUBAGENT_WORKTREE_STATES = [
  'none',
  'active',
  'ready_for_merge',
  'merged',
  'conflict',
  'discarded'
] as const
const SUBAGENT_EVENT_KINDS = [
  'spawned',
  'state_changed',
  'tool_call',
  'approval_requested',
  'approval_resolved',
  'message_sent',
  'progress',
  'budget_warning',
  'worktree_updated',
  'completed',
  'failed',
  'aborted'
] as const
const SUBAGENT_STREAM_DELTA_KINDS = [
  'text',
  'reasoning',
  'output',
  'stdout',
  'stderr',
  'preview'
] as const
const SUBAGENT_PREMISE_KINDS = ['checked', 'memory', 'hypothesis'] as const
const SUBAGENT_FORK_FALLBACK_REASONS = [
  'heterogeneous_model',
  'cold_cache',
  'missing_context',
  'fork_disabled'
] as const

type SubagentRoleId = string
type SubagentContextMode = (typeof SUBAGENT_CONTEXT_MODES)[number]
type SubagentIsolationMode = (typeof SUBAGENT_ISOLATION_MODES)[number]
type SubagentMergeMode = (typeof SUBAGENT_MERGE_MODES)[number]
type SubagentOutputFormat = (typeof SUBAGENT_OUTPUT_FORMATS)[number]
type SubagentMessageKind = (typeof SUBAGENT_MESSAGE_KINDS)[number]
type SubagentRunState = (typeof SUBAGENT_RUN_STATES)[number]
type SubagentWorktreeState = (typeof SUBAGENT_WORKTREE_STATES)[number]
type SubagentEventKind = (typeof SUBAGENT_EVENT_KINDS)[number]
type SubagentStreamDeltaKind = (typeof SUBAGENT_STREAM_DELTA_KINDS)[number]
type SubagentPremiseKind = (typeof SUBAGENT_PREMISE_KINDS)[number]
type SubagentForkFallbackReason = (typeof SUBAGENT_FORK_FALLBACK_REASONS)[number]

type SubagentPremise = {
  kind: SubagentPremiseKind
  source: string
  claim: string
}

type SubagentMcpGate = {
  readOnlyOnly?: boolean
  excludeDestructive?: boolean
}

type SubagentDelegationCapability = false | { maxDepth: number }

type SubagentUsage = {
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  stepsWithUsage: number
}

type SubagentBudgetSnapshot = {
  stepsUsed: number
  /** Zero means the worker has no step limit. */
  maxSteps: number
  toolCallsUsed: number
  /** Zero means the worker has no tool call limit. */
  maxToolCalls: number
  inputTokensUsed: number
  maxInputTokens: number
  elapsedMs: number
  /** Zero means the assignment has no active-time limit. */
  timeoutMs: number
}

type SubagentWorktreeDiffStat = {
  filesChanged: number
  insertions: number
  deletions: number
  paths: string[]
}

type SubagentWorktreeInfo = {
  state: SubagentWorktreeState
  worktreePath?: string
  branchName?: string
  baseCommit?: string
  headCommit?: string
  ownedPaths?: string[]
  diffStat?: SubagentWorktreeDiffStat
  conflictFiles?: string[]
  mergePolicy: SubagentMergeMode
}

type SubagentRunRecord = {
  runId: string
  /** Identifies the current assignment within a resumable run when coordination is enabled. */
  assignmentId?: string
  sessionId: string
  parentRunId?: string
  parentToolCallId?: string
  role: SubagentRoleId
  title?: string
  taskNodeId?: string
  task: string
  premises?: SubagentPremise[]
  state: SubagentRunState
  contextMode: SubagentContextMode
  effectiveContextMode?: SubagentContextMode
  forkFallbackReason?: SubagentForkFallbackReason
  isolationMode: SubagentIsolationMode
  sandboxMode: SandboxMode
  approvalMode: ApprovalMode
  delegationDepth: number
  modelKey?: string
  budget: SubagentBudgetSnapshot
  usage: SubagentUsage
  worktree?: SubagentWorktreeInfo
  pendingApprovalId?: string
  summary?: string
  artifactHandle?: string
  structuredOutput?: JsonValue
  error?: string
  createdAt: number
  startedAt?: number
  updatedAt: number
  finishedAt?: number
}

type SubagentEventRecord = {
  id: string
  runId: string
  sessionId: string
  role: SubagentRoleId
  kind: SubagentEventKind
  state?: SubagentRunState
  message?: string
  toolCallId?: string
  toolName?: string
  approvalId?: string
  payload?: JsonObject
  timestamp: number
}

type SubagentStreamEvent =
  | {
      type: 'run_snapshot'
      run: SubagentRunRecord
    }
  | {
      type: 'event'
      event: SubagentEventRecord
    }
  | {
      type: 'output_delta'
      runId: string
      stream?: SubagentStreamDeltaKind
      toolCallId?: string
      delta: string
      timestamp: number
    }

function isActiveSubagentState(state: SubagentRunState): boolean {
  return ACTIVE_SUBAGENT_RUN_STATES.some((active) => active === state)
}

/** A settled assignment has stopped executing. Its worker may still resume or await review. */
function isSettledSubagentState(state: SubagentRunState): boolean {
  return SETTLED_SUBAGENT_RUN_STATES.some((settled) => settled === state)
}

export type {
  SubagentBudgetSnapshot,
  SubagentContextMode,
  SubagentDelegationCapability,
  SubagentEventKind,
  SubagentEventRecord,
  SubagentForkFallbackReason,
  SubagentIsolationMode,
  SubagentMcpGate,
  SubagentMergeMode,
  SubagentMessageKind,
  SubagentOutputFormat,
  SubagentPremise,
  SubagentRoleId,
  SubagentRunRecord,
  SubagentRunState,
  SubagentStreamDeltaKind,
  SubagentStreamEvent,
  SubagentUsage,
  SubagentWorktreeDiffStat,
  SubagentWorktreeInfo,
  SubagentWorktreeState
}
export {
  ACTIVE_SUBAGENT_RUN_STATES,
  BUILTIN_SUBAGENT_ROLES,
  DEFAULT_SUBAGENT_MAX_ACTIVE_WORKERS,
  DEFAULT_SUBAGENT_STEPS,
  DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
  isActiveSubagentState,
  isSettledSubagentState,
  MAX_DELEGATION_DEPTH,
  MAX_OWNED_PATHS,
  MAX_SUBAGENT_STEPS,
  MAX_SUBAGENT_TIMEOUT_SECONDS,
  MAX_VERIFY_COMMAND_CHARS,
  SUBAGENT_CONTEXT_MODES,
  SUBAGENT_EVENT_KINDS,
  SUBAGENT_FORK_FALLBACK_REASONS,
  SUBAGENT_ISOLATION_MODES,
  SUBAGENT_KEY_PATTERN,
  SUBAGENT_MERGE_MODES,
  SUBAGENT_MESSAGE_KINDS,
  SUBAGENT_OUTPUT_FORMATS,
  SUBAGENT_PREMISE_KINDS,
  SUBAGENT_PREVIEW_CHARS,
  SUBAGENT_RUN_STATES,
  SUBAGENT_SEND_INTENTS,
  SUBAGENT_SPILL_BYTES,
  SUBAGENT_STREAM_DELTA_KINDS,
  SUBAGENT_WORKTREE_STATES
}
