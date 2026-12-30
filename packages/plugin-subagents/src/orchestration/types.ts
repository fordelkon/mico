import type { AggregatedUsage, TelemetryContext, TextGeneration } from '@mico/agent-core'
import type {
  RegisteredAgentTool,
  SessionTaskGraphPort,
  SubagentEventSink,
  SubagentRunStorePort,
  ToolInterceptors
} from '@mico/coding-agent/primitives'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderMessage,
  ChatProviderTool,
  JsonObject,
  JsonValue,
  ThinkingSelection
} from '@mico/ai-providers'
import type {
  ApprovalMode,
  IfcTaintFlags,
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
import { DEFAULT_SUBAGENT_MAX_ACTIVE_WORKERS, isActiveSubagentState } from '@mico/protocol'
import type { FileLeaseRegistry } from '../isolation/file-leases'
import type {
  ExecutePatchTransactionInput,
  PatchAntiCheatScanner,
  PatchBashOperationsFactory,
  PatchReceiptCodec
} from '../isolation/patch-transaction'
import type { WorktreePool, WorktreeWorkerBashOperationsOptions } from '../isolation/worktree-pool'
import type {
  SubagentChildRunCodeToolFactory,
  SubagentMcpTool,
  SubagentObservationStore,
  SubagentPrepareTurnInput,
  SubagentShellAnalyzer,
  SubagentToolRegistry
} from './ports'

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
const HANDLE_PATTERN = /^[a-f0-9]{24}$/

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

interface SubagentOutputValidator {
  readonly validate: (
    value: JsonValue
  ) =>
    | { readonly ok: true; readonly value: JsonValue }
    | { readonly ok: false; readonly error: string }
  readonly description?: string
}

interface OrchestrationArtifactSpillMeta {
  readonly runId: string
  readonly workerId: string
  readonly role: SubagentRoleId
  readonly byteLength: number
}

type OrchestrationRootEvidence = string | JsonObject

interface OrchestrationBeforeDelegateContext {
  readonly runId: string
  readonly workerId: string
  readonly role: SubagentRoleId
  readonly profile: SubagentProfile
  readonly parentToolCallId?: string
  readonly task: string
  readonly isResume: boolean
  readonly delegationDepth: number
  readonly allowedTools: readonly string[]
  readonly approvalMode: ApprovalMode
  readonly sandboxMode: SandboxMode
  readonly isWritable: boolean
  readonly ownedPaths?: readonly string[]
  readonly verifyCommand?: string
  readonly rootEvidence?: OrchestrationRootEvidence
  readonly signal: AbortSignal
}

type OrchestrationBeforeDelegateDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'block'; readonly reason: string }
  | {
      readonly action: 'modify'
      readonly task?: string
      readonly ownedPaths?: readonly string[]
    }

interface OrchestrationAfterDelegateContext {
  readonly runId: string
  readonly workerId: string
  readonly role: SubagentRoleId
  readonly profile: SubagentProfile
  readonly parentToolCallId?: string
  readonly task: string
  readonly isResume: boolean
  readonly delegationDepth: number
  readonly allowedTools: readonly string[]
  readonly isWritable: boolean
  readonly ownedPaths?: readonly string[]
  readonly outcome: SubagentRunOutcome
  readonly rawReport?: string
  readonly rootEvidence?: OrchestrationRootEvidence
  readonly signal: AbortSignal
}

type OrchestrationAfterDelegateDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'block'; readonly reason: string }
  | { readonly action: 'redact'; readonly summary: string; readonly reason?: string }

interface Tier1AuthorizationContext {
  readonly runId: string
  readonly workerId: string
  readonly role: SubagentRoleId
  readonly tier1Paths: readonly string[]
  readonly ownedPaths: readonly string[]
  readonly signal: AbortSignal
}

interface Tier1AuthorizationDecision {
  readonly allowed: boolean
  readonly reason?: string
}

interface SubagentPatchOptions {
  readonly verifyTimeoutMs?: number
  readonly gitExecutable?: string
  readonly runVerifyCommand?: ExecutePatchTransactionInput['runVerifyCommand']
  readonly verifySandboxMode?: ExecutePatchTransactionInput['verifySandboxMode']
  readonly verifySandboxFailClosed?: ExecutePatchTransactionInput['verifySandboxFailClosed']
  readonly verifyDenyNetwork?: ExecutePatchTransactionInput['verifyDenyNetwork']
  readonly antiCheatScanner?: PatchAntiCheatScanner
  readonly receiptCodec?: PatchReceiptCodec
  readonly bashOperationsFactory?: PatchBashOperationsFactory
  readonly preserveWorktreeOnPatchFailure?: boolean
}

interface SubagentRunOutcome {
  readonly runId: string
  readonly workerId: string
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
  readonly disableTools?: boolean
  readonly createdAt: number
}

