import type { ChatProviderMessage, ChatProviderTool, JsonValue } from '@mico/ai-providers'
import type {
  ApprovalMode,
  SandboxMode,
  SendAgentInput,
  SpawnAgentInput,
  StopAgentInput,
  SubagentBudgetSnapshot,
  SubagentContextMode,
  SubagentEventRecord,
  SubagentForkFallbackReason,
  SubagentMessageKind,
  SubagentOutputFormat,
  SubagentRoleId,
  SubagentRunRecord,
  SubagentRunState,
  SubagentStreamEvent,
  SubagentUsage,
  SubagentWorktreeDiffStat,
  SubagentWorktreeInfo,
  WaitAgentsInput
} from '@mico/protocol'
import type { ToolOperation } from './tool-contract'

/** Best-effort live streaming sink for subagent deltas, milestones, and run snapshots. */
interface SubagentEventSink {
  emit(event: SubagentStreamEvent): void
}

interface SubagentWorkerHistorySnapshot {
  readonly runId: string
  readonly role: SubagentRoleId
  readonly outputFormat: SubagentOutputFormat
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
  readonly assignmentId?: string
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
  /** A terminal review decision clears any previous merge failure with null. */
  readonly error?: string | null
  readonly finishedAt?: number
  readonly updatedAt: number
}

