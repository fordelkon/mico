import type { ChatProviderMessage, ChatProviderTool, JsonValue } from '@mico/ai-providers'
import type {
  ApprovalMode,
  SandboxMode,
  SubagentBudgetSnapshot,
  SubagentContextMode,
  SubagentEventRecord,
  SubagentForkFallbackReason,
  SubagentOutputFormat,
  SubagentRoleId,
  SubagentRunRecord,
  SubagentRunState,
  SubagentUsage,
  SubagentWorktreeInfo
} from '@mico/protocol'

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

export type {
  ListSubagentEventsOptions,
  ListSubagentRunsFilter,
  SubagentRunProgressUpdate,
  SubagentRunSettlement,
  SubagentRunStorePort,
  SubagentSteeringEntry,
  SubagentWorkerHistorySnapshot,
  SubagentWorktreeStateUpdate
}
