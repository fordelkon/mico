import type {
  AgentEvent,
  AgentStep,
  AggregatedUsage,
  QueueMode,
  TelemetryContext,
  ToolExecutionTrace
} from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderMessage,
  FauxChatProvider,
  FauxTurnStep,
  ModelReasoningCapabilities,
  ThinkingSelection
} from '@mico/ai-providers'
import type { ContextMeasurement, PermissionMode } from '../contracts'
import type { Extension, ExtensionErrorEvent } from '../extensions/types'
import type { PromptPreset } from '../prompt/system-prompt'
import type { JsonlSessionStore } from '../session/jsonl-session-store'
import type { SessionTree } from '../session/session-tree'
import type { RegisteredAgentTool } from '../tools/contract'
import type { WorkspaceOperations } from '../tools/operations'
import type { ToolApprovalRequest } from '../tools/permissions'
import type { ToolProfile } from '../tools/workspace-tools'

type HarnessApprovalPolicy =
  | 'auto-approve'
  | 'deny-all'
  | ((request: ToolApprovalRequest, signal: AbortSignal) => Promise<boolean>)

interface HarnessPromptOptions {
  signal?: AbortSignal
}

interface HarnessTurnResult {
  text: string
  steps: AgentStep[]
  toolTraces: ToolExecutionTrace[]
  messages: ChatProviderMessage[]
  usage: AggregatedUsage
  events: AgentEvent[]
  aborted: boolean
}

interface HarnessCompactionResult {
  compacted: boolean
  summary?: string
  tokensBefore: number
  readFiles: string[]
  modifiedFiles: string[]
  pinnedConstraints?: string[]
}

interface HarnessCompactOptions {
  customInstructions?: string
  keepRecentTokens?: number
  signal?: AbortSignal
}

interface HarnessAutoCompactionOptions {
  enabled: boolean
  budgetTokens?: number
  contextWindow?: number
  reserveTokens?: number
  keepRecentTokens?: number
  midTurn?: boolean
  maxSummaryChars?: number
}

interface MinimalHarnessOptions {
  provider: ChatProvider
  /** Trusted host format check for terminal text. Allows at most one tool-free repair within the step budget. */
  validateResponse?: (text: string) => boolean
  cwd: string | null
  toolProfile?: ToolProfile
  promptPreset?: PromptPreset
  projectGuidance?: string
  appendSystemPrompt?: string
  systemPrompt?: string
  approval?: HarnessApprovalPolicy
  permissionMode?: PermissionMode
  extensions?: readonly Extension[]
  onExtensionError?: (event: ExtensionErrorEvent) => void
  extensionHookTimeoutMs?: number
  customTools?: readonly RegisteredAgentTool[]
  includeTools?: readonly string[]
  excludeTools?: readonly string[]
  operations?: WorkspaceOperations
  maxSteps?: number
  thinkingEffort?: ThinkingSelection
  cacheRetention?: CacheRetention
  sessionId?: string
  steeringMode?: QueueMode
  followUpMode?: QueueMode
  maxAttempts?: number
  retryDelayMs?: number
  /** Optional per-attempt idle/stall watchdog in ms forwarded to `AgentController`. */
  stepStallTimeoutMs?: number
  /** Inject a transient tail runtime meter when step usage >= 60% or budget >= 70% (default true). */
  runtimeMeter?: boolean
  telemetry?: TelemetryContext
  /** Optional per-step context waterfall telemetry callback (content-free token breakdown). */
  onStepContextMeasurement?: (measurement: ContextMeasurement, stepIndex: number) => void
}

interface SetActiveToolsOptions {
  /** Force rebuilding the Token-0 `tools` and `systemPrompt` prefix even mid-session. */
  rebuildPrefix?: boolean
}

interface HarnessBranchOptions {
  /** Explicit dead-end lesson injected into the target branch via `appendBranchSummary`. */
  lesson?: string
  /** Deterministically collect abandoned actions, tool failures, and file ops from the LCA. */
  summarizeAbandonedBranch?: boolean
}

type HarnessRewindOptions = HarnessBranchOptions

interface MinimalHarness {
  prompt(text: string, options?: HarnessPromptOptions): Promise<HarnessTurnResult>
  steer(text: string): void
  followUp(text: string): void
  abort(): void
  waitForIdle(): Promise<void>
  reset(): void
  subscribe(listener: (event: AgentEvent) => void): () => void
  setActiveTools(names: readonly string[], options?: SetActiveToolsOptions): void
  getActiveTools(): readonly string[]
  getMessages(): readonly ChatProviderMessage[]
  getTree(): SessionTree
  getTotalUsage(): AggregatedUsage
}

interface WorkspaceHarnessOptions extends MinimalHarnessOptions {
  sessionFile?: string
  tree?: SessionTree
  jsonlStore?: JsonlSessionStore
  discoverGuidance?: boolean
  discoverSkills?: boolean
  userHome?: string
  enableObservations?: boolean
  applicationInputBudgetTokens?: number | false
  autoCompaction?: HarnessAutoCompactionOptions
  maxSummaryChars?: number
}

interface WorkspaceCheckpoint {
  readonly id: string
  readonly label?: string
  readonly leafId: string | null
  readonly createdAt: number
  readonly fileCount: number
  readonly backend?: 'shadow-git' | 'memory'
}

interface WorkspaceHarness extends MinimalHarness {
  compact(options?: HarnessCompactOptions): Promise<HarnessCompactionResult>
  branch(entryId: string | null, options?: HarnessBranchOptions): void
  label(entryId: string, label: string): Promise<void>
  checkpointWorkspace(label?: string): Promise<WorkspaceCheckpoint>
  rewindWorkspace(checkpointId: string, options?: HarnessRewindOptions): Promise<void>
  dispose(): Promise<void>
}

interface TestHarnessOptions
  extends Omit<WorkspaceHarnessOptions, 'provider' | 'cwd' | 'tree' | 'jsonlStore'> {
  files?: Record<string, string>
  responses?: readonly FauxTurnStep[]
  capabilities?: ModelReasoningCapabilities | null
  defaultChunkSize?: number
  simulatePromptCache?: boolean
}

interface TestHarness {
  readonly cwd: string
  readonly provider: FauxChatProvider
  readonly harness: WorkspaceHarness
  readonly events: readonly AgentEvent[]
  eventsOfType<T extends AgentEvent['type']>(type: T): readonly Extract<AgentEvent, { type: T }>[]
  setResponses(steps: readonly FauxTurnStep[]): void
  appendResponses(steps: readonly FauxTurnStep[]): void
  prompt(text: string, options?: HarnessPromptOptions): Promise<HarnessTurnResult>
  readFile(relPath: string): Promise<string>
  writeFile(relPath: string, content: string): Promise<void>
  getAssistantTexts(): string[]
  getToolTraces(): readonly ToolExecutionTrace[]
  getTotalUsage(): AggregatedUsage
  cleanup(): Promise<void>
}

export type {
  HarnessApprovalPolicy,
  HarnessAutoCompactionOptions,
  HarnessBranchOptions,
  HarnessCompactOptions,
  HarnessCompactionResult,
  HarnessPromptOptions,
  HarnessRewindOptions,
  HarnessTurnResult,
  MinimalHarness,
  MinimalHarnessOptions,
  SetActiveToolsOptions,
  TestHarness,
  TestHarnessOptions,
  WorkspaceCheckpoint,
  WorkspaceHarness,
  WorkspaceHarnessOptions
}
