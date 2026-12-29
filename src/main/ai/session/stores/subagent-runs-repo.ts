import { createHash } from 'node:crypto'

import { canonicalJsonFromUnknown } from '@main/data/canonical-json'
import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import type { ChatProviderMessage, ChatProviderTool, JsonValue } from '@mico/ai-providers'
import type {
  ApprovalMode,
  JsonObject,
  SandboxMode,
  SubagentBudgetSnapshot,
  SubagentContextMode,
  SubagentEventKind,
  SubagentEventRecord,
  SubagentForkFallbackReason,
  SubagentIsolationMode,
  SubagentMergeMode,
  SubagentOutputFormat,
  SubagentPremise,
  SubagentRoleId,
  SubagentRunRecord,
  SubagentRunState,
  SubagentUsage,
  SubagentWorktreeDiffStat,
  SubagentWorktreeInfo,
  SubagentWorktreeState
} from '@mico/protocol'
import {
  ACTIVE_SUBAGENT_RUN_STATES,
  attenuateApprovalMode,
  attenuateSandboxMode
} from '@mico/protocol'
import {
  SubagentContextModeSchema,
  SubagentOutputFormatSchema,
  SubagentPremiseSchema,
  SubagentWorktreeDiffStatSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'
import { readVerifiedBlob } from '../journal/event-integrity'
import type { SessionEventLog } from '../journal/event-log'

const EVENT_PAYLOAD_INLINE_MAX_BYTES = 8 * 1024

const INTERRUPTED_RECOVERY_ERROR =
  'Interrupted during previous session lifecycle and recovered on startup.'

const StringArraySchema = z.array(z.string())
const PremisesArraySchema = z.array(SubagentPremiseSchema)
const JsonObjectSchema = z.record(z.string(), z.json())
const NonNegativeIntSchema = z.number().int().nonnegative()

const SubagentWorkerHistorySnapshotSchema = z.strictObject({
  runId: z.string().min(1),
  workerId: z.string().min(1),
  role: z.string().min(1),
  outputFormat: SubagentOutputFormatSchema.optional(),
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

const SubagentWorkerHistoryEnvelopeV2Schema = z.strictObject({
  historyFormatVersion: z.literal(2),
  runId: z.string().min(1),
  workerId: z.string().min(1),
  role: z.string().min(1),
  outputFormat: SubagentOutputFormatSchema.optional(),
  effectiveContextMode: SubagentContextModeSchema,
  forkPrefix: z.array(z.custom<ChatProviderMessage>()).optional(),
  forkPrefixBlobDigest: z.string().min(1).optional(),
  forkTools: z.array(z.custom<ChatProviderTool>()).optional(),
  forkToolsBlobDigest: z.string().min(1).optional(),
  forkSessionId: z.string().optional(),
  forkInputBudgetTokens: z.number().int().nonnegative().optional(),
  ownedPaths: z.array(z.string()).optional(),
  verifyCommand: z.string().optional(),
  messages: z.array(z.custom<ChatProviderMessage>()),
  updatedAt: z.number().int().nonnegative()
})

interface SubagentWorkerHistorySnapshot {
  readonly runId: string
  readonly workerId: string
  readonly role: SubagentRoleId
  readonly outputFormat?: SubagentOutputFormat
  readonly effectiveContextMode: SubagentContextMode
  readonly forkPrefix: readonly ChatProviderMessage[]
  readonly forkTools?: readonly ChatProviderTool[]
  readonly forkSessionId?: string
  readonly forkInputBudgetTokens?: number
  readonly ownedPaths?: readonly string[]
  readonly verifyCommand?: string
  readonly messages: readonly ChatProviderMessage[]
  readonly updatedAt: number
}

interface SubagentRunProgressUpdate {
  readonly state?: SubagentRunState
  readonly approvalMode?: ApprovalMode
  readonly sandboxMode?: SandboxMode
  readonly effectiveContextMode?: SubagentContextMode
  readonly forkFallbackReason?: SubagentForkFallbackReason
  readonly budget?: SubagentBudgetSnapshot
  readonly usage?: SubagentUsage
  readonly worktree?: SubagentWorktreeInfo
  readonly pendingApprovalId?: string | null
  readonly summary?: string
  readonly startedAt?: number
  readonly updatedAt: number
  readonly history?: SubagentWorkerHistorySnapshot
}

interface SubagentRunSettlement {
  readonly state: SubagentRunState
  readonly effectiveContextMode?: SubagentContextMode
  readonly forkFallbackReason?: SubagentForkFallbackReason
  readonly budget: SubagentBudgetSnapshot
  readonly usage: SubagentUsage
  readonly worktree?: SubagentWorktreeInfo
  readonly summary?: string
  readonly artifactHandle?: string
  readonly structuredOutput?: JsonValue
  readonly error?: string
  readonly finishedAt: number
  readonly updatedAt: number
  readonly history: SubagentWorkerHistorySnapshot
}

interface SubagentWorktreeStateUpdate {
  readonly state?: SubagentRunState
  readonly worktree: SubagentWorktreeInfo
  readonly summary?: string
  readonly error?: string
  readonly finishedAt?: number
  readonly updatedAt: number
}

interface SubagentSteeringEntry {
  readonly id: string
  readonly runId: string
  readonly message: string
  readonly disableTools?: boolean
  readonly createdAt: number
}

interface ListSubagentRunsFilter {
  readonly sessionId?: string
  readonly parentRunId?: string
  readonly states?: readonly SubagentRunState[]
}

interface ListSubagentEventsOptions {
  readonly limit?: number
  readonly afterTimestamp?: number
}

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

type SubagentRunRow = {
  id: string
  session_id: string
  branch_id: string
  parent_run_id: string | null
  parent_subagent_run_id: string | null
  parent_tool_call_id: string | null
  worker_id: string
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
  worker_id: string | null
  role: SubagentRoleId | null
  run_worker_id: string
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
  disable_tools: number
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

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function serializeSubagentCanonical(value: SerializableSubagentValue): string {
  return canonicalJsonFromUnknown(value)
}

type MemoizedForkSlice<T> = {
  readonly elements: readonly T[]
  readonly json: string
  readonly digest: string
}

const forkPrefixMemoByRef = new WeakMap<
  readonly ChatProviderMessage[],
  MemoizedForkSlice<ChatProviderMessage>
>()
const forkToolsMemoByRef = new WeakMap<
  readonly ChatProviderTool[],
  MemoizedForkSlice<ChatProviderTool>
>()

function shallowElementsMatch<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

type ParsedModelKey = {
  providerId: string | null
  modelId: string | null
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
    workerId: row.worker_id,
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

const MAX_MEMOIZED_FORK_RUNS = 256

/**
 * Owns durable MVCC + CAS persistence for `subagent_runs`, `subagent_events`,
 * and `subagent_steering`, matching `SubagentRunStorePort` for full-history
 * worker resumption, worktree merge/discard auditing, and crash recovery.
 */
class SubagentRunsRepo {
  private readonly forkSlicesByRunId = new Map<
    string,
    {
      prefix?: MemoizedForkSlice<ChatProviderMessage>
      tools?: MemoizedForkSlice<ChatProviderTool>
    }
  >()

  constructor(private readonly deps: SubagentRunsRepoDependencies) {}

  private ensureSessionPinnedForkBlob(
    sessionId: string,
    json: string,
    digest: string,
    txId: number,
    now: number
  ): string {
    const db = this.deps.database.connection
    const handle = `subagent-fork:${digest.slice(0, 32)}`
    const existingPin = prepareCached<[string, string], { blob_digest: string }>(
      db,
      'SELECT blob_digest FROM artifact_handles WHERE session_id = ? AND handle = ?'
    ).get(sessionId, handle)
    if (existingPin) return existingPin.blob_digest

    const blob = this.deps.eventLog.blobs.putText(json, {
      encoding: 'json',
      txId,
      now,
      precomputedDigest: digest
    })
    // Register session-scoped ownership without an `artifact_run_links` row so
    // `ArtifactHandleStore` queries never expose internal fork handles while
    // `DELETE FROM sessions` cascades `artifact_handles_ad` to decrement `blobs.ref_count`.
    prepareCached<[string, string, string, number, number, number, number]>(
      db,
      `INSERT INTO artifact_handles (
         session_id, handle, run_id, tool_call_id, tool_name, kind,
         blob_digest, l0_preview, byte_length, utf16_length,
         pinned_checkpoint_id, created_tx, created_at
       ) VALUES (?, ?, NULL, NULL, NULL, 'subagent_fork_context', ?, '', ?, ?, NULL, ?, ?)`
    ).run(sessionId, handle, blob.digest, blob.rawBytes, blob.utf16Length, txId, now)
    return blob.digest
  }

  private resolveMemoizedForkPrefix(
    runId: string,
    forkPrefix: readonly ChatProviderMessage[]
  ): MemoizedForkSlice<ChatProviderMessage> {
    const byRef = forkPrefixMemoByRef.get(forkPrefix)
    if (byRef) return byRef
    const byRun = this.forkSlicesByRunId.get(runId)?.prefix
    if (byRun && shallowElementsMatch(byRun.elements, forkPrefix)) {
      forkPrefixMemoByRef.set(forkPrefix, byRun)
      return byRun
    }
    const json = canonicalJsonFromUnknown(forkPrefix)
    const slice: MemoizedForkSlice<ChatProviderMessage> = {
      elements: forkPrefix,
      json,
      digest: sha256Text(json)
    }
    forkPrefixMemoByRef.set(forkPrefix, slice)
    const current = this.forkSlicesByRunId.get(runId) ?? {}
    if (
      !this.forkSlicesByRunId.has(runId) &&
      this.forkSlicesByRunId.size >= MAX_MEMOIZED_FORK_RUNS
    ) {
      const oldest = this.forkSlicesByRunId.keys().next().value
      if (oldest !== undefined) this.forkSlicesByRunId.delete(oldest)
    }
    this.forkSlicesByRunId.set(runId, { ...current, prefix: slice })
    return slice
  }

  private resolveMemoizedForkTools(
    runId: string,
    forkTools: readonly ChatProviderTool[]
  ): MemoizedForkSlice<ChatProviderTool> {
    const byRef = forkToolsMemoByRef.get(forkTools)
    if (byRef) return byRef
    const byRun = this.forkSlicesByRunId.get(runId)?.tools
    if (byRun && shallowElementsMatch(byRun.elements, forkTools)) {
      forkToolsMemoByRef.set(forkTools, byRun)
      return byRun
    }
    const json = canonicalJsonFromUnknown(forkTools)
    const slice: MemoizedForkSlice<ChatProviderTool> = {
      elements: forkTools,
      json,
      digest: sha256Text(json)
    }
    forkToolsMemoByRef.set(forkTools, slice)
    const current = this.forkSlicesByRunId.get(runId) ?? {}
    if (
      !this.forkSlicesByRunId.has(runId) &&
      this.forkSlicesByRunId.size >= MAX_MEMOIZED_FORK_RUNS
    ) {
      const oldest = this.forkSlicesByRunId.keys().next().value
      if (oldest !== undefined) this.forkSlicesByRunId.delete(oldest)
    }
    this.forkSlicesByRunId.set(runId, { ...current, tools: slice })
    return slice
  }

  private storeWorkerHistory(
    sessionId: string,
    history: SubagentWorkerHistorySnapshot,
    txId: number,
    now: number
  ): string {
    const hasForkPrefix = history.forkPrefix.length > 0
    const hasForkTools = history.forkTools !== undefined && history.forkTools.length > 0
    if (!hasForkPrefix && !hasForkTools) {
      const json = canonicalJsonFromUnknown(history)
      return this.deps.eventLog.blobs.putText(json, { encoding: 'json', txId, now }).digest
    }

    let forkPrefixBlobDigest: string | undefined
    if (hasForkPrefix) {
      const slice = this.resolveMemoizedForkPrefix(history.runId, history.forkPrefix)
      forkPrefixBlobDigest = this.ensureSessionPinnedForkBlob(
        sessionId,
        slice.json,
        slice.digest,
        txId,
        now
      )
    }

    let forkToolsBlobDigest: string | undefined
    if (hasForkTools && history.forkTools !== undefined) {
      const slice = this.resolveMemoizedForkTools(history.runId, history.forkTools)
      forkToolsBlobDigest = this.ensureSessionPinnedForkBlob(
        sessionId,
        slice.json,
        slice.digest,
        txId,
        now
      )
    }

    const envelope: z.infer<typeof SubagentWorkerHistoryEnvelopeV2Schema> = {
      historyFormatVersion: 2,
      runId: history.runId,
      workerId: history.workerId,
      role: history.role,
      effectiveContextMode: history.effectiveContextMode,
      messages: [...history.messages],
      updatedAt: history.updatedAt
    }
    if (history.outputFormat !== undefined) envelope.outputFormat = history.outputFormat
    if (forkPrefixBlobDigest !== undefined) {
      envelope.forkPrefixBlobDigest = forkPrefixBlobDigest
    } else {
      envelope.forkPrefix = []
    }
    if (forkToolsBlobDigest !== undefined) {
      envelope.forkToolsBlobDigest = forkToolsBlobDigest
    } else if (history.forkTools !== undefined) {
      envelope.forkTools = []
    }
    if (history.forkSessionId !== undefined) envelope.forkSessionId = history.forkSessionId
    if (history.forkInputBudgetTokens !== undefined) {
      envelope.forkInputBudgetTokens = history.forkInputBudgetTokens
    }
    if (history.ownedPaths !== undefined) envelope.ownedPaths = [...history.ownedPaths]
    if (history.verifyCommand !== undefined) envelope.verifyCommand = history.verifyCommand

    const envelopeJson = canonicalJsonFromUnknown(envelope)
    return this.deps.eventLog.blobs.putText(envelopeJson, { encoding: 'json', txId, now }).digest
  }

  bindBackgroundNotices(
    noticeFor: NonNullable<SubagentRunsRepoDependencies['noticeFor']>
  ): SubagentRunsRepo {
    return new SubagentRunsRepo({ ...this.deps, noticeFor })
  }

  pendingNotices(parentRunId: string, policyKey: string): readonly { key: string; text: string }[] {
    const db = this.deps.database.connection
    const anyPending = prepareCached<[string], { present: number }>(
      db,
      `SELECT 1 AS present FROM subagent_notices
        WHERE policy_key = ? AND delivered_by IS NULL AND notice IS NOT NULL
        LIMIT 1`
    ).get(policyKey)
    if (!anyPending) return []
    return prepareCached<[string, string], { key: string; text: string }>(
      db,
      `SELECT n.settlement_key AS key, n.notice AS text
         FROM runs AS p
         JOIN sessions AS s ON s.id = p.session_id AND s.active_branch_id = p.branch_id
         JOIN subagent_runs AS w ON w.session_id = p.session_id AND w.branch_id = p.branch_id
         JOIN runs AS origin ON origin.id = w.parent_run_id
           AND origin.session_id = p.session_id AND origin.branch_id = p.branch_id
           AND origin.profile_digest = p.profile_digest
         JOIN subagent_notices AS n ON n.subagent_run_id = w.id
        WHERE p.id = ? AND p.status = 'running' AND n.policy_key = ?
          AND n.delivered_by IS NULL AND n.notice IS NOT NULL
        ORDER BY n.created_tx LIMIT 8`
    ).all(parentRunId, policyKey)
  }

  /** Called inside the same transaction that records the parent model step or explicit wait. */
  acknowledgeNotices(parentRunId: string, policyKey: string, keys: Iterable<string>): void {
    const mark = prepareCached<[string, string, string, string]>(
      this.deps.database.connection,
      `UPDATE subagent_notices SET delivered_by = ?, notice = NULL
        WHERE policy_key = ? AND settlement_key = ? AND delivered_by IS NULL
          AND EXISTS (
            SELECT 1 FROM subagent_runs AS w
            JOIN runs AS p ON p.session_id = w.session_id AND p.branch_id = w.branch_id
            JOIN sessions AS s ON s.id = p.session_id AND s.active_branch_id = p.branch_id
            JOIN runs AS origin ON origin.id = w.parent_run_id
              AND origin.session_id = p.session_id AND origin.branch_id = p.branch_id
              AND origin.profile_digest = p.profile_digest
            WHERE w.id = subagent_notices.subagent_run_id AND p.id = ? AND p.status = 'running'
          )`
    )
    for (const key of keys) mark.run(parentRunId, policyKey, key, parentRunId)
  }

  createRun(run: SubagentRunRecord, initialHistory?: SubagentWorkerHistorySnapshot): void {
    this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const now = run.updatedAt || this.deps.now()
      const branchId = this.deps.eventLog.getActiveBranchId(run.sessionId)
      const txId = beginTx(db, {
        sessionId: run.sessionId,
        actor: this.deps.ownerId,
        op: 'subagent_run_started',
        now
      })

      let parentRunId: string | null = null
      let parentSubagentRunId: string | null = null
      if (run.parentRunId !== undefined) {
        const isParentSubagent = Boolean(
          prepareCached<[string]>(db, 'SELECT 1 FROM subagent_runs WHERE id = ?').get(
            run.parentRunId
          )
        )
        if (isParentSubagent) {
          parentSubagentRunId = run.parentRunId
        } else {
          parentRunId = run.parentRunId
        }
      }

      const historyBlobDigest =
        initialHistory !== undefined
          ? this.storeWorkerHistory(run.sessionId, initialHistory, txId, now)
          : null

      const { providerId, modelId } = splitModelKey(run.modelKey)
      const worktree = serializeWorktreeColumns(run.worktree)

      prepareCached(
        db,
        `INSERT INTO subagent_runs (
           id, session_id, branch_id, parent_run_id, parent_subagent_run_id, parent_tool_call_id,
           worker_id, role, role_name, task_node_id, task, premises_json, state, delegation_depth,
           context_mode, effective_context_mode, fork_fallback_reason, isolation_mode,
           sandbox_mode, approval_mode, model_key, provider_id, model_id, thinking_effort,
           max_steps, steps_used, max_tool_calls, tool_calls_used,
           max_input_tokens, input_tokens_used, timeout_ms, elapsed_ms,
           approval_wait_ms, soft_warned_at_step,
           input_tokens, cached_input_tokens, cache_write_tokens,
           output_tokens, reasoning_tokens, total_tokens, steps_with_usage,
           summary_preview, artifact_handle, structured_output_json, error,
           worktree_state, worktree_path, worktree_branch, base_commit_sha, head_commit_sha,
           merge_policy, owned_paths_json, touched_files_json, verify_command, verify_passed,
           diff_stat_json, conflict_files_json, history_blob_digest, pending_approval_id,
           last_event_seq, created_tx, updated_tx, created_at, started_at, updated_at, finished_at
         ) VALUES (
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?, ?, ?, NULL,
           ?, ?, ?, ?,
           ?, ?, ?, ?,
           0, NULL,
           ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, ?, ?, NULL,
           ?, ?, ?, ?,
           0, ?, ?, ?, ?, ?, ?
         )`
      ).run(
        run.runId,
        run.sessionId,
        branchId,
        parentRunId,
        parentSubagentRunId,
        run.parentToolCallId ?? null,
        run.workerId,
        run.role,
        run.title ?? null,
        run.taskNodeId ?? null,
        run.task,
        run.premises !== undefined ? serializeSubagentCanonical(run.premises) : null,
        run.state,
        run.delegationDepth,
        run.contextMode,
        run.effectiveContextMode ?? null,
        run.forkFallbackReason ?? null,
        run.isolationMode,
        run.sandboxMode,
        run.approvalMode,
        run.modelKey ?? null,
        providerId,
        modelId,
        run.budget.maxSteps,
        run.budget.stepsUsed,
        run.budget.maxToolCalls,
        run.budget.toolCallsUsed,
        run.budget.maxInputTokens,
        run.budget.inputTokensUsed,
        run.budget.timeoutMs,
        run.budget.elapsedMs,
        run.usage.inputTokens,
        run.usage.cachedInputTokens,
        run.usage.cacheWriteTokens,
        run.usage.outputTokens,
        run.usage.reasoningTokens,
        run.usage.totalTokens,
        run.usage.stepsWithUsage,
        run.summary ?? null,
        run.artifactHandle ?? null,
        run.structuredOutput !== undefined
          ? serializeSubagentCanonical(run.structuredOutput)
          : null,
        run.error ?? null,
        worktree.worktreeState,
        worktree.worktreePath,
        worktree.worktreeBranch,
        worktree.baseCommitSha,
        worktree.headCommitSha,
        worktree.mergePolicy,
        worktree.ownedPathsJson,
        worktree.touchedFilesJson,
        initialHistory?.verifyCommand ?? null,
        worktree.diffStatJson,
        worktree.conflictFilesJson,
        historyBlobDigest,
        run.pendingApprovalId ?? null,
        txId,
        txId,
        run.createdAt,
        run.startedAt ?? null,
        run.updatedAt,
        run.finishedAt ?? null
      )

      prepareCached<[number, number, string]>(
        db,
        'UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?'
      ).run(txId, now, run.sessionId)

      this.deps.eventLog.recordAudit({
        txId,
        sessionId: run.sessionId,
        branchId,
        runId: parentRunId,
        actor: this.deps.ownerId,
        action: 'subagent_run_started',
        targetKind: 'subagent_run',
        targetId: run.runId,
        details: {
          workerId: run.workerId,
          role: run.role,
          state: run.state,
          delegationDepth: run.delegationDepth,
          contextMode: run.contextMode,
          isolationMode: run.isolationMode,
          sandboxMode: run.sandboxMode,
          approvalMode: run.approvalMode
        },
        now
      })
    })
  }

  updateRunProgress(runId: string, update: SubagentRunProgressUpdate): SubagentRunRecord | null {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const existing = prepareCached<[string], SubagentRunRow>(
        db,
        'SELECT * FROM subagent_runs WHERE id = ?'
      ).get(runId)
      if (!existing) return null

      const now = update.updatedAt
      const txId = beginTx(db, {
        sessionId: existing.session_id,
        actor: this.deps.ownerId,
        op: 'subagent_run_progress',
        now
      })

      let nextHistoryDigest = existing.history_blob_digest
      let nextVerifyCommand = existing.verify_command
      if (update.history !== undefined) {
        const storedDigest = this.storeWorkerHistory(existing.session_id, update.history, txId, now)
        if (existing.history_blob_digest === storedDigest) {
          this.deps.eventLog.blobs.release(storedDigest)
        }
        nextHistoryDigest = storedDigest
        if (update.history.verifyCommand !== undefined) {
          nextVerifyCommand = update.history.verifyCommand
        }
      }

      const requeued = update.state === 'queued'
      const nextPendingApprovalId =
        update.pendingApprovalId === null
          ? null
          : update.pendingApprovalId !== undefined
            ? update.pendingApprovalId
            : existing.pending_approval_id

      const nextWorktree =
        update.worktree !== undefined
          ? serializeWorktreeColumns(update.worktree)
          : {
              worktreeState: existing.worktree_state,
              worktreePath: existing.worktree_path,
              worktreeBranch: existing.worktree_branch,
              baseCommitSha: existing.base_commit_sha,
              headCommitSha: existing.head_commit_sha,
              mergePolicy: existing.merge_policy,
              ownedPathsJson: existing.owned_paths_json,
              touchedFilesJson: existing.touched_files_json,
              diffStatJson: existing.diff_stat_json,
              conflictFilesJson: existing.conflict_files_json
            }

      const updated = prepareCached<unknown[], SubagentRunRow>(
        db,
        `UPDATE subagent_runs
         SET state = ?,
             approval_mode = ?,
             sandbox_mode = ?,
             effective_context_mode = ?,
             fork_fallback_reason = ?,
             max_steps = ?,
             steps_used = ?,
             max_tool_calls = ?,
             tool_calls_used = ?,
             max_input_tokens = ?,
             input_tokens_used = ?,
             timeout_ms = ?,
             elapsed_ms = ?,
             input_tokens = ?,
             cached_input_tokens = ?,
             cache_write_tokens = ?,
             output_tokens = ?,
             reasoning_tokens = ?,
             total_tokens = ?,
             steps_with_usage = ?,
             worktree_state = ?,
             worktree_path = ?,
             worktree_branch = ?,
             base_commit_sha = ?,
             head_commit_sha = ?,
             merge_policy = ?,
             owned_paths_json = ?,
             touched_files_json = ?,
             verify_command = ?,
             diff_stat_json = ?,
             conflict_files_json = ?,
             history_blob_digest = ?,
             pending_approval_id = ?,
             summary_preview = ?,
             artifact_handle = ?,
             structured_output_json = ?,
             error = ?,
             started_at = ?,
             finished_at = ?,
             updated_tx = ?,
             updated_at = ?
         WHERE id = ?
         RETURNING *`
      ).get(
        update.state ?? existing.state,
        attenuateApprovalMode(existing.approval_mode, update.approvalMode),
        attenuateSandboxMode(existing.sandbox_mode, update.sandboxMode),
        update.effectiveContextMode ?? existing.effective_context_mode,
        update.forkFallbackReason ?? existing.fork_fallback_reason,
        update.budget?.maxSteps ?? existing.max_steps,
        update.budget?.stepsUsed ?? existing.steps_used,
        update.budget?.maxToolCalls ?? existing.max_tool_calls,
        update.budget?.toolCallsUsed ?? existing.tool_calls_used,
        update.budget?.maxInputTokens ?? existing.max_input_tokens,
        update.budget?.inputTokensUsed ?? existing.input_tokens_used,
        update.budget?.timeoutMs ?? existing.timeout_ms,
        update.budget?.elapsedMs ?? existing.elapsed_ms,
        update.usage?.inputTokens ?? existing.input_tokens,
        update.usage?.cachedInputTokens ?? existing.cached_input_tokens,
        update.usage?.cacheWriteTokens ?? existing.cache_write_tokens,
        update.usage?.outputTokens ?? existing.output_tokens,
        update.usage?.reasoningTokens ?? existing.reasoning_tokens,
        update.usage?.totalTokens ?? existing.total_tokens,
        update.usage?.stepsWithUsage ?? existing.steps_with_usage,
        nextWorktree.worktreeState,
        nextWorktree.worktreePath,
        nextWorktree.worktreeBranch,
        nextWorktree.baseCommitSha,
        nextWorktree.headCommitSha,
        nextWorktree.mergePolicy,
        nextWorktree.ownedPathsJson,
        nextWorktree.touchedFilesJson,
        nextVerifyCommand,
        nextWorktree.diffStatJson,
        nextWorktree.conflictFilesJson,
        nextHistoryDigest,
        nextPendingApprovalId,
        update.summary ?? (requeued ? null : existing.summary_preview),
        requeued ? null : existing.artifact_handle,
        requeued ? null : existing.structured_output_json,
        requeued ? null : existing.error,
        update.startedAt ?? (requeued ? null : existing.started_at),
        requeued ? null : existing.finished_at,
        txId,
        now,
        runId
      )

      return updated ? toSubagentRunRecord(updated) : null
    })
  }

  settleRun(runId: string, settlement: SubagentRunSettlement): SubagentRunRecord | null {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const existing = prepareCached<[string], SubagentRunRow>(
        db,
        'SELECT * FROM subagent_runs WHERE id = ?'
      ).get(runId)
      if (!existing) return null

      const now = settlement.updatedAt
      const txId = beginTx(db, {
        sessionId: existing.session_id,
        actor: this.deps.ownerId,
        op: 'subagent_run_settled',
        now
      })

      const historyDigest = this.storeWorkerHistory(
        existing.session_id,
        settlement.history,
        txId,
        now
      )
      if (existing.history_blob_digest === historyDigest) {
        this.deps.eventLog.blobs.release(historyDigest)
      }
      this.forkSlicesByRunId.delete(runId)

      const nextWorktree =
        settlement.worktree !== undefined
          ? serializeWorktreeColumns(settlement.worktree)
          : {
              worktreeState: existing.worktree_state,
              worktreePath: existing.worktree_path,
              worktreeBranch: existing.worktree_branch,
              baseCommitSha: existing.base_commit_sha,
              headCommitSha: existing.head_commit_sha,
              mergePolicy: existing.merge_policy,
              ownedPathsJson: existing.owned_paths_json,
              touchedFilesJson: existing.touched_files_json,
              diffStatJson: existing.diff_stat_json,
              conflictFilesJson: existing.conflict_files_json
            }

      const updated = prepareCached<unknown[], SubagentRunRow>(
        db,
        `UPDATE subagent_runs
         SET state = ?,
             effective_context_mode = ?,
             fork_fallback_reason = ?,
             max_steps = ?,
             steps_used = ?,
             max_tool_calls = ?,
             tool_calls_used = ?,
             max_input_tokens = ?,
             input_tokens_used = ?,
             timeout_ms = ?,
             elapsed_ms = ?,
             input_tokens = ?,
             cached_input_tokens = ?,
             cache_write_tokens = ?,
             output_tokens = ?,
             reasoning_tokens = ?,
             total_tokens = ?,
             steps_with_usage = ?,
             worktree_state = ?,
             worktree_path = ?,
             worktree_branch = ?,
             base_commit_sha = ?,
             head_commit_sha = ?,
             merge_policy = ?,
             owned_paths_json = ?,
             touched_files_json = ?,
             verify_command = ?,
             diff_stat_json = ?,
             conflict_files_json = ?,
             history_blob_digest = ?,
             pending_approval_id = NULL,
             summary_preview = ?,
             artifact_handle = ?,
             structured_output_json = ?,
             error = ?,
             updated_tx = ?,
             updated_at = ?,
             finished_at = ?
         WHERE id = ?
         RETURNING *`
      ).get(
        settlement.state,
        settlement.effectiveContextMode ?? existing.effective_context_mode,
        settlement.forkFallbackReason ?? existing.fork_fallback_reason,
        settlement.budget.maxSteps,
        settlement.budget.stepsUsed,
        settlement.budget.maxToolCalls,
        settlement.budget.toolCallsUsed,
        settlement.budget.maxInputTokens,
        settlement.budget.inputTokensUsed,
        settlement.budget.timeoutMs,
        settlement.budget.elapsedMs,
        settlement.usage.inputTokens,
        settlement.usage.cachedInputTokens,
        settlement.usage.cacheWriteTokens,
        settlement.usage.outputTokens,
        settlement.usage.reasoningTokens,
        settlement.usage.totalTokens,
        settlement.usage.stepsWithUsage,
        nextWorktree.worktreeState,
        nextWorktree.worktreePath,
        nextWorktree.worktreeBranch,
        nextWorktree.baseCommitSha,
        nextWorktree.headCommitSha,
        nextWorktree.mergePolicy,
        nextWorktree.ownedPathsJson,
        nextWorktree.touchedFilesJson,
        settlement.history.verifyCommand ?? existing.verify_command,
        nextWorktree.diffStatJson,
        nextWorktree.conflictFilesJson,
        historyDigest,
        settlement.summary !== undefined ? settlement.summary : existing.summary_preview,
        settlement.artifactHandle ?? null,
        settlement.structuredOutput !== undefined
          ? serializeSubagentCanonical(settlement.structuredOutput)
          : null,
        settlement.error ?? null,
        txId,
        now,
        settlement.finishedAt,
        runId
      )

      prepareCached<[number, number, string]>(
        db,
        'UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?'
      ).run(txId, now, existing.session_id)

      this.deps.eventLog.recordAudit({
        txId,
        sessionId: existing.session_id,
        branchId: existing.branch_id,
        runId: existing.parent_run_id,
        actor: this.deps.ownerId,
        action: 'subagent_run_settled',
        targetKind: 'subagent_run',
        targetId: runId,
        details: {
          workerId: existing.worker_id,
          role: existing.role,
          previousState: existing.state,
          state: settlement.state,
          stepsUsed: settlement.budget.stepsUsed,
          totalTokens: settlement.usage.totalTokens,
          artifactHandle: settlement.artifactHandle ?? null,
          worktreeState: nextWorktree.worktreeState
        },
        now
      })

      if (!updated) return null
      const run = toSubagentRunRecord(updated)
      const notice = this.deps.noticeFor?.(run)
      if (notice && updated.parent_run_id && updated.parent_subagent_run_id === null) {
        prepareCached<[string, string, string, string, number]>(
          db,
          `INSERT INTO subagent_notices
            (settlement_key, subagent_run_id, policy_key, notice, created_tx)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT(settlement_key) DO NOTHING`
        ).run(notice.key, runId, notice.policyKey, notice.text, txId)
      }
      return run
    })
  }

  updateWorktreeState(
    runId: string,
    update: SubagentWorktreeStateUpdate
  ): SubagentRunRecord | null {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const existing = db
        .prepare<[string], SubagentRunRow>('SELECT * FROM subagent_runs WHERE id = ?')
        .get(runId)
      if (!existing) return null

      const nextState = update.state ?? existing.state
      const auditAction =
        update.worktree.state === 'merged' || nextState === 'merged'
          ? 'subagent_worktree_merged'
          : update.worktree.state === 'discarded' || nextState === 'discarded'
            ? 'subagent_worktree_discarded'
            : null

      const now = update.updatedAt
      const txId = beginTx(db, {
        sessionId: existing.session_id,
        actor: this.deps.ownerId,
        op: auditAction ?? 'subagent_worktree_updated',
        now
      })

      const worktree = serializeWorktreeColumns(update.worktree)

      db.prepare(
        `UPDATE subagent_runs
         SET state = ?,
             worktree_state = ?,
             worktree_path = ?,
             worktree_branch = ?,
             base_commit_sha = ?,
             head_commit_sha = ?,
             merge_policy = ?,
             owned_paths_json = ?,
             touched_files_json = ?,
             diff_stat_json = ?,
             conflict_files_json = ?,
             summary_preview = ?,
             error = ?,
             finished_at = ?,
             updated_tx = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(
        nextState,
        worktree.worktreeState,
        worktree.worktreePath,
        worktree.worktreeBranch,
        worktree.baseCommitSha,
        worktree.headCommitSha,
        worktree.mergePolicy,
        worktree.ownedPathsJson,
        worktree.touchedFilesJson,
        worktree.diffStatJson,
        worktree.conflictFilesJson,
        update.summary !== undefined ? update.summary : existing.summary_preview,
        update.error !== undefined ? update.error : existing.error,
        update.finishedAt !== undefined ? update.finishedAt : existing.finished_at,
        txId,
        now,
        runId
      )

      if (auditAction !== null) {
        db.prepare('UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?').run(
          txId,
          now,
          existing.session_id
        )
        this.deps.eventLog.recordAudit({
          txId,
          sessionId: existing.session_id,
          branchId: existing.branch_id,
          runId: existing.parent_run_id,
          actor: this.deps.ownerId,
          action: auditAction,
          targetKind: 'subagent_run',
          targetId: runId,
          details: {
            workerId: existing.worker_id,
            role: existing.role,
            previousWorktreeState: existing.worktree_state,
            worktreeState: update.worktree.state,
            branchName: update.worktree.branchName ?? null,
            worktreePath: update.worktree.worktreePath ?? null,
            conflictFiles: update.worktree.conflictFiles ?? null
          },
          now
        })
      }

      const updated = db
        .prepare<[string], SubagentRunRow>('SELECT * FROM subagent_runs WHERE id = ?')
        .get(runId)
      return updated ? toSubagentRunRecord(updated) : null
    })
  }

  appendEvent(event: SubagentEventRecord): void {
    this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const duplicate = prepareCached<[string]>(
        db,
        'SELECT 1 FROM subagent_events WHERE id = ?'
      ).get(event.id)
      if (duplicate) return

      const seqRow = prepareCached<[string], { last_event_seq: number }>(
        db,
        `UPDATE subagent_runs
         SET last_event_seq = last_event_seq + 1
         WHERE id = ?
         RETURNING last_event_seq`
      ).get(event.runId)
      if (!seqRow) return

      let payloadJson: string | null = null
      let payloadBlobDigest: string | null = null
      if (event.payload !== undefined) {
        const serialized = serializeSubagentCanonical(event.payload)
        if (Buffer.byteLength(serialized, 'utf8') > EVENT_PAYLOAD_INLINE_MAX_BYTES) {
          payloadBlobDigest = this.deps.eventLog.blobs.putText(serialized, {
            encoding: 'json',
            now: event.timestamp
          }).digest
        } else {
          payloadJson = serialized
        }
      }

      prepareCached<
        [
          string,
          string,
          string,
          number,
          SubagentEventKind,
          SubagentRunState | null,
          string,
          SubagentRoleId,
          number | null,
          string | null,
          string | null,
          string | null,
          string | null,
          string | null,
          string | null,
          number
        ]
      >(
        db,
        `INSERT INTO subagent_events (
           id, subagent_run_id, session_id, seq, kind, state, worker_id, role,
           step_index, tool_call_id, tool_name, approval_id, summary,
           payload_json, payload_blob_digest, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        event.id,
        event.runId,
        event.sessionId,
        seqRow.last_event_seq,
        event.kind,
        event.state ?? null,
        event.workerId,
        event.role,
        extractStepIndex(event.payload),
        event.toolCallId ?? null,
        event.toolName ?? null,
        event.approvalId ?? null,
        event.message ?? null,
        payloadJson,
        payloadBlobDigest,
        event.timestamp
      )
    })
  }

  enqueueSteering(entry: SubagentSteeringEntry): void {
    this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const existing = db.prepare('SELECT 1 FROM subagent_steering WHERE id = ?').get(entry.id)
      if (existing) return

      const run = db
        .prepare<[string], { session_id: string }>(
          'SELECT session_id FROM subagent_runs WHERE id = ?'
        )
        .get(entry.runId)
      if (!run) {
        throw new Error(`Unknown subagent run "${entry.runId}".`)
      }

      const txId = beginTx(db, {
        sessionId: run.session_id,
        actor: this.deps.ownerId,
        op: 'subagent_steering_enqueued',
        now: entry.createdAt
      })

      db.prepare(
        `INSERT OR IGNORE INTO subagent_steering (
           id, subagent_run_id, session_id, text, disable_tools,
           status, created_tx, applied_tx, created_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, ?)`
      ).run(
        entry.id,
        entry.runId,
        run.session_id,
        entry.message,
        entry.disableTools ? 1 : 0,
        txId,
        entry.createdAt
      )
    })
  }

  consumePendingSteering(runId: string): readonly SubagentSteeringEntry[] {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const pending = db
        .prepare<[string], SubagentSteeringRow>(
          `SELECT id, subagent_run_id, session_id, text, disable_tools, created_at
           FROM subagent_steering
           WHERE subagent_run_id = ? AND status = 'pending'
           ORDER BY created_at ASC, rowid ASC`
        )
        .all(runId)
      if (pending.length === 0) return []

      const first = pending[0]
      const txId = beginTx(db, {
        sessionId: first.session_id,
        actor: this.deps.ownerId,
        op: 'subagent_steering_applied',
        now: this.deps.now()
      })

      const placeholders = pending.map(() => '?').join(', ')
      db.prepare(
        `UPDATE subagent_steering
         SET status = 'applied', applied_tx = ?
         WHERE subagent_run_id = ?
           AND status = 'pending'
           AND id IN (${placeholders})`
      ).run(txId, runId, ...pending.map((row) => row.id))

      return pending.map((row): SubagentSteeringEntry => {
        const entry: SubagentSteeringEntry = {
          id: row.id,
          runId: row.subagent_run_id,
          message: row.text,
          createdAt: row.created_at
        }
        return row.disable_tools === 1 ? { ...entry, disableTools: true } : entry
      })
    })
  }

  getRun(runId: string): SubagentRunRecord | null {
    const row = prepareCached<[string], SubagentRunRow>(
      this.deps.database.connection,
      'SELECT * FROM subagent_runs WHERE id = ?'
    ).get(runId)
    return row ? toSubagentRunRecord(row) : null
  }

  listRuns(filter: ListSubagentRunsFilter = {}): readonly SubagentRunRecord[] {
    const conditions: string[] = []
    const params: Array<string | number> = []

    if (filter.sessionId !== undefined) {
      conditions.push('session_id = ?')
      params.push(filter.sessionId)
    }
    if (filter.parentRunId !== undefined) {
      conditions.push('(parent_run_id = ? OR parent_subagent_run_id = ?)')
      params.push(filter.parentRunId, filter.parentRunId)
    }
    if (filter.states !== undefined) {
      if (filter.states.length === 0) return []
      conditions.push(`state IN (${filter.states.map(() => '?').join(', ')})`)
      params.push(...filter.states)
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = prepareCached<Array<string | number>, SubagentRunRow>(
      this.deps.database.connection,
      `SELECT * FROM subagent_runs
       ${whereClause}
       ORDER BY created_at ASC, id ASC`
    ).all(...params)
    return rows.map(toSubagentRunRecord)
  }

  listEvents(
    runId: string,
    options: ListSubagentEventsOptions = {}
  ): readonly SubagentEventRecord[] {
    if (options.limit !== undefined && options.limit <= 0) return []

    const conditions = ['e.subagent_run_id = ?']
    const params: Array<string | number> = [runId]

    if (options.afterTimestamp !== undefined) {
      conditions.push('e.created_at > ?')
      params.push(options.afterTimestamp)
    }

    let limitClause = ''
    if (options.limit !== undefined) {
      limitClause = 'LIMIT ?'
      params.push(Math.floor(options.limit))
    }

    const rows = prepareCached<Array<string | number>, SubagentEventRow>(
      this.deps.database.connection,
      `SELECT e.id, e.subagent_run_id, e.session_id, e.seq, e.kind, e.state,
              e.worker_id, e.role, r.worker_id AS run_worker_id, r.role AS run_role,
              e.step_index, e.tool_call_id, e.tool_name, e.approval_id,
              e.summary, e.payload_json, e.payload_blob_digest, e.created_at
       FROM subagent_events AS e
       JOIN subagent_runs AS r ON r.id = e.subagent_run_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY e.seq ASC
       ${limitClause}`
    ).all(...params)

    const blobs = this.deps.eventLog.blobs
    return rows.map((row): SubagentEventRecord => {
      const record: SubagentEventRecord = {
        id: row.id,
        runId: row.subagent_run_id,
        sessionId: row.session_id,
        workerId: row.worker_id ?? row.run_worker_id,
        role: row.role ?? row.run_role,
        kind: row.kind,
        timestamp: row.created_at
      }
      if (row.state !== null) record.state = row.state
      if (row.summary !== null) record.message = row.summary
      if (row.tool_call_id !== null) record.toolCallId = row.tool_call_id
      if (row.tool_name !== null) record.toolName = row.tool_name
      if (row.approval_id !== null) record.approvalId = row.approval_id

      if (row.payload_blob_digest !== null) {
        const verified = readVerifiedBlob(blobs, row.payload_blob_digest)
        record.payload = JsonObjectSchema.parse(JSON.parse(verified))
      } else if (row.payload_json !== null) {
        record.payload = JsonObjectSchema.parse(JSON.parse(row.payload_json))
      }
      return record
    })
  }

  loadWorkerHistory(runId: string): SubagentWorkerHistorySnapshot | null {
    const row = prepareCached<[string], { history_blob_digest: string | null }>(
      this.deps.database.connection,
      'SELECT history_blob_digest FROM subagent_runs WHERE id = ?'
    ).get(runId)
    if (!row || row.history_blob_digest === null) return null

    const blobs = this.deps.eventLog.blobs
    const verified = readVerifiedBlob(blobs, row.history_blob_digest)
    const rawParsed: JsonValue = JSON.parse(verified)
    const parsedV2 = SubagentWorkerHistoryEnvelopeV2Schema.safeParse(rawParsed)
    if (parsedV2.success) {
      const env = parsedV2.data
      // SAFETY: forkPrefixBlobDigest stores canonical JSON of ChatProviderMessage[] written by storeWorkerHistory.
      const forkPrefix =
        env.forkPrefixBlobDigest !== undefined
          ? (JSON.parse(readVerifiedBlob(blobs, env.forkPrefixBlobDigest)) as ChatProviderMessage[])
          : (env.forkPrefix ?? [])
      // SAFETY: forkToolsBlobDigest stores canonical JSON of ChatProviderTool[] written by storeWorkerHistory.
      const forkTools =
        env.forkToolsBlobDigest !== undefined
          ? (JSON.parse(readVerifiedBlob(blobs, env.forkToolsBlobDigest)) as ChatProviderTool[])
          : env.forkTools
      const hydrated: z.infer<typeof SubagentWorkerHistorySnapshotSchema> = {
        runId: env.runId,
        workerId: env.workerId,
        role: env.role,
        effectiveContextMode: env.effectiveContextMode,
        forkPrefix,
        messages: env.messages,
        updatedAt: env.updatedAt
      }
      if (env.outputFormat !== undefined) hydrated.outputFormat = env.outputFormat
      if (forkTools !== undefined) hydrated.forkTools = [...forkTools]
      if (env.forkSessionId !== undefined) hydrated.forkSessionId = env.forkSessionId
      if (env.forkInputBudgetTokens !== undefined) {
        hydrated.forkInputBudgetTokens = env.forkInputBudgetTokens
      }
      if (env.ownedPaths !== undefined) hydrated.ownedPaths = [...env.ownedPaths]
      if (env.verifyCommand !== undefined) hydrated.verifyCommand = env.verifyCommand
      return SubagentWorkerHistorySnapshotSchema.parse(hydrated)
    }
    return SubagentWorkerHistorySnapshotSchema.parse(rawParsed)
  }

  recoverInterrupted(sessionId?: string, now?: number): readonly SubagentRunRecord[] {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const effectiveNow = now ?? this.deps.now()
      const statePlaceholders = ACTIVE_SUBAGENT_RUN_STATES.map(() => '?').join(', ')
      const params: string[] = [...ACTIVE_SUBAGENT_RUN_STATES]
      let sessionClause = ''
      if (sessionId !== undefined) {
        sessionClause = 'AND session_id = ?'
        params.push(sessionId)
      }

      const interrupted = db
        .prepare<string[], SubagentRunRow>(
          `SELECT * FROM subagent_runs
           WHERE state IN (${statePlaceholders})
           ${sessionClause}
           ORDER BY created_at ASC, id ASC`
        )
        .all(...params)

      if (interrupted.length === 0) return []

      const recovered: SubagentRunRecord[] = []
      for (const row of interrupted) {
        const txId = beginTx(db, {
          sessionId: row.session_id,
          actor: this.deps.ownerId,
          op: 'subagent_run_settled',
          now: effectiveNow
        })

        db.prepare(
          `UPDATE subagent_runs
           SET state = 'aborted',
               pending_approval_id = NULL,
               error = ?,
               finished_at = ?,
               updated_tx = ?,
               updated_at = ?
           WHERE id = ?`
        ).run(INTERRUPTED_RECOVERY_ERROR, effectiveNow, txId, effectiveNow, row.id)

        db.prepare(
          `UPDATE subagent_steering
           SET status = 'expired'
           WHERE subagent_run_id = ? AND status = 'pending'`
        ).run(row.id)

        this.deps.eventLog.recordAudit({
          txId,
          sessionId: row.session_id,
          branchId: row.branch_id,
          runId: row.parent_run_id,
          actor: this.deps.ownerId,
          action: 'subagent_run_settled',
          targetKind: 'subagent_run',
          targetId: row.id,
          details: {
            workerId: row.worker_id,
            role: row.role,
            previousState: row.state,
            state: 'aborted',
            recoveredOnStartup: true
          },
          now: effectiveNow
        })

        const updated = db
          .prepare<[string], SubagentRunRow>('SELECT * FROM subagent_runs WHERE id = ?')
          .get(row.id)
        if (updated) recovered.push(toSubagentRunRecord(updated))
      }

      return recovered
    })
  }
}

export type {
  ListSubagentEventsOptions,
  ListSubagentRunsFilter,
  SubagentRunProgressUpdate,
  SubagentRunSettlement,
  SubagentRunsRepoDependencies,
  SubagentSteeringEntry,
  SubagentWorkerHistorySnapshot,
  SubagentWorktreeStateUpdate
}
export { EVENT_PAYLOAD_INLINE_MAX_BYTES, SubagentRunsRepo }
