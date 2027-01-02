import { canonicalJsonFromUnknown } from '@main/data/canonical-json'
import type { SessionDatabase } from '@main/data/sessions/database'
import type { ChatProviderMessage, ChatProviderTool, JsonValue } from '@mico/ai-providers'
import type { SubagentWorkerHistorySnapshot } from '@mico/coding-agent'
import type {
  ApprovalMode,
  JsonObject,
  SandboxMode,
  SubagentContextMode,
  SubagentEventKind,
  SubagentForkFallbackReason,
  SubagentIsolationMode,
  SubagentMergeMode,
  SubagentPremise,
  SubagentRoleId,
  SubagentRunRecord,
  SubagentRunState,
  SubagentWorktreeDiffStat,
  SubagentWorktreeInfo,
  SubagentWorktreeState
} from '@mico/protocol'
import {
  SubagentContextModeSchema,
  SubagentOutputFormatSchema,
  SubagentPremiseSchema,
  SubagentWorktreeDiffStatSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'
import type { SessionEventLog } from '../persistence/event-log'
import { StringArraySchema } from '../persistence/primitives'

const EVENT_PAYLOAD_INLINE_MAX_BYTES = 8 * 1024

const INTERRUPTED_RECOVERY_ERROR =
  'Interrupted during previous session lifecycle and recovered on startup.'

const PremisesArraySchema = z.array(SubagentPremiseSchema)
const NonNegativeIntSchema = z.number().int().nonnegative()

const SubagentWorkerHistorySnapshotSchema = z.strictObject({
  runId: z.string().min(1),
  role: z.string().min(1),
  outputFormat: SubagentOutputFormatSchema,
  effectiveContextMode: SubagentContextModeSchema,
  forkPrefix: z.array(z.custom<ChatProviderMessage>()),
  forkTools: z.array(z.custom<ChatProviderTool>()).optional(),
  forkSessionId: z.string().optional(),
  forkInputBudgetTokens: z.number().int().nonnegative().optional(),
  ownedPaths: z.array(z.string()).optional(),
  verifyCommand: z.string().optional(),
  messages: z.array(z.custom<ChatProviderMessage>()),
  updatedAt: z.number().int().nonnegative()
})

const SubagentWorkerHistoryEnvelopeV2Schema = SubagentWorkerHistorySnapshotSchema.partial({
  forkPrefix: true
}).extend({
  historyFormatVersion: z.literal(2),
  forkPrefixBlobDigest: z.string().min(1).optional(),
  forkToolsBlobDigest: z.string().min(1).optional()
})

interface SubagentRunsRepoDependencies {
  readonly database: SessionDatabase
  readonly createId: () => string
  readonly now: () => number
  readonly ownerId: string
  readonly eventLog: SessionEventLog
  readonly noticeFor?: (
    run: SubagentRunRecord
  ) => { key: string; text: string; policyKey: string } | undefined
}

type SubagentRunDetailVersion = {
  readonly updatedTx: number
  readonly lastEventSeq: number
  readonly historyBlobDigest: string | null
}

type SubagentRunRow = {
  id: string
  assignment_id: string | null
  session_id: string
  branch_id: string
  parent_run_id: string | null
  parent_subagent_run_id: string | null
  parent_tool_call_id: string | null
  role: SubagentRoleId
  role_name: string | null
  task_node_id: string | null
  task: string
  premises_json: string | null
  state: SubagentRunState
  delegation_depth: number
  context_mode: SubagentContextMode
  effective_context_mode: SubagentContextMode | null
  fork_fallback_reason: SubagentForkFallbackReason | null
  isolation_mode: SubagentIsolationMode
  sandbox_mode: SandboxMode
  approval_mode: ApprovalMode
  model_key: string | null
  provider_id: string | null
  model_id: string | null
  thinking_effort: string | null
  max_steps: number
  steps_used: number
  max_tool_calls: number
  tool_calls_used: number
  max_input_tokens: number
  input_tokens_used: number
  timeout_ms: number
  elapsed_ms: number
  approval_wait_ms: number
  soft_warned_at_step: number | null
  input_tokens: number
  cached_input_tokens: number
  cache_write_tokens: number
  output_tokens: number
  reasoning_tokens: number
  total_tokens: number
  steps_with_usage: number
  summary_preview: string | null
  artifact_handle: string | null
  structured_output_json: string | null
  error: string | null
  worktree_state: SubagentWorktreeState
  worktree_path: string | null
  worktree_branch: string | null
  base_commit_sha: string | null
  head_commit_sha: string | null
  merge_policy: SubagentMergeMode | null
  owned_paths_json: string | null
  touched_files_json: string | null
  verify_command: string | null
  verify_passed: number | null
  diff_stat_json: string | null
  conflict_files_json: string | null
  history_blob_digest: string | null
  pending_approval_id: string | null
  last_event_seq: number
  created_tx: number
  updated_tx: number
  created_at: number
  started_at: number | null
  updated_at: number
  finished_at: number | null
}

type SubagentEventRow = {
  id: string
  subagent_run_id: string
  session_id: string
  seq: number
  kind: SubagentEventKind
  state: SubagentRunState | null
  role: SubagentRoleId | null
  run_role: SubagentRoleId
  step_index: number | null
  tool_call_id: string | null
  tool_name: string | null
  approval_id: string | null
  summary: string | null
  payload_json: string | null
  payload_blob_digest: string | null
  created_at: number
}

type SubagentSteeringRow = {
  id: string
  subagent_run_id: string
  session_id: string
  text: string
  created_at: number
}

type SerializedWorktreeColumns = {
  worktreeState: SubagentWorktreeState
  worktreePath: string | null
  worktreeBranch: string | null
  baseCommitSha: string | null
  headCommitSha: string | null
  mergePolicy: SubagentMergeMode | null
  ownedPathsJson: string | null
  touchedFilesJson: string | null
  diffStatJson: string | null
  conflictFilesJson: string | null
}

type SerializableSubagentValue =
  | JsonValue
  | SubagentWorkerHistorySnapshot
  | readonly SubagentPremise[]
  | SubagentWorktreeDiffStat
  | readonly string[]

type ParsedModelKey = {
  providerId: string | null
  modelId: string | null
}

function serializeSubagentCanonical(value: SerializableSubagentValue): string {
  return canonicalJsonFromUnknown(value)
}

function splitModelKey(modelKey: string | undefined): ParsedModelKey {
  if (!modelKey) return { providerId: null, modelId: null }
  const separatorIndex = modelKey.indexOf(':')
  if (separatorIndex <= 0 || separatorIndex >= modelKey.length - 1) {
    return { providerId: null, modelId: null }
  }
  return {
    providerId: modelKey.slice(0, separatorIndex),
    modelId: modelKey.slice(separatorIndex + 1)
  }
}

function serializeWorktreeColumns(
  worktree: SubagentWorktreeInfo | undefined
): SerializedWorktreeColumns {
  if (!worktree) {
    return {
      worktreeState: 'none',
      worktreePath: null,
      worktreeBranch: null,
      baseCommitSha: null,
      headCommitSha: null,
      mergePolicy: null,
      ownedPathsJson: null,
      touchedFilesJson: null,
      diffStatJson: null,
      conflictFilesJson: null
    }
  }
  return {
    worktreeState: worktree.state,
    worktreePath: worktree.worktreePath ?? null,
    worktreeBranch: worktree.branchName ?? null,
    baseCommitSha: worktree.baseCommit ?? null,
    headCommitSha: worktree.headCommit ?? null,
    mergePolicy: worktree.mergePolicy,
    ownedPathsJson:
      worktree.ownedPaths !== undefined ? serializeSubagentCanonical(worktree.ownedPaths) : null,
    touchedFilesJson:
      worktree.diffStat !== undefined ? serializeSubagentCanonical(worktree.diffStat.paths) : null,
    diffStatJson:
      worktree.diffStat !== undefined ? serializeSubagentCanonical(worktree.diffStat) : null,
    conflictFilesJson:
      worktree.conflictFiles !== undefined
        ? serializeSubagentCanonical(worktree.conflictFiles)
        : null
  }
}

function existingWorktreeColumns(row: SubagentRunRow): SerializedWorktreeColumns {
  return {
    worktreeState: row.worktree_state,
    worktreePath: row.worktree_path,
    worktreeBranch: row.worktree_branch,
    baseCommitSha: row.base_commit_sha,
    headCommitSha: row.head_commit_sha,
    mergePolicy: row.merge_policy,
    ownedPathsJson: row.owned_paths_json,
    touchedFilesJson: row.touched_files_json,
    diffStatJson: row.diff_stat_json,
    conflictFilesJson: row.conflict_files_json
  }
}

function parseOptionalPremises(raw: string | null): SubagentPremise[] | undefined {
  if (raw === null) return undefined
  return PremisesArraySchema.parse(JSON.parse(raw))
}

function parseOptionalStringArray(raw: string | null): string[] | undefined {
  if (raw === null) return undefined
  return StringArraySchema.parse(JSON.parse(raw))
}

function parseOptionalDiffStat(raw: string | null): SubagentWorktreeDiffStat | undefined {
  if (raw === null) return undefined
  return SubagentWorktreeDiffStatSchema.parse(JSON.parse(raw))
}

function parseOptionalJsonValue(raw: string | null): JsonValue | undefined {
  if (raw === null) return undefined
  return z.json().parse(JSON.parse(raw))
}

function toWorktreeInfo(row: SubagentRunRow): SubagentWorktreeInfo | undefined {
  const hasWorktree =
    row.worktree_state !== 'none' ||
    row.worktree_path !== null ||
    row.worktree_branch !== null ||
    row.merge_policy !== null
  if (!hasWorktree) return undefined

  const info: SubagentWorktreeInfo = {
    state: row.worktree_state,
    mergePolicy: row.merge_policy ?? 'manual'
  }
  if (row.worktree_path !== null) info.worktreePath = row.worktree_path
  if (row.worktree_branch !== null) info.branchName = row.worktree_branch
  if (row.base_commit_sha !== null) info.baseCommit = row.base_commit_sha
  if (row.head_commit_sha !== null) info.headCommit = row.head_commit_sha
  const ownedPaths = parseOptionalStringArray(row.owned_paths_json)
  if (ownedPaths !== undefined) info.ownedPaths = ownedPaths
  const diffStat = parseOptionalDiffStat(row.diff_stat_json)
  if (diffStat !== undefined) info.diffStat = diffStat
  const conflictFiles = parseOptionalStringArray(row.conflict_files_json)
  if (conflictFiles !== undefined) info.conflictFiles = conflictFiles
  return info
}

function toSubagentRunRecord(row: SubagentRunRow): SubagentRunRecord {
  const record: SubagentRunRecord = {
    runId: row.id,
    sessionId: row.session_id,
    role: row.role,
    task: row.task,
    state: row.state,
    contextMode: row.context_mode,
    isolationMode: row.isolation_mode,
    sandboxMode: row.sandbox_mode,
    approvalMode: row.approval_mode,
    delegationDepth: row.delegation_depth,
    budget: {
      stepsUsed: row.steps_used,
      maxSteps: row.max_steps,
      toolCallsUsed: row.tool_calls_used,
      maxToolCalls: row.max_tool_calls,
      inputTokensUsed: row.input_tokens_used,
      maxInputTokens: row.max_input_tokens,
      elapsedMs: row.elapsed_ms,
      timeoutMs: row.timeout_ms
    },
    usage: {
      inputTokens: row.input_tokens,
      cachedInputTokens: row.cached_input_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      outputTokens: row.output_tokens,
      reasoningTokens: row.reasoning_tokens,
      totalTokens: row.total_tokens,
      stepsWithUsage: row.steps_with_usage
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }

  const parentRunId = row.parent_subagent_run_id ?? row.parent_run_id
  if (row.assignment_id !== null) record.assignmentId = row.assignment_id
  if (parentRunId !== null) record.parentRunId = parentRunId
  if (row.parent_tool_call_id !== null) record.parentToolCallId = row.parent_tool_call_id
  if (row.role_name !== null) record.title = row.role_name
  if (row.task_node_id !== null) record.taskNodeId = row.task_node_id
  const premises = parseOptionalPremises(row.premises_json)
  if (premises !== undefined) record.premises = premises
  if (row.effective_context_mode !== null) {
    record.effectiveContextMode = row.effective_context_mode
  }
  if (row.fork_fallback_reason !== null) {
    record.forkFallbackReason = row.fork_fallback_reason
  }
  if (row.model_key !== null) record.modelKey = row.model_key
  const worktree = toWorktreeInfo(row)
  if (worktree !== undefined) record.worktree = worktree
  if (row.pending_approval_id !== null) record.pendingApprovalId = row.pending_approval_id
  if (row.summary_preview !== null) record.summary = row.summary_preview
  if (row.artifact_handle !== null) record.artifactHandle = row.artifact_handle
  const structuredOutput = parseOptionalJsonValue(row.structured_output_json)
  if (structuredOutput !== undefined) record.structuredOutput = structuredOutput
  if (row.error !== null) record.error = row.error
  if (row.started_at !== null) record.startedAt = row.started_at
  if (row.finished_at !== null) record.finishedAt = row.finished_at

  return record
}

function extractStepIndex(payload: JsonObject | undefined): number | null {
  if (!payload) return null
  const candidate = payload['stepIndex'] ?? payload['step']
  const parsed = NonNegativeIntSchema.safeParse(candidate)
  return parsed.success ? parsed.data : null
}

export type {
  ParsedModelKey,
  SerializableSubagentValue,
  SerializedWorktreeColumns,
  SubagentEventRow,
  SubagentRunDetailVersion,
  SubagentRunRow,
  SubagentRunsRepoDependencies,
  SubagentSteeringRow
}
export {
  EVENT_PAYLOAD_INLINE_MAX_BYTES,
  existingWorktreeColumns,
  extractStepIndex,
  INTERRUPTED_RECOVERY_ERROR,
  SubagentWorkerHistoryEnvelopeV2Schema,
  SubagentWorkerHistorySnapshotSchema,
  serializeSubagentCanonical,
  serializeWorktreeColumns,
  splitModelKey,
  toSubagentRunRecord,
  toWorktreeInfo
}