interface SubagentSteeringEntry {
  readonly id: string
  readonly runId: string
  readonly message: string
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

/**
 * Durable persistence port for multi-agent runs, milestone events, steering queues,
 * worktree lifecycle transitions, and full worker message histories for resume/recovery.
 */
interface SubagentRunStorePort {
  /** Bind a turn-local formatter so the host can enqueue notices atomically with settlement. */
  bindBackgroundNotices?(
    noticeFor: (
      run: SubagentRunRecord
    ) => { key: string; text: string; policyKey: string } | undefined
  ): SubagentRunStorePort
  createRun(
    run: SubagentRunRecord,
    initialHistory?: SubagentWorkerHistorySnapshot
  ): void | Promise<void>
  updateRunProgress(
    runId: string,
    update: SubagentRunProgressUpdate
  ): SubagentRunRecord | null | Promise<SubagentRunRecord | null>
  settleRun(
    runId: string,
    settlement: SubagentRunSettlement
  ): SubagentRunRecord | null | Promise<SubagentRunRecord | null>
  updateWorktreeState(
    runId: string,
    update: SubagentWorktreeStateUpdate
  ): SubagentRunRecord | null | Promise<SubagentRunRecord | null>
  appendEvent(event: SubagentEventRecord): void | Promise<void>
  enqueueSteering(entry: SubagentSteeringEntry): void | Promise<void>
  /** Apply only messages included in the worker's snapshot. Omit ids to drain the queue. */
  consumePendingSteering(
    runId: string,
    ids?: readonly string[]
  ): readonly SubagentSteeringEntry[] | Promise<readonly SubagentSteeringEntry[]>
  getRun(runId: string): SubagentRunRecord | null | Promise<SubagentRunRecord | null>
  /** Check the active branch and, if supplied, the host parent run's session, branch and profile. */
  canCoordinate?(runId: string, parentRunId?: string): boolean | Promise<boolean>
  getRunsByIds?(
    runIds: readonly string[]
  ): ReadonlyMap<string, SubagentRunRecord> | Promise<ReadonlyMap<string, SubagentRunRecord>>
  listRuns(
    filter?: ListSubagentRunsFilter
  ): readonly SubagentRunRecord[] | Promise<readonly SubagentRunRecord[]>
  listEvents(
    runId: string,
    options?: ListSubagentEventsOptions
  ): readonly SubagentEventRecord[] | Promise<readonly SubagentEventRecord[]>
  loadWorkerHistory(
    runId: string
  ): SubagentWorkerHistorySnapshot | null | Promise<SubagentWorkerHistorySnapshot | null>
  recoverInterrupted(
    sessionId?: string,
    now?: number
  ): readonly SubagentRunRecord[] | Promise<readonly SubagentRunRecord[]>
}

interface AgentCallContext {
  readonly parentToolCallId?: string
  /** The trusted caller supplies authorship independently of model arguments. */
  readonly source?: 'user' | 'parent'
  readonly signal?: AbortSignal
  /** Model spawns and waits may yield to worker updates. Host calls wait for settlement. */
  readonly receiveMessages?: boolean
}

interface SpawnAgentRequest extends SpawnAgentInput {
  /** Optional output token soft/hard cap overriding the coordinator default. */
  readonly maxOutputTokens?: number
}

interface StopAgentRequest extends StopAgentInput {
  /** Stop behavior: `'abort'` (default) terminates immediately; `'wrap_up'` runs one final tool-free synthesis turn. */
  readonly mode?: 'wrap_up' | 'abort'
}

interface SubagentSpawnEntryResult {
  readonly runId: string
  readonly assignmentId?: string
  readonly key?: string
  readonly role: SubagentRoleId
  readonly taskNodeId?: string
  readonly state: SubagentRunState
  readonly status: 'settled' | 'running_in_background'
  readonly promotedToBackground?: boolean
  readonly summary?: string
  readonly artifactHandle?: string
  readonly structuredOutput?: JsonValue
  readonly error?: string
  readonly usage?: SubagentUsage
  readonly stepsUsed?: number
  readonly delegationDepth: number
  readonly effectiveContextMode?: SubagentContextMode
  readonly forkFallbackReason?: SubagentForkFallbackReason
  readonly worktree?: SubagentWorktreeInfo
  readonly appliedFiles?: readonly string[]
  readonly patchCommitted?: boolean
  readonly patchRolledBack?: boolean
}

interface SubagentSpawnResult {
  /** Registered workers in request order. Only these entries have usable run IDs. */
  readonly runs: readonly SubagentSpawnEntryResult[]
  /** Failed registrations in a partially started batch, indexed from zero in agents. */
  readonly launchErrors?: readonly {
    readonly index: number
    readonly role: SubagentRoleId
    readonly title?: string
    readonly error: string
  }[]
}

interface SubagentSendResult {
  readonly runId: string
  readonly assignmentId?: string
  readonly messageId?: string
  readonly role: SubagentRoleId
  readonly delivery: 'steered' | 'resumed'
  readonly state: SubagentRunState
  readonly summary?: string
  readonly artifactHandle?: string
  readonly structuredOutput?: JsonValue
  readonly error?: string
  readonly usage?: SubagentUsage
  readonly stepsUsed?: number
  readonly worktree?: SubagentWorktreeInfo
}

interface SubagentWaitResult {
  /** The parent received user steering while waiting. Its workers keep running. */
  readonly interrupted?: boolean
  readonly messages?: readonly {
    readonly runId: string
    readonly message: string
    readonly messageId?: string
    readonly assignmentId?: string
    readonly kind: SubagentMessageKind
    readonly replyTo?: string
    readonly references?: string[]
  }[]
  readonly completed: readonly SubagentRunRecord[]
  readonly pending: readonly SubagentRunRecord[]
  readonly timedOut: boolean
}

interface SubagentStopResult {
  readonly runId: string
  readonly mode: 'wrap_up' | 'abort'
  readonly state: SubagentRunState
  readonly summary?: string
  readonly worktreeDiscarded?: boolean
}

interface SubagentWorktreeDiffFile {
  readonly path: string
  readonly status: 'added' | 'modified' | 'deleted'
  readonly insertions: number
  readonly deletions: number
  readonly binary: boolean
}

interface SubagentWorktreeDiffResult {
  readonly runId: string
  readonly files: readonly SubagentWorktreeDiffFile[]
  readonly diffStat: SubagentWorktreeDiffStat
  readonly diffText: string
}

interface InspectWorktreeDiffRequest {
  readonly filePath?: string
  readonly maxDiffBytes?: number
}

interface MergeWorktreeRequest {
  readonly verifyCommand?: string
}

interface MergeWorktreeResult {
  readonly runId: string
  readonly committed: boolean
  readonly rolledBack: boolean
  readonly stage: string
  readonly reason?: string
  readonly appliedFiles: readonly string[]
  readonly conflicts?: readonly string[]
  readonly run: SubagentRunRecord
}

interface DiscardWorktreeResult {
  readonly runId: string
  readonly discarded: boolean
  readonly run: SubagentRunRecord
}

/**
 * Pure leaf orchestration port exposing unified multi-agent lifecycle operations
 * so tools, code-mode runtimes, and host services can drive subagents without
 * depending on concrete orchestration internals.
 */
interface AgentOrchestrationPort {
  /** Resolve effects against the same role, tool set and stored run used for execution. */
  spawnOperation?(input: SpawnAgentRequest): ToolOperation
  sendOperation?(runId: string): Promise<ToolOperation>
  spawn(input: SpawnAgentRequest, context?: AgentCallContext): Promise<SubagentSpawnResult>
  send(input: SendAgentInput, context?: AgentCallContext): Promise<SubagentSendResult>
  wait(input: WaitAgentsInput, context?: AgentCallContext): Promise<SubagentWaitResult>
  stop(input: StopAgentRequest, context?: AgentCallContext): Promise<SubagentStopResult>
  list(filter?: ListSubagentRunsFilter): Promise<readonly SubagentRunRecord[]>
  inspectWorktreeDiff(
    runId: string,
    options?: InspectWorktreeDiffRequest
  ): Promise<SubagentWorktreeDiffResult>
  mergeWorktree(runId: string, options?: MergeWorktreeRequest): Promise<MergeWorktreeResult>
  discardWorktree(runId: string, reason?: string): Promise<DiscardWorktreeResult>
  drain(reason?: string): Promise<void>
}

export type {
  AgentCallContext,
  AgentOrchestrationPort,
  DiscardWorktreeResult,
  InspectWorktreeDiffRequest,
  ListSubagentEventsOptions,
  ListSubagentRunsFilter,
  MergeWorktreeRequest,
  MergeWorktreeResult,
  SpawnAgentRequest,
  StopAgentRequest,
  SubagentEventSink,
  SubagentRunProgressUpdate,
  SubagentRunSettlement,
  SubagentRunStorePort,
  SubagentSendResult,
  SubagentSpawnEntryResult,
  SubagentSpawnResult,
  SubagentSteeringEntry,
  SubagentStopResult,
  SubagentWaitResult,
  SubagentWorkerHistorySnapshot,
  SubagentWorktreeDiffFile,
  SubagentWorktreeDiffResult,
  SubagentWorktreeStateUpdate
}