interface LiveSubagentHandle {
  readonly runId: string
  readonly workerId: string
  readonly role: SubagentRoleId
  readonly delegationDepth: number
  isBackground: boolean
  readonly abortController: AbortController
  readonly promise: Promise<SubagentRunOutcome>
  /** A worker may still be reviewing its report or releasing its worktree after the loop ends. */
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

interface ChildRegistryBuildRequest {
  readonly runId: string
  readonly workerId: string
  readonly role: SubagentRoleId
  readonly parentToolCallId?: string
  readonly allowedTools: readonly string[]
  readonly approvalMode: ApprovalMode
  readonly sandboxMode: SandboxMode
  readonly profile: SubagentProfile
  readonly delegationDepth: number
  readonly cwd?: string
  readonly interceptors?: ToolInterceptors
}

interface SharedOrchestrationTreeState {
  readonly semaphore: ActiveWorkerSemaphore
  readonly liveHandles: Map<string, LiveSubagentHandle>
  readonly workerObservationsByRunId: Map<string, SubagentObservationStore>
  readonly sessionAbortController: AbortController
  readonly fileLeases: FileLeaseRegistry
  settlementRevision?: number
}

interface SubagentCoordinatorOptions {
  readonly sessionId: string
  readonly provider: ChatProvider
  readonly parentRegistry: SubagentToolRegistry
  /** Host-enabled agent controls, separate from the worker's workspace tool registry. */
  readonly parentOrchestrationTools?: readonly string[]
  readonly createChildRegistry?: (request: ChildRegistryBuildRequest) => SubagentToolRegistry
  readonly runStore?: SubagentRunStorePort
  readonly taskGraphStore?: SessionTaskGraphPort
  readonly eventSink?: SubagentEventSink
  readonly parentObservations?: SubagentObservationStore
  /** Optional per-worker observation store factory (e.g., backed by `TurnObservations`). */
  readonly createObservationStore?: () => SubagentObservationStore
  /** Optional context projector invoked before each child model step. */
  readonly prepareTurnInput?: SubagentPrepareTurnInput
  /** Optional worker-bound `ReadToolResult` tool builder for child registries. */
  readonly createReadToolResult?: (
    observations: SubagentObservationStore
  ) => RegisteredAgentTool | undefined
  /** Optional child-scoped `RunCode` tool builder wired by host/runtime composition. */
  readonly createChildRunCodeTool?: SubagentChildRunCodeToolFactory
  /** Optional shell command analyzer for child Bash execution, taint, and verification checks. */
  readonly shellAnalyzer?: SubagentShellAnalyzer
  /** Optional predicate identifying successful Bash verification inputs to clear edit reminders. */
  readonly isVerificationInput?: (input: JsonObject) => boolean
  readonly onSpillArtifact?: (
    content: string,
    meta: OrchestrationArtifactSpillMeta
  ) => string | undefined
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
  readonly foregroundPromoteAfterMs?: number
  readonly defaultMaxOutputTokens?: number
  readonly stepStallTimeoutMs?: number
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
  readonly dontAsk?: boolean
  readonly getForkContext?: () => SubagentForkContext | undefined
  readonly outputValidator?: SubagentOutputValidator
  readonly telemetry?: TelemetryContext
  readonly textGeneration?: TextGeneration
  readonly mcpToolCatalog?: readonly SubagentMcpTool[]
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
  readonly authorizeTier1Manifests?: (
    context: Tier1AuthorizationContext
  ) => Promise<Tier1AuthorizationDecision> | Tier1AuthorizationDecision
  readonly onBeforeDelegate?: (
    context: OrchestrationBeforeDelegateContext
  ) =>
    | Promise<OrchestrationBeforeDelegateDecision | void>
    | OrchestrationBeforeDelegateDecision
    | void
  readonly onAfterDelegate?: (
    context: OrchestrationAfterDelegateContext
  ) =>
    | Promise<OrchestrationAfterDelegateDecision | void>
    | OrchestrationAfterDelegateDecision
    | void
  readonly rootEvidence?: OrchestrationRootEvidence
  readonly getRootEvidence?: () => OrchestrationRootEvidence | undefined
  readonly createRunId?: (role: SubagentRoleId) => string
  readonly createWorkerId?: (role: SubagentRoleId) => string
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

function isSettledSubagentState(state: SubagentRunState): boolean {
  return (
    state === 'completed' ||
    state === 'needs_decision' ||
    state === 'partial_budget' ||
    state === 'waiting_merge' ||
    state === 'failed' ||
    state === 'timeout' ||
    state === 'aborted' ||
    state === 'merged' ||
    state === 'discarded'
  )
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
  WorkerCoordinationHandle,
  WorkerFinding,
  ActiveWorkerSemaphore,
  ChildRegistryBuildRequest,
  DelayFn,
  LiveSubagentHandle,
  OrchestratedSubagentProvider,
  OrchestrationAfterDelegateContext,
  OrchestrationAfterDelegateDecision,
  OrchestrationArtifactSpillMeta,
  OrchestrationBeforeDelegateContext,
  OrchestrationBeforeDelegateDecision,
  OrchestrationRootEvidence,
  SharedOrchestrationTreeState,
  SteeringMessageItem,
  SubagentBudgetConfig,
  SubagentCoordinatorOptions,
  SubagentForkContext,
  SubagentOutputValidator,
  SubagentPatchOptions,
  SubagentRunOutcome,
  Tier1AuthorizationContext,
  Tier1AuthorizationDecision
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
  HANDLE_PATTERN,
  isActiveSubagentState,
  isSettledSubagentState,
  MAX_PEER_FINDINGS,
  mergeTaintSummary,
  toSubagentUsage
}
