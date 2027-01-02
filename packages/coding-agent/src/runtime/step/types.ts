import type {
  CacheRetention,
  ChatProviderMessage,
  JsonValue,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import type { CodeModeReplayStorePort, CodeModeStorePort } from '@mico/code-mode'
import type { ContextProjectionCompactionDecision } from '@mico/protocol'
import type { PreparedProviderInput } from '../../context/pipeline/prepare-turn-input'
import type { PromptPreset } from '../../context/prompt/system-prompt'
import type { ExtensionRunner } from '../../extensions/runner'
import type {
  ObservationBackingStore,
  StoredContextFold,
  StoredSessionConstraint,
  StoredSessionTaint,
  StoredSessionTaintUpdate,
  TurnRunHandle
} from '../../ports/session-store'
import type { TurnMemory } from './memory-reference'
import type { SkillPreferences } from '../../knowledge/skills/snapshot'
import type { McpToolSource } from '../../ports/mcp'
import type { ToolRegistry } from '../../tools/registry/registry'
import type { SessionRuntimeState } from '../session/runtime'
import type { WorkspaceToolOptions } from '../tools/workspace-tools'

/** Prompt, workspace guidance, discovery, observation, and cache controls shared across admission, policy, and turn capture. */
type TurnPromptContextOptions = {
  promptPreset?: PromptPreset
  appendSystemPrompt?: string
  overrideSystemPrompt?: string
  projectGuidance?: string
  discoverGuidance?: boolean
  discoverSkills?: boolean
  userHome?: string
  enableObservations?: boolean
  /** Inject a transient tail runtime meter when step usage >= 60% or budget >= 70% (default true). */
  runtimeMeter?: boolean
  cacheRetention?: CacheRetention
}

/** Tool filtering and workspace capability wiring shared across admission, policy, and workspace tool construction. */
type TurnToolPolicyOptions = Pick<
  WorkspaceToolOptions,
  'includeTools' | 'excludeTools' | 'codeMode' | 'subagents' | 'operations'
>

/** Authorization, sandbox, interceptor, and shell timeout controls shared between workspace tools and per-turn policy. */
type TurnGovernancePolicyOptions = Pick<
  WorkspaceToolOptions,
  | 'interceptors'
  | 'autoAllowSafeCommands'
  | 'protectSensitiveReads'
  | 'blockDangerousCommands'
  | 'classifyPermission'
  | 'classifyPermissionTimeoutMs'
  | 'deniedReadPaths'
  | 'activeSandbox'
  | 'approvalMode'
  | 'sandboxPosture'
  | 'sandboxMode'
  | 'approvalGrants'
  | 'grantContext'
  | 'onHumanApprovalConfirmed'
  | 'onApprovalWaitChange'
  | 'bashDefaultTimeoutMs'
>

type TurnContextOptions = Omit<
  WorkspaceToolOptions,
  'skills' | 'authorizedSkillIds' | 'memory' | 'mcpTools' | 'observations' | 'cacheRetention'
> &
  TurnPromptContextOptions &
  TurnToolPolicyOptions &
  TurnGovernancePolicyOptions & {
    /** Restrict this turn to listed built-ins. Custom tools cannot override them. */
    onlyBuiltInTools?: readonly string[]
    mcp?: McpToolSource
    memories?: TurnMemory
    applicationInputBudgetTokens?: number | false
    getProjectReferences?: (projectId: string) => string | undefined
    skillPreferences?: () => SkillPreferences
    /** Optional turn duration deadline in ms for remaining-time meter urgency cues. */
    maxDurationMs?: number
    extensions?: ExtensionRunner
    /** Provider wire protocol (e.g., `anthropic-compatible`, `openai-responses`) for projection framing previews. */
    wireProtocol?: string
    /** Optional getter for the pre-turn automatic compaction ROI decision. */
    getCompactionDecision?: () => ContextProjectionCompactionDecision | undefined
    sessionState: SessionRuntimeState
    codeModeStore?: CodeModeStorePort
    codeModeReplay?: CodeModeReplayStorePort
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
    compactionDecision?: ContextProjectionCompactionDecision,
    checkpointEventId?: string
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
  PreparedTurnContext,
  StepPrepareDiagnostics,
  TurnCaptureSource,
  TurnContextOptions,
  TurnGovernancePolicyOptions,
  TurnPromptContextOptions,
  TurnStepContext,
  TurnToolPolicyOptions
}
