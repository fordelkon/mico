import type {
  AggregatedUsage,
  TelemetryContext,
  ToolBatchRequest,
  ToolExecution
} from '@mico/agent-core'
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
  DelegateTaskResult,
  McpToolAnnotations,
  PermissionMode,
  SubagentContextMode,
  SubagentDelegationCapability,
  SubagentForkFallbackReason,
  SubagentProfile
} from '@mico/protocol/schemas'
import type { TurnObservations } from '../../context/observations'
import type { RegisteredAgentTool } from '../../tools/contract'
import type { ToolInterceptors } from '../../tools/execution/interceptors'
import type { McpTool } from '../../tools/mcp-tools'
import type { ToolRegistry } from '../../tools/registry'
import type { ProgramTaintSummary, ToolProgramOptions } from '../../tools/code-mode/tool-program'
import type { FileLeaseRegistry } from '../isolation/file-leases'
import type {
  ExecutePatchTransactionInput,
  PatchTransactionResult
} from '../isolation/patch-transaction'
import type { WorktreePool, WorktreeWorkerBashOperationsOptions } from '../isolation/worktree-pool'
import type { ResearchForkContext } from '../research/types'
import type { SubagentWorkerStore } from './worker-store'

interface ResolvedSubagentProvider {
  readonly provider: ChatProvider
  readonly modelKey?: string
  readonly thinkingEffort?: ThinkingSelection
}

interface SubagentArtifactSpillMeta {
  readonly workerId: string
  readonly role: string
  readonly byteLength: number
}

interface ChildRegistryRequest {
  readonly workerId: string
  readonly role: string
  readonly parentToolCallId: string
  readonly allowedTools: readonly string[]
  readonly permissionMode: PermissionMode
  readonly profile: SubagentProfile
  readonly delegationDepth: number
  readonly cwd?: string
  readonly interceptors?: ToolInterceptors
}

type SubagentRootEvidence = string | JsonObject

interface SubagentBeforeDelegateContext {
  readonly workerId: string
  readonly role: string
  readonly profile: SubagentProfile
  readonly parentToolCallId: string
  readonly task: string
  readonly isResume: boolean
  readonly delegationDepth: number
  readonly allowedTools: readonly string[]
  readonly permissionMode: PermissionMode
  readonly isWritable: boolean
  readonly ownedPaths?: readonly string[]
  readonly verifyCommand?: string
  readonly rootEvidence?: SubagentRootEvidence
  readonly signal: AbortSignal
}

type SubagentBeforeDelegateDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'block'; readonly reason: string }
  | {
      readonly action: 'modify'
      readonly task?: string
      readonly ownedPaths?: readonly string[]
    }

interface SubagentAfterDelegateContext {
  readonly workerId: string
  readonly role: string
  readonly profile: SubagentProfile
  readonly parentToolCallId: string
  readonly task: string
  readonly isResume: boolean
  readonly delegationDepth: number
  readonly allowedTools: readonly string[]
  readonly isWritable: boolean
  readonly ownedPaths?: readonly string[]
  readonly result: DelegateTaskResult
  readonly rawReport?: string
  readonly rootEvidence?: SubagentRootEvidence
  readonly signal: AbortSignal
}

type SubagentAfterDelegateDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'block'; readonly reason: string }
  | { readonly action: 'redact'; readonly summary: string; readonly reason?: string }

interface WritableWorkerLoopOutcome {
  readonly status: 'completed' | 'failed' | 'timeout'
  readonly finalReport?: string
  readonly structuredOutput?: JsonValue
  readonly error?: string
  readonly latestWorkerHistory: readonly ChatProviderMessage[]
  readonly invocationSteps: number
  readonly invocationUsage: AggregatedUsage
}

interface WritableWorkerRunInput {
  readonly worktreePath: string
  readonly interceptors?: ToolInterceptors
  readonly childRegistry?: ToolRegistry
}

interface WritableWorkerExecutionRequest {
  readonly workerId: string
  readonly role: string
  readonly parentToolCallId: string
  readonly mainCwd: string
  readonly profile: SubagentProfile
  readonly allowedTools: readonly string[]
  readonly permissionMode: PermissionMode
  readonly ownedPaths: readonly string[]
  readonly verifyCommand?: string
  readonly delegationDepth: number
  readonly signal: AbortSignal
  readonly runInWorktree: (input: WritableWorkerRunInput) => Promise<WritableWorkerLoopOutcome>
}

interface WritableWorkerExecutionResult {
  readonly outcome: WritableWorkerLoopOutcome
  readonly patchResult?: PatchTransactionResult
}

