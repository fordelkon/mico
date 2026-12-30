import type {
  AgentEvent,
  AgentRunResult,
  AgentStep,
  AggregatedUsage,
  ExecutionJournal,
  FailureGuardOptions,
  SteeringSnapshot,
  TelemetryContext,
  ToolErrorKind,
  ToolExecutionTrace
} from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderMessage,
  ChatProviderReasoningPart,
  ChatProviderTextPart,
  JsonObject,
  JsonValue,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import type { ToolOperation } from '../ports/tool-contract'
import type { PromptSection } from '../prompt/system-prompt'
import type { BranchOptions, SessionTree } from '../session/session-tree'
import type { SessionTreeEntry } from '../session/types'
import type { RegisteredAgentTool } from '../tools/contract'
import type { WorkspaceOperations } from '../tools/operations/types'

/** Typed session-scoped state slot owned by a plugin (replaces monolithic SessionTurnState). */
interface StateKey<T> {
  readonly id: string
  readonly initial: () => T
  readonly onCompact?: (state: T, event: AfterCompactEvent) => T
  readonly onBranch?: (state: T, event: BranchEvent) => T
  readonly onReset?: (state: T) => T
}

/** Append-only session entry union persisted by a `KernelSessionStore`. */
type KernelSessionEntry =
  | {
      readonly type: 'message'
      readonly message: ChatProviderMessage
      readonly requestId?: string
    }
  | {
      readonly type: 'compaction'
      readonly summary: string
      readonly firstKeptEntryId: string | null
      readonly tokensBefore: number
      readonly trigger: 'manual' | 'auto'
      readonly readFiles?: readonly string[]
      readonly modifiedFiles?: readonly string[]
      readonly pinnedConstraints?: readonly string[]
    }
  | {
      readonly type: 'context_edit'
      readonly targetEntryId: string
      readonly replacement: ChatProviderMessage | null
    }
  | {
      readonly type: 'branch_summary'
      readonly fromEntryId: string
      readonly summary: string
      readonly readFiles?: readonly string[]
      readonly modifiedFiles?: readonly string[]
    }
  | {
      readonly type: 'custom'
      readonly namespace: string
      readonly data: JsonValue
    }
  | {
      readonly type: 'label'
      readonly targetEntryId: string
      readonly label: string
    }

interface TurnSteeringPort {
  receive(text: string): void
  snapshot(): SteeringSnapshot | undefined
}

/** Per-turn durability handle returned by `KernelSessionStore.beginTurn`. */
interface TurnHandle {
  readonly turnId: string
  /** Optional durable WAL journal passed straight into `@mico/agent-core`. */
  readonly journal?: ExecutionJournal
  /** Optional durable steering queue. */
  readonly steering?: TurnSteeringPort
  commit(result: AgentRunResult): Promise<void> | void
  abort(partial?: Partial<AgentRunResult>): Promise<void> | void
  fail(error: Error): Promise<void> | void
}

interface CompactionHandle {
  readonly compactionId: string
  accept(entry: Extract<KernelSessionEntry, { type: 'compaction' }>): Promise<void> | void
  cancel(): Promise<void> | void
}

interface BeginTurnInput {
  readonly sessionId: string
  readonly userMessage: ChatProviderMessage
  readonly metadata?: Readonly<Record<string, JsonValue>>
}

interface BeginCompactionInput {
  readonly sessionId: string
  readonly trigger: 'manual' | 'auto'
}

type SessionTreeView = Pick<
  SessionTree,
  'header' | 'leafId' | 'size' | 'getEntry' | 'getBranch' | 'getChildren' | 'getLeaves' | 'getLabel'
>

interface SessionSnapshot {
  readonly messages: readonly ChatProviderMessage[]
  readonly leafId: string | null
  readonly tree?: SessionTreeView
}

/**
 * Minimal 7-method session persistence port.
 * Built-in Memory and JSONL adapters take ~180 LoC; Desktop SQLite supplies WAL durability
 * behind `beginTurn -> TurnHandle.journal` without leaking host tables into the kernel.
 */
