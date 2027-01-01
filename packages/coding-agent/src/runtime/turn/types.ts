import type {
  ChatProviderMessage,
  JsonValue,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import type { CodeModeExecutionEvent, ContextProjectionCompactionDecision } from '@mico/protocol'
import type { ExtensionRunner } from '../../extensions/runner'
import type { ObservationBackingStore } from '../../ports/observation-store'
import type { PromptPreset } from '../../context/prompt/system-prompt'
import type { TurnMemory } from '../../knowledge/memory/reference'
import type { McpToolSource } from '../../ports/mcp'
import type { SkillPreferences } from '../../knowledge/skills/snapshot'
import type { SessionRuntimeState } from '../session/runtime'
import type { PreparedProviderInput } from '../../context/pipeline/prepare-turn-input'
import type { CodeModeReplayStorePort, CodeModeStorePort } from '@mico/code-mode'
import type {
  StoredSessionTaint,
  StoredSessionTaintUpdate
} from '../../governance/ports/session-taint'
import type { StoredContextFold, StoredSessionConstraint } from '../../ports/session-store'
import type { TurnRunHandle } from '../../ports/thread-store'
import type { ToolRegistry } from '../../tools/core/registry'
import type { WorkspaceToolOptions } from '../tools/workspace-tools'

type TurnContextOptions = Omit<
  WorkspaceToolOptions,
  'skills' | 'authorizedSkillIds' | 'memory' | 'mcpTools' | 'observations'
> & {
  /** Restrict this turn to listed built-ins. Custom tools cannot override them. */
  onlyBuiltInTools?: readonly string[]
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
  promptPreset?: PromptPreset
  appendSystemPrompt?: string
  overrideSystemPrompt?: string
  /** Provider wire protocol (e.g., `anthropic-compatible`, `openai-responses`) for projection framing previews. */
  wireProtocol?: string
  /** Optional getter for the pre-turn automatic compaction ROI decision. */
  getCompactionDecision?: () => ContextProjectionCompactionDecision | undefined
  sessionState: SessionRuntimeState
  codeModeStore?: CodeModeStorePort
  codeModeReplay?: CodeModeReplayStorePort
  onCodeModeEvent?: (event: CodeModeExecutionEvent) => void
  observationBackingStore?: ObservationBackingStore
  readSessionTaint?: () => StoredSessionTaint | null
  recordSessionTaint?: (update: StoredSessionTaintUpdate) => void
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

interface TurnStepContext {
  readonly step: number
  readonly maxSteps?: number
  readonly elapsedMs?: number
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
    stepContext?: TurnStepContext,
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

type TurnCaptureSource = Pick<TurnRunHandle, 'cwd' | 'projectId' | 'contextMessages'>

export type {
  CapturedTurnContext,
  MidTurnBudgetEstimate,
  PreparedTurnContext,
  StepPrepareDiagnostics,
  TurnContextOptions,
  TurnCaptureSource,
  TurnStepContext
}
