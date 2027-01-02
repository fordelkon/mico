import type { AggregatedUsage, TelemetryContext, TextGeneration } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderMessage,
  ChatProviderTool,
  JsonValue,
  ThinkingSelection
} from '@mico/ai-providers'
import type {
  ApprovalMode,
  McpToolAnnotations,
  SandboxMode,
  SubagentBudgetSnapshot,
  SubagentContextMode,
  SubagentDelegationCapability,
  SubagentForkFallbackReason,
  SubagentProfile,
  SubagentRoleId,
  SubagentRunRecord,
  SubagentRunState,
  SubagentUsage,
  SubagentWorktreeInfo
} from '@mico/protocol'
import {
  DEFAULT_SUBAGENT_MAX_ACTIVE_WORKERS,
  isActiveSubagentState,
  isSettledSubagentState
} from '@mico/protocol'
import type { TurnObservations } from '../../context/observations/projection-state'
import type { IfcTaintFlags } from '../../governance/information-flow/taint-policy'
import type { McpTool } from '../../ports/mcp'
import type { SubagentEventSink, SubagentRunStorePort } from '../../ports/subagent-store'
import type { SessionTaskGraphPort } from '../../ports/session-store'
import type { ToolRegistry } from '../../tools/registry/registry'
import type { FileLeaseRegistry } from '../isolation/file-leases'
import type { ExecutePatchTransactionInput } from '../isolation/patch-transaction'
import type { WorktreePool, WorktreeWorkerBashOperationsOptions } from '../isolation/worktree-pool'

const DEFAULT_MAX_DELEGATION_DEPTH = 2
const DEFAULT_MAX_ACTIVE_WORKERS = DEFAULT_SUBAGENT_MAX_ACTIVE_WORKERS
const DEFAULT_MAX_OUTPUT_TOKENS = 32_000
const MAX_PEER_FINDINGS = 8
const DEFAULT_FORK_STAGGER_MS = 1_500
const DEFAULT_SOFT_WARNING_RATIO = 0.8
const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.85
const DEFAULT_COMPACTION_MIN_REMAINING_STEPS = 3
const DEFAULT_MAX_RETRY_ATTEMPTS = 2
const DEFAULT_RETRY_DELAY_MS = 250

type DelayFn = (ms: number, signal?: AbortSignal) => Promise<void>

interface OrchestratedSubagentProvider {
  readonly provider: ChatProvider
  readonly modelKey?: string
  readonly thinkingEffort?: ThinkingSelection
}

interface SubagentForkContext {
  readonly messages: readonly ChatProviderMessage[]
  readonly tools?: readonly ChatProviderTool[]
  readonly sessionId?: string
  readonly inputBudgetTokens?: number
  readonly idleTtlExpired?: boolean
  readonly prefixDigest?: string
  readonly prefixCacheWarm?: boolean
}

interface SubagentBudgetConfig {
  readonly maxSteps: number
  readonly maxToolCalls: number
  readonly maxInputTokens: number
  readonly maxOutputTokens?: number
  readonly timeoutMs: number
  readonly softWarningRatio?: number
  readonly stepStallTimeoutMs?: number
  readonly compactionThresholdRatio?: number
  readonly compactionMinRemainingSteps?: number
}

interface SubagentPatchOptions {
  readonly verifyTimeoutMs?: number
  readonly gitExecutable?: string
  readonly runVerifyCommand?: ExecutePatchTransactionInput['runVerifyCommand']
  readonly verifySandboxMode?: ExecutePatchTransactionInput['verifySandboxMode']
  readonly verifySandboxFailClosed?: ExecutePatchTransactionInput['verifySandboxFailClosed']
  readonly verifyDenyNetwork?: ExecutePatchTransactionInput['verifyDenyNetwork']
  readonly preserveWorktreeOnPatchFailure?: boolean
}

interface SubagentRunOutcome {
  readonly runId: string
  readonly role: SubagentRoleId
  readonly taskNodeId?: string
  readonly state: SubagentRunState
  readonly summary: string
  readonly rawReport?: string
  readonly artifactHandle?: string
  readonly structuredOutput?: JsonValue
  readonly error?: string
  readonly usage: SubagentUsage
  readonly budget: SubagentBudgetSnapshot
  readonly delegationDepth: number
  readonly effectiveContextMode: SubagentContextMode
  readonly forkFallbackReason?: SubagentForkFallbackReason
  readonly resumed: boolean
  readonly worktree?: SubagentWorktreeInfo
  readonly appliedFiles?: readonly string[]
  readonly patchCommitted?: boolean
  readonly patchRolledBack?: boolean
  readonly history: readonly ChatProviderMessage[]
  readonly wrapUpTriggered: boolean
  readonly compactionsPerformed: number
}