interface KernelSessionStore {
  readonly id: string
  loadSnapshot(): Promise<SessionSnapshot> | SessionSnapshot
  append(entry: KernelSessionEntry): Promise<SessionTreeEntry | void> | SessionTreeEntry | void
  setLeaf(entryId: string | null, options?: BranchOptions): Promise<void> | void
  beginTurn(input: BeginTurnInput): Promise<TurnHandle> | TurnHandle
  beginCompaction?(input: BeginCompactionInput): Promise<CompactionHandle> | CompactionHandle
  hasUnsettledToolOutcomes?(): Promise<boolean> | boolean
  flush?(): Promise<void>
  reset?(): Promise<void> | void
}

interface PolicyAuthorizationRequest {
  readonly sessionId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly input: JsonObject
  readonly operation: ToolOperation
  readonly cwd: string | null
  /** Set when a plugin hook explicitly upgraded a normally-allowed call to require approval. */
  readonly pluginAskReason?: string
}

type PolicyDecision =
  | { readonly decision: 'allow'; readonly reason?: string }
  | { readonly decision: 'deny'; readonly reason: string }

interface PolicyAuthorizationContext {
  readonly signal: AbortSignal
  /** Pauses active turn duration tracking while waiting for interactive host approval. */
  readonly pauseTimer?: (reason: string) => () => void
}

/** Host-owned side-effect authorization seam (ADR-006). Plugins may narrow, never bypass. */
interface PolicyGate {
  authorize(
    request: PolicyAuthorizationRequest,
    context: PolicyAuthorizationContext
  ): Promise<PolicyDecision>
  revalidate?(request: PolicyAuthorizationRequest): Promise<void> | void
}

type ApprovalPolicyPreset = 'deny-all' | 'auto-approve' | PolicyGate
type PolicyWrapper = (next: PolicyGate) => PolicyGate

interface BeforeTurnEvent {
  readonly sessionId: string
  readonly promptText: string
  readonly cwd: string | null
  readonly workspaceGeneration: number
  readonly metadata?: Readonly<Record<string, JsonValue>>
}

interface AfterTurnEvent {
  readonly sessionId: string
  readonly assistantText: string
  readonly steps: number
  readonly aborted: boolean
  readonly errorMessage?: string
}

interface BeforeStepEvent {
  readonly sessionId: string
  readonly step: number
  readonly messages: readonly ChatProviderMessage[]
  readonly toolsAllowed: boolean
  readonly thinkingMode?: 'none' | 'budget' | 'adaptive'
}

interface BeforeStepPatch {
  readonly messages?: ChatProviderMessage[]
  readonly thinkingEffort?: ThinkingSelection
}

interface AfterStepEvent {
  readonly sessionId: string
  readonly step: AgentStep
  readonly history: readonly ChatProviderMessage[]
  readonly usage?: ProviderUsage
  readonly cwd: string | null
  readonly signal: AbortSignal
  readonly maxSteps?: number
  readonly remainingSteps?: number
  readonly elapsedMs?: number
}

interface AfterStepDecision {
  readonly action: 'continue' | 'stop'
  readonly disableTools?: boolean
  readonly continuationPrompt?: string
}

interface BeforeToolCallEvent {
  readonly sessionId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly input: JsonObject
  readonly cwd: string | null
  readonly signal: AbortSignal
}

type BeforeToolCallDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'require_approval'; readonly reason?: string }
  | { readonly action: 'block'; readonly reason: string }
  | {
      readonly action: 'modify'
      readonly input: JsonObject
      readonly requireApprovalReason?: string
    }

interface AfterToolResultEvent {
  readonly sessionId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly input: JsonObject
  readonly output: string
  readonly details?: JsonValue
  readonly isError: boolean
  readonly errorKind?: ToolErrorKind
  readonly cwd: string | null
  readonly signal: AbortSignal
}

interface AfterToolResultPatch {
  readonly output?: string
  readonly details?: JsonValue
  readonly isError?: boolean
}

interface BeforeCompactEvent {
  readonly sessionId: string
  readonly messageCount: number
  readonly estimatedTokens: number
}

interface BeforeCompactDecision {
  readonly cancel?: boolean
  readonly customInstructions?: string
}

interface AfterCompactEvent {
  readonly sessionId: string
  readonly summary: string
  readonly readFiles: readonly string[]
  readonly modifiedFiles: readonly string[]
}

interface BranchEvent {
  readonly sessionId: string
  readonly targetEntryId: string | null
}