interface SubagentPatchTransactionOptions {
  readonly verifyTimeoutMs?: number
  readonly gitExecutable?: string
  readonly runVerifyCommand?: ExecutePatchTransactionInput['runVerifyCommand']
  readonly verifySandboxMode?: ExecutePatchTransactionInput['verifySandboxMode']
  readonly verifySandboxFailClosed?: ExecutePatchTransactionInput['verifySandboxFailClosed']
  readonly verifyDenyNetwork?: ExecutePatchTransactionInput['verifyDenyNetwork']
  readonly preserveWorktreeOnPatchFailure?: boolean
}

interface DelegateTaskToolOptions {
  /** Default provider used when `resolveProvider` does not supply a role-specific override. */
  readonly provider: ChatProvider
  /** Parent authorized tool registry used to derive monotonic toolset attenuation and execute calls. */
  readonly parentRegistry: ToolRegistry
  /** Optional factory to build a role/worker-specific child ToolRegistry (e.g., worktree + leases + attenuated permissions). */
  readonly createChildRegistry?: (request: ChildRegistryRequest) => ToolRegistry
  /** Parent's effective permission mode; child permissions can only narrow, never widen. Defaults to `'default'`. */
  readonly parentPermissionMode?: PermissionMode
  /** Current delegation depth of the calling agent (root coordinator = 0). */
  readonly currentDepth?: number
  /** Maximum allowed delegation depth for this coordinator (hard-capped at `MAX_DELEGATION_DEPTH = 4`). */
  readonly maxDelegationDepth?: number
  /** Calling agent's own delegation capability (`false` enforces depth cap 1). */
  readonly callerCanDelegate?: SubagentDelegationCapability
  /** Custom user-registered profiles merged on top of built-in profiles (or exclusive when `replaceBuiltInProfiles` is true). */
  readonly profiles?: readonly SubagentProfile[]
  /** When true, only `profiles` are registered without implicitly merging extra built-in roles such as `coder`. */
  readonly replaceBuiltInProfiles?: boolean
  /** Optional role-aware provider router for heterogeneous model/effort dispatch. */
  readonly resolveProvider?: (profile: SubagentProfile) => ResolvedSubagentProvider | undefined
  /** Parent model key used to detect heterogeneous worker models and safely downgrade `fork` to `isolated`. */
  readonly parentModelKey?: string
  /** Attributed project guidance injected into isolated workers. */
  readonly projectInstructions?: string
  /** Inherited prompt-cache retention policy; defaults to `'short'`. */
  readonly cacheRetention?: CacheRetention
  /** Allow fork mode when requested by a profile or call (defaults to `true`). */
  readonly allowFork?: boolean
  /** Fail closed on any child tool call requiring interactive approval (for headless/background workers). */
  readonly dontAsk?: boolean
  /** Supplies a snapshot of the active parent turn's warm KV-cache prefix for `contextMode: 'fork'`. */
  readonly getForkContext?: () => ResearchForkContext | undefined
  /** Optional parent telemetry context propagated to subagent runs via child spans. */
  readonly telemetry?: TelemetryContext
  /** Optional session-shared resumable worker snapshot LRU store (defaults to an internal 8-slot LRU). */
  readonly workerStore?: SubagentWorkerStore
  /** Optional Waggle CAS artifact spill callback invoked when a worker report exceeds 8 KiB. */
  readonly onSpillArtifact?: (
    content: string,
    meta: SubagentArtifactSpillMeta
  ) => string | undefined
  /** Optional parent observations store used as fallback CAS spillover if `onSpillArtifact` is omitted. */
  readonly parentObservations?: TurnObservations
  /** Optional MCP tool catalog used to enforce `profile.mcpGate` annotations fail-closed. */
  readonly mcpToolCatalog?: readonly McpTool[]
  /** Optional MCP annotation resolver used to enforce `profile.mcpGate` fail-closed. */
  readonly resolveMcpToolAnnotations?: (
    serverId: string,
    toolName: string
  ) => McpToolAnnotations | undefined
  /** Optional initial taint snapshot inherited from the parent turn into the worker and its RunToolProgram. */
  readonly getInitialTaint?: ToolProgramOptions['getInitialTaint']
  /** Optional taint propagation callback notifying parent when the worker reads private data or ingests external output. */
  readonly onTaintObserved?: ToolProgramOptions['onTaintObserved']
  /** Optional isolated WorktreePool enabling built-in worktree + lease + bulkhead + patch-transaction execution for writable roles. */
  readonly worktreePool?: WorktreePool
  /** Optional FileLeaseRegistry paired with `worktreePool` (defaults to an internal registry when `worktreePool` is set). */
  readonly fileLeases?: FileLeaseRegistry
  /** Optional configuration forwarded to `executePatchTransaction` for built-in writable worker commits. */
  readonly patchTransaction?: SubagentPatchTransactionOptions
  /** Optional worktree OS sandbox Bash options for built-in writable `worktreePool` workers. */
  readonly worktreeBash?: WorktreeWorkerBashOperationsOptions
  /** Optional custom isolated worktree orchestrator for writable roles (alternative to built-in `worktreePool`). */
  readonly runWritableWorker?: (
    request: WritableWorkerExecutionRequest
  ) => Promise<WritableWorkerExecutionResult>
  /** Optional outbound handoff hook invoked before spawning/resuming a worker (fails closed on block or throw). */
  readonly onBeforeDelegate?: (
    context: SubagentBeforeDelegateContext
  ) => Promise<SubagentBeforeDelegateDecision | void> | SubagentBeforeDelegateDecision | void
  /** Optional return handoff hook invoked before returning a worker summary to the parent (fails closed on block or throw). */
  readonly onAfterDelegate?: (
    context: SubagentAfterDelegateContext
  ) => Promise<SubagentAfterDelegateDecision | void> | SubagentAfterDelegateDecision | void
  /** Host-side root evidence passed ONLY to handoff hooks (`onBeforeDelegate`/`onAfterDelegate`); never injected into worker prompts. */
  readonly rootEvidence?: SubagentRootEvidence
  /** Dynamic host-side root evidence getter passed ONLY to handoff hooks; never injected into worker prompts. */
  readonly getRootEvidence?: () => SubagentRootEvidence | undefined
  /** Optional worker ID generator for deterministic testing. */
  readonly createWorkerId?: (role: string) => string
}