interface WorkerFinding {
  readonly messageId: string
  readonly fromRunId: string
  readonly fromKey: string
  readonly message: string
  readonly references?: readonly string[]
}

interface WorkerCoordinationHandle {
  takeFindings(): readonly WorkerFinding[]
  included(ids: readonly string[]): void
  needsDecision(): boolean
}

interface SteeringMessageItem {
  readonly id: string
  readonly message: string
  readonly createdAt: number
}

interface LiveSubagentHandle {
  readonly runId: string
  readonly role: SubagentRoleId
  readonly delegationDepth: number
  isBackground: boolean
  readonly abortController: AbortController
  readonly promise: Promise<SubagentRunOutcome>
  /** A worker may still be settling its report or releasing its worktree after the loop ends. */
  readonly acceptingSteering?: boolean
  readonly enqueueSteering: (entry: SteeringMessageItem) => void
  readonly requestWrapUp: (reason?: string) => void
  readonly promoteToBackground: () => boolean
  readonly getRecord: () => SubagentRunRecord
}

interface ActiveWorkerSemaphore {
  readonly maxActive: number
  readonly activeCount: () => number
  readonly tryAcquire: (runId: string) => boolean
  readonly release: (runId: string) => void
  readonly listActiveRunIds: () => readonly string[]
}

interface SharedOrchestrationTreeState {
  readonly semaphore: ActiveWorkerSemaphore
  readonly liveHandles: Map<string, LiveSubagentHandle>
  readonly pendingLaunches: Set<Promise<void>>
  readonly workerObservationsByRunId: Map<string, TurnObservations>
  readonly sessionAbortController: AbortController
  readonly fileLeases: FileLeaseRegistry
  settlementRevision?: number
}

interface SubagentCoordinatorOptions {
  readonly sessionId: string
  readonly provider: ChatProvider
  readonly parentRegistry: ToolRegistry
  /** Host-enabled agent controls, separate from the worker's workspace tool registry. */
  readonly parentOrchestrationTools?: readonly string[]
  readonly runStore?: SubagentRunStorePort
  readonly taskGraphStore?: SessionTaskGraphPort
  readonly eventSink?: SubagentEventSink
  readonly parentObservations?: TurnObservations
  readonly profiles?: readonly SubagentProfile[]
  readonly replaceBuiltInProfiles?: boolean
  readonly resolveProvider?: (profile: SubagentProfile) => OrchestratedSubagentProvider | undefined
  readonly parentModelKey?: string
  readonly parentApprovalMode?: ApprovalMode
  readonly parentSandboxMode?: SandboxMode
  readonly currentDepth?: number
  readonly maxDelegationDepth?: number
  readonly maxActiveWorkers?: number
  /** Per parent turn, shared with all descendant coordinators. */
  readonly turnLimits?: {
    /** Interactive assignments can finish naturally unless a caller sets explicit limits. */
    readonly unlimitedCoderSteps?: boolean
    readonly unlimitedReaderSteps?: boolean
    readonly unlimitedWorkerTime?: boolean
    readonly maxTasks?: number
    readonly maxSteps?: number
    readonly timeoutMs?: number
    readonly maxTotalWorkerTokens?: number
    readonly maxConsecutiveFailures?: number
  }
  readonly foregroundOnly?: boolean
  /** The host controls the schedule and limits for interactive model assignments. */
  readonly managedDelegation?: boolean
  /** Enable typed dialogue, assignment-scoped delivery and opt-in evidence sharing. */
  readonly coordination?: boolean
  /** Maximum wall time for a blocking decision before checkpointing. Zero disables this timer. */
  readonly decisionTimeoutMs?: number
  readonly callerCanDelegate?: SubagentDelegationCapability
  readonly projectInstructions?: string
  readonly cacheRetention?: CacheRetention
  readonly allowFork?: boolean
  readonly forkStaggerMs?: number
  readonly delay?: DelayFn
  readonly defaultMaxOutputTokens?: number
  readonly stepStallTimeoutMs?: number
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
  readonly dontAsk?: boolean
  readonly getForkContext?: () => SubagentForkContext | undefined
  readonly telemetry?: TelemetryContext
  readonly textGeneration?: TextGeneration
  readonly mcpToolCatalog?: readonly McpTool[]
  readonly resolveMcpToolAnnotations?: (
    serverId: string,
    toolName: string
  ) => McpToolAnnotations | undefined
  readonly getInitialTaint?: () => Partial<IfcTaintFlags> | undefined
  readonly onTaintObserved?: (summary: IfcTaintFlags) => void
  readonly worktreePool?: WorktreePool
  readonly fileLeases?: FileLeaseRegistry
  readonly patchTransaction?: SubagentPatchOptions
  readonly worktreeBash?: WorktreeWorkerBashOperationsOptions
  readonly createRunId?: (role: SubagentRoleId) => string
  readonly now?: () => number
  readonly parentRunId?: string
  readonly getParentRunId?: () => string | undefined
  readonly sharedTreeState?: SharedOrchestrationTreeState
}