interface PluginErrorEvent {
  readonly pluginName: string
  readonly hook: string
  readonly error: Error
}

interface PluginContext {
  readonly sessionId: string
  readonly cwd: string | null
  readonly signal?: AbortSignal
  getState<T>(key: StateKey<T>): T
  setState<T>(key: StateKey<T>, value: T): void
  appendEntry(namespace: string, data: JsonValue): Promise<void>
  emit(namespace: string, payload: JsonValue): void
  readonly tools: {
    list(): readonly string[]
    setActive(names: readonly string[]): void
  }
}

interface PluginAPI {
  registerTool(tool: RegisteredAgentTool): void
  registerPromptSection(section: PromptSection): void
  wrapPolicy(wrapper: PolicyWrapper): void
  onBeforeTurn(handler: (event: BeforeTurnEvent, ctx: PluginContext) => Promise<void> | void): void
  onAfterTurn(handler: (event: AfterTurnEvent, ctx: PluginContext) => Promise<void> | void): void
  onBeforeStep(
    handler: (
      event: BeforeStepEvent,
      ctx: PluginContext
    ) => Promise<BeforeStepPatch | void> | BeforeStepPatch | void
  ): void
  onAfterStep(
    handler: (
      event: AfterStepEvent,
      ctx: PluginContext
    ) => Promise<AfterStepDecision | void> | AfterStepDecision | void
  ): void
  onBeforeToolCall(
    handler: (
      event: BeforeToolCallEvent,
      ctx: PluginContext
    ) => Promise<BeforeToolCallDecision | void> | BeforeToolCallDecision | void
  ): void
  onAfterToolResult(
    handler: (
      event: AfterToolResultEvent,
      ctx: PluginContext
    ) => Promise<AfterToolResultPatch | void> | AfterToolResultPatch | void
  ): void
  onBeforeCompact(
    handler: (
      event: BeforeCompactEvent,
      ctx: PluginContext
    ) => Promise<BeforeCompactDecision | void> | BeforeCompactDecision | void
  ): void
  onAfterCompact(
    handler: (event: AfterCompactEvent, ctx: PluginContext) => Promise<void> | void
  ): void
  onDispose(handler: () => Promise<void> | void): void
}

interface AgentPlugin {
  readonly name: string
  setup(api: PluginAPI): Promise<void> | void
}

type SessionEvent =
  | AgentEvent
  | { readonly type: 'plugin_event'; readonly namespace: string; readonly payload: JsonValue }

type CoreToolPreset = 'minimal' | 'readonly' | 'none'

interface KernelToolOptions {
  /** `minimal` = Read/Write/Edit/Bash (default); `readonly` = Read/Glob/Grep; `none` = custom/plugin tools only. */
  readonly preset?: CoreToolPreset
  readonly custom?: readonly RegisteredAgentTool[]
  readonly include?: readonly string[]
  readonly exclude?: readonly string[]
  readonly operations?: WorkspaceOperations
}

interface KernelContextOptions {
  readonly systemPrompt?: string
  readonly appendSystemPrompt?: string
  readonly projectGuidance?: string
  readonly discoverGuidance?: boolean
  readonly cacheRetention?: CacheRetention
  readonly maxSummaryChars?: number
}

interface KernelLimits {
  readonly maxSteps?: number
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
  readonly maxRetryAfterMs?: number
  readonly stepStallTimeoutMs?: number
  /** Active execution duration ceiling (excluding interactive approval pauses). */
  readonly maxDurationMs?: number
  readonly failureGuard?: false | FailureGuardOptions
}

type ProviderResolver = ChatProvider | (() => ChatProvider | Promise<ChatProvider>)

interface CreateSessionOptions {
  readonly provider: ProviderResolver
  readonly cwd: string | null
  readonly sessionId?: string
  readonly thinkingEffort?: ThinkingSelection
  /** Persistence adapter. Defaults to an in-memory tree store. */
  readonly store?: KernelSessionStore
  readonly tools?: KernelToolOptions
  /** Deterministic side-effect gate. Defaults to `'deny-all'`. */
  readonly policy?: ApprovalPolicyPreset
  readonly context?: KernelContextOptions
  readonly limits?: KernelLimits
  readonly plugins?: readonly AgentPlugin[]
  readonly pluginHookTimeoutMs?: number
  readonly onPluginError?: (event: PluginErrorEvent) => void
  readonly telemetry?: TelemetryContext
}

