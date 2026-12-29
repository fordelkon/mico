import type { JsonValue } from '@mico/ai-providers'
import type {
  SendAgentInput,
  SpawnAgentInput,
  StopAgentInput,
  SubagentContextMode,
  SubagentForkFallbackReason,
  SubagentMessageKind,
  SubagentRoleId,
  SubagentRunRecord,
  SubagentRunState,
  SubagentUsage,
  SubagentWorktreeDiffStat,
  SubagentWorktreeInfo,
  WaitAgentsInput
} from '@mico/protocol'
import type { ListSubagentRunsFilter } from './subagent-run-store'
import type { ToolOperation } from './tool-contract'

interface AgentCallContext {
  readonly parentToolCallId?: string
  /** The trusted caller supplies authorship independently of model arguments. */
  readonly source?: 'user' | 'parent'
  readonly signal?: AbortSignal
  /** Model spawns and waits may yield to worker updates. Host calls wait for settlement. */
  readonly receiveMessages?: boolean
}

interface SpawnAgentRequest extends SpawnAgentInput {
  /** Alias for `background` to support host/SDK ergonomic naming. */
  readonly runInBackground?: boolean
  /** Optional foreground-to-background auto-promotion timeout in ms. */
  readonly foregroundPromoteAfterMs?: number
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
  readonly workerId: string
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
  readonly workerId: string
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
    readonly kind?: SubagentMessageKind
    readonly replyTo?: string
    readonly references?: string[]
    readonly waitForReply?: boolean
  }[]
  readonly completed: readonly SubagentRunRecord[]
  readonly pending: readonly SubagentRunRecord[]
  readonly timedOut: boolean
}

interface SubagentStopResult {
  readonly runId: string
  readonly workerId: string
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
  readonly workerId: string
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
  readonly requiredChecks?: readonly string[]
}

interface MergeWorktreeResult {
  readonly runId: string
  readonly workerId: string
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
  readonly workerId: string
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
  promoteToBackground(runId: string): boolean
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
  MergeWorktreeRequest,
  MergeWorktreeResult,
  SpawnAgentRequest,
  StopAgentRequest,
  SubagentSendResult,
  SubagentSpawnEntryResult,
  SubagentSpawnResult,
  SubagentStopResult,
  SubagentWaitResult,
  SubagentWorktreeDiffFile,
  SubagentWorktreeDiffResult
}