interface ResumableWorkerSnapshot {
  readonly workerId: string
  readonly role: string
  readonly effectiveContextMode: SubagentContextMode
  readonly forkPrefix: readonly ChatProviderMessage[]
  readonly forkTools?: readonly ChatProviderTool[]
  readonly forkSessionId?: string
  readonly forkInputBudgetTokens?: number
  readonly ownedPaths?: readonly string[]
  readonly verifyCommand?: string
  readonly messages: readonly ChatProviderMessage[]
  readonly observations: TurnObservations
  readonly usage: AggregatedUsage
  readonly stepsUsed: number
  readonly delegationDepth: number
  readonly createdAt: number
  readonly updatedAt: number
}

interface MutableResumableWorkerSnapshot {
  workerId: string
  role: string
  effectiveContextMode: SubagentContextMode
  forkPrefix: readonly ChatProviderMessage[]
  forkTools?: readonly ChatProviderTool[]
  forkSessionId?: string
  forkInputBudgetTokens?: number
  ownedPaths?: readonly string[]
  verifyCommand?: string
  messages: readonly ChatProviderMessage[]
  observations: TurnObservations
  usage: AggregatedUsage
  stepsUsed: number
  delegationDepth: number
  createdAt: number
  updatedAt: number
}

interface ResolvedChildAllowedTools {
  readonly allowedTools: string[]
  readonly childCanDelegate: boolean
}

interface ForkResolution {
  readonly forkContext?: ResearchForkContext
  readonly fallbackReason?: SubagentForkFallbackReason
}

interface EnforcedChildDispatcher {
  readonly definitions: readonly ChatProviderTool[]
  readonly historyBudgets: ReadonlyMap<string, number>
  executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]>
}

interface ChildDispatcherContext {
  readonly profile: SubagentProfile
  readonly effectivePermissionMode: PermissionMode
  readonly delegationDepth: number
  readonly effectiveMaxDepth: number
  readonly childCanDelegate: boolean
  readonly workerProvider: ChatProvider
  readonly workerModelKey?: string
  readonly workerTelemetry?: TelemetryContext
  readonly workerStore: SubagentWorkerStore
  readonly fileLeases: FileLeaseRegistry
  readonly getWorkerTaint: () => ProgramTaintSummary
  readonly observeWorkerTaint: (summary: ProgramTaintSummary) => void
  readonly rootEvidence?: SubagentRootEvidence
  readonly createNestedDelegateTaskTool: (
    nestedOptions: DelegateTaskToolOptions
  ) => RegisteredAgentTool
}

export type {
  ChildDispatcherContext,
  ChildRegistryRequest,
  DelegateTaskToolOptions,
  EnforcedChildDispatcher,
  ForkResolution,
  MutableResumableWorkerSnapshot,
  ResolvedChildAllowedTools,
  ResolvedSubagentProvider,
  ResumableWorkerSnapshot,
  SubagentAfterDelegateContext,
  SubagentAfterDelegateDecision,
  SubagentArtifactSpillMeta,
  SubagentBeforeDelegateContext,
  SubagentBeforeDelegateDecision,
  SubagentPatchTransactionOptions,
  SubagentRootEvidence,
  WritableWorkerExecutionRequest,
  WritableWorkerExecutionResult,
  WritableWorkerLoopOutcome,
  WritableWorkerRunInput
}