interface KernelPromptOptions {
  readonly signal?: AbortSignal
  readonly provider?: ChatProvider
  readonly thinkingEffort?: ThinkingSelection
  readonly policy?: ApprovalPolicyPreset
  readonly metadata?: Readonly<Record<string, JsonValue>>
}

interface KernelPromptResult {
  readonly text: string
  readonly steps: readonly AgentStep[]
  readonly toolTraces: readonly ToolExecutionTrace[]
  readonly messages: readonly ChatProviderMessage[]
  readonly usage: AggregatedUsage
  readonly events: readonly SessionEvent[]
  readonly aborted: boolean
}

interface KernelCompactOptions {
  readonly customInstructions?: string
  readonly keepRecentTokens?: number
  readonly signal?: AbortSignal
}

interface KernelCompactionResult {
  readonly compacted: boolean
  readonly summary?: string
  readonly tokensBefore: number
  readonly readFiles: readonly string[]
  readonly modifiedFiles: readonly string[]
  readonly pinnedConstraints?: readonly string[]
}

interface KernelWorkspaceCheckpoint {
  readonly id: string
  readonly label?: string
  readonly leafId: string | null
  readonly createdAt: number
  readonly fileCount: number
  readonly backend?: 'shadow-git' | 'memory'
}

type KernelUserMessage = {
  readonly role: 'user'
  readonly parts: Array<ChatProviderTextPart | ChatProviderReasoningPart>
}

interface KernelAgentSession {
  readonly id: string
  readonly cwd: string | null
  prompt(
    input: string | KernelUserMessage,
    options?: KernelPromptOptions
  ): Promise<KernelPromptResult>
  steer(text: string): void
  followUp(text: string): void
  abort(): Promise<void>
  reset(): Promise<void>
  setModel(provider: ProviderResolver): void
  setThinking(thinkingEffort: ThinkingSelection): void
  getUsage(): AggregatedUsage
  subscribe(listener: (event: SessionEvent) => void): () => void
  readonly history: {
    messages(): Promise<readonly ChatProviderMessage[]>
    tree(): Promise<SessionTreeView | undefined>
    compact(options?: KernelCompactOptions): Promise<KernelCompactionResult>
    branch(entryId: string | null, options?: BranchOptions): Promise<void>
    label(entryId: string, label: string): Promise<void>
  }
  readonly tools: {
    list(): readonly string[]
    setActive(names: readonly string[]): void
  }
  readonly workspace: {
    checkpoint(label?: string): Promise<KernelWorkspaceCheckpoint>
    rewind(checkpointId: string, options?: BranchOptions): Promise<void>
  }
  dispose(timeoutMs?: number): Promise<void>
}

export type {
  AfterCompactEvent,
  AfterStepDecision,
  AfterStepEvent,
  AfterToolResultEvent,
  AfterToolResultPatch,
  AfterTurnEvent,
  AgentPlugin,
  ApprovalPolicyPreset,
  BeforeCompactDecision,
  BeforeCompactEvent,
  BeforeStepEvent,
  BeforeStepPatch,
  BeforeToolCallDecision,
  BeforeToolCallEvent,
  BeforeTurnEvent,
  BeginCompactionInput,
  BeginTurnInput,
  BranchEvent,
  CompactionHandle,
  CoreToolPreset,
  CreateSessionOptions,
  KernelAgentSession,
  KernelCompactionResult,
  KernelCompactOptions,
  KernelContextOptions,
  KernelLimits,
  KernelPromptOptions,
  KernelPromptResult,
  KernelSessionEntry,
  KernelSessionStore,
  KernelToolOptions,
  KernelUserMessage,
  KernelWorkspaceCheckpoint,
  PluginAPI,
  PluginContext,
  PluginErrorEvent,
  PolicyAuthorizationContext,
  PolicyAuthorizationRequest,
  PolicyDecision,
  PolicyGate,
  PolicyWrapper,
  ProviderResolver,
  SessionEvent,
  SessionSnapshot,
  SessionTreeView,
  StateKey,
  TurnHandle,
  TurnSteeringPort
}
