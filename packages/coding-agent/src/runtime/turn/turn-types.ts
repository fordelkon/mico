import type { ModelLoopPrepareStepContext } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProviderMessage,
  JsonValue,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import type { CodeModeExecutionEvent, ContextProjectionCompactionDecision } from '@mico/protocol'
import type { SessionTurnState } from '../session-runtime'
import type { ObservationBackingStore } from '../../context/observations'
import type { PreparedProviderInput } from '../../context/provider-input'
import type { ExtensionRunner } from '../../extensions/runner'
import type { TurnMemory } from '../../memory/reference'
import type {
  CodeModeReplayStorePort,
  CodeModeStorePort,
  DeclassifySessionTaintPortOptions,
  StoredContextFold,
  StoredSessionConstraint,
  StoredSessionTaint,
  StoredSessionTaintUpdate,
  SubagentEventSink,
  SubagentRunStorePort,
  TurnRunHandle
} from '../../ports'
import type { PromptPreset } from '../../prompt/system-prompt'
import type { SkillPreferences } from '../../skills/snapshot'
import type { RegisteredAgentTool } from '../../tools/contract'
import type { McpToolSource } from '../../tools/mcp-tools'
import type { WorkspaceOperations } from '../../tools/operations'
import type { ToolRegistry } from '../../tools/registry'
import type { ToolProfile, WorkspaceToolOptions } from '../workspace-tools'

type TurnContextOptions = Omit<
  WorkspaceToolOptions,
  | 'skills'
  | 'authorizedSkillIds'
  | 'memory'
  | 'mcpTools'
  | 'observations'
  | 'getForkContext'
  | 'getResearchForkContext'
  | 'includeTools'
> & {
  /** Restrict this turn to listed built-ins. Custom tools cannot override them. */
  onlyBuiltInTools?: readonly string[]
  /** Filter built-in tools before merging custom/extension tools without disabling extensions. */
  includeTools?: readonly string[]
  mcp?: McpToolSource
  memories?: TurnMemory
  applicationInputBudgetTokens?: number | false
  discoverGuidance?: boolean
  discoverSkills?: boolean
  projectGuidance?: string
  userHome?: string
  enableObservations?: boolean
  getProjectReferences?: (projectId: string) => string | undefined
  skillPreferences?: () => SkillPreferences
  /** Inject a transient tail runtime meter when step usage >= 60% or budget >= 70% (default true). */
  runtimeMeter?: boolean
  /** Optional turn duration deadline in ms for remaining-time meter urgency cues. */
  maxDurationMs?: number
  extensions?: ExtensionRunner
  customTools?: readonly RegisteredAgentTool[]
  toolProfile?: ToolProfile
  excludeTools?: readonly string[]
  operations?: WorkspaceOperations
  promptPreset?: PromptPreset
  appendSystemPrompt?: string
  overrideSystemPrompt?: string
  cacheRetention?: CacheRetention
  /** Provider wire protocol (e.g., `anthropic-compatible`, `openai-responses`) for projection framing previews. */
  wireProtocol?: string
  /** Optional getter for the pre-turn automatic compaction ROI decision. */
  getCompactionDecision?: () => ContextProjectionCompactionDecision | undefined
  sessionId?: string
  turnId?: string
  sessionState?: SessionTurnState
  subagentRunStore?: SubagentRunStorePort
  subagentEventSink?: SubagentEventSink
  codeModeStore?: CodeModeStorePort
  codeModeReplay?: CodeModeReplayStorePort
  onCodeModeEvent?: (event: CodeModeExecutionEvent) => void
  observationBackingStore?: ObservationBackingStore
  readSessionTaint?: () => StoredSessionTaint | null
  recordSessionTaint?: (update: StoredSessionTaintUpdate) => void
  declassifySessionTaint?: (options?: DeclassifySessionTaintPortOptions) => void
  listConstraints?: () => readonly StoredSessionConstraint[]
  listContextFolds?: () => readonly StoredContextFold[]
  recordContextFold?: (fold: {
    spanKey: string
    gist: string
    coveredToolCallIds?: readonly string[]
    estimatedTokensSaved?: number
  }) => void
}

interface StepPrepareDiagnostics {
  readonly thinkingEffortOriginal?: ThinkingSelection
  readonly thinkingEffortOverrideReason?: string
  readonly activeExtensions?: readonly string[]
  readonly extensionInjectedMessages?: ReadonlySet<ChatProviderMessage>
  readonly extensionPrefixMessages?: readonly ChatProviderMessage[]
  readonly continuationPromptTexts?: ReadonlySet<string>
  readonly suppressRuntimeMeter?: boolean
}

interface MidTurnBudgetEstimate {
  readonly estimatedInputTokens: number
  readonly applicationInputBudgetTokens?: number
}

type PreparedTurnContext = {
  registry: ToolRegistry | undefined
  history: ChatProviderMessage[]
  boundary: number
  prepareStep: (
    history: readonly ChatProviderMessage[],
    thinkingEffort: ThinkingSelection,
    toolsAllowed: boolean,
    stepBoundary?: number,
    stepContext?: ModelLoopPrepareStepContext,
    diagnostics?: StepPrepareDiagnostics
  ) => PreparedProviderInput
  estimateMidTurnBudget: (
    history: readonly ChatProviderMessage[],
    thinkingEffort: ThinkingSelection,
    toolsAllowed: boolean,
    stepBoundary?: number
  ) => MidTurnBudgetEstimate
  applyMidTurnCompaction: (
    retainedHandles?: readonly string[],
    compactionDecision?: ContextProjectionCompactionDecision
  ) => void
  recordStepUsage: (usage: ProviderUsage | undefined) => void
  enableMidTurnSnip: () => void
  awaitBackgroundNotices: (remainingMs?: number) => Promise<boolean>
  closeParentTurn?: () => void
  acknowledgeBackgroundNotices: () => void
  acknowledgeWaitedSubagents: (details: JsonValue | undefined) => void
}

interface CapturedTurnContext {
  estimate: (replay: ChatProviderMessage[], thinkingEffort: ThinkingSelection) => number
  accept: (handle: TurnRunHandle) => PreparedTurnContext
}

type TurnContextSource = Pick<TurnRunHandle, 'cwd' | 'projectId' | 'contextMessages'>

export type {
  CapturedTurnContext,
  MidTurnBudgetEstimate,
  PreparedTurnContext,
  StepPrepareDiagnostics,
  TurnContextOptions,
  TurnContextSource
}