function toSubagentUsage(usage: AggregatedUsage): SubagentUsage {
  return {
    inputTokens: Math.max(0, Math.round(usage.inputTokens)),
    cachedInputTokens: Math.max(0, Math.round(usage.cachedInputTokens)),
    cacheWriteTokens: Math.max(0, Math.round(usage.cacheWriteTokens)),
    outputTokens: Math.max(0, Math.round(usage.outputTokens)),
    reasoningTokens: Math.max(0, Math.round(usage.reasoningTokens)),
    totalTokens: Math.max(0, Math.round(usage.totalTokens)),
    stepsWithUsage: Math.max(0, Math.round(usage.stepsWithUsage))
  }
}

function addSubagentUsage(base: SubagentUsage, delta: SubagentUsage): SubagentUsage {
  return {
    inputTokens: base.inputTokens + delta.inputTokens,
    cachedInputTokens: base.cachedInputTokens + delta.cachedInputTokens,
    cacheWriteTokens: base.cacheWriteTokens + delta.cacheWriteTokens,
    outputTokens: base.outputTokens + delta.outputTokens,
    reasoningTokens: base.reasoningTokens + delta.reasoningTokens,
    totalTokens: base.totalTokens + delta.totalTokens,
    stepsWithUsage: base.stepsWithUsage + delta.stepsWithUsage
  }
}

function emptySubagentUsage(): SubagentUsage {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    stepsWithUsage: 0
  }
}

function createActiveWorkerSemaphore(maxActive: number): ActiveWorkerSemaphore {
  const cap = Math.max(1, Math.floor(maxActive))
  const active = new Set<string>()
  return {
    maxActive: cap,
    activeCount: () => active.size,
    tryAcquire(runId: string): boolean {
      if (active.has(runId)) return false
      if (active.size >= cap) return false
      active.add(runId)
      return true
    },
    release(runId: string): void {
      active.delete(runId)
    },
    listActiveRunIds: () => [...active]
  }
}

function mergeTaintSummary(base: IfcTaintFlags, delta: Partial<IfcTaintFlags>): IfcTaintFlags {
  return {
    privateDataRead: base.privateDataRead || delta.privateDataRead === true,
    untrustedExternalIngested:
      base.untrustedExternalIngested || delta.untrustedExternalIngested === true
  }
}

export type {
  ActiveWorkerSemaphore,
  DelayFn,
  LiveSubagentHandle,
  OrchestratedSubagentProvider,
  SharedOrchestrationTreeState,
  SteeringMessageItem,
  SubagentBudgetConfig,
  SubagentCoordinatorOptions,
  SubagentForkContext,
  SubagentPatchOptions,
  SubagentRunOutcome,
  WorkerCoordinationHandle,
  WorkerFinding
}
export {
  addSubagentUsage,
  createActiveWorkerSemaphore,
  DEFAULT_COMPACTION_MIN_REMAINING_STEPS,
  DEFAULT_COMPACTION_THRESHOLD_RATIO,
  DEFAULT_FORK_STAGGER_MS,
  DEFAULT_MAX_ACTIVE_WORKERS,
  DEFAULT_MAX_DELEGATION_DEPTH,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_RETRY_ATTEMPTS,
  DEFAULT_RETRY_DELAY_MS,
  DEFAULT_SOFT_WARNING_RATIO,
  emptySubagentUsage,
  isActiveSubagentState,
  isSettledSubagentState,
  MAX_PEER_FINDINGS,
  mergeTaintSummary,
  toSubagentUsage
}
