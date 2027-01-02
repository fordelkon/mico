import type {
  ChatProvider,
  ChatProviderAssistantMessage,
  ChatProviderMessage,
  ChatProviderStreamInput,
  ChatProviderToolResultPart,
  JsonObject,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import type { AgentEvent, AgentStep, Continuation, ExecutionJournal } from '../contracts/events'
import type { ToolCall, ToolErrorKind, ToolExecutionPort } from '../contracts/tools'
import type { FailureGuardOptions } from '../guards/repeated-tool-failures'
import type { TelemetryContext, TelemetryFinishReason } from '../telemetry/types'
import type { AggregatedUsage } from '../usage/provider-usage'

type PreparedStepInput = Pick<
  ChatProviderStreamInput,
  | 'messages'
  | 'tools'
  | 'toolChoice'
  | 'cacheRetention'
  | 'sessionId'
  | 'maxTokens'
  | 'temperature'
  | 'collectPerformanceMetrics'
> & {
  thinkingEffort?: ThinkingSelection
  readonly replaceHistory?: readonly ChatProviderMessage[]
}

interface LoopProgress {
  readonly elapsedMs: number
  readonly pausedMs: number
  readonly totalUsage: AggregatedUsage
  readonly toolCallsCount: number
  readonly maxSteps?: number
  readonly remainingSteps?: number
}

interface ModelLoopPrepareStepContext extends LoopProgress {
  readonly history: readonly ChatProviderMessage[]
  readonly step: number
  readonly toolsAllowed: boolean
  readonly lastStep?: AgentStep
}

interface AfterStepContext extends LoopProgress {
  readonly history: readonly ChatProviderMessage[]
  readonly usage?: ProviderUsage
  readonly pendingContinuations: readonly Continuation[]
}

type AfterStepDecision =
  | { readonly action: 'stop' }
  | {
      readonly action: 'continue'
      /** Optional user-role guidance appended to history. */
      readonly continuationPrompt?: string
    }
  | {
      /** Withdraw tools and run one final synthesis step before closing with `wrapped_up`. */
      readonly action: 'wrap_up'
      /** Non-blank user-role wrap-up guidance appended to history. */
      readonly continuationPrompt: string
      /** Opt into one grace step beyond `maxSteps` for this final synthesis step (default `false`). Does not exempt `maxDurationMs`. */
      readonly allowStepOverrun?: boolean
    }

interface SteeringSnapshot {
  texts: readonly string[]
  apply(): void
}

interface ModelLoopInput {
  provider: ChatProvider
  messages: readonly ChatProviderMessage[]
  /** Optional batch executor port for tool dispatch. */
  registry?: ToolExecutionPort
  thinkingEffort?: ThinkingSelection
  signal?: AbortSignal
  onEvent?: (event: AgentEvent) => void
  journal?: ExecutionJournal
  /** Snapshot updates after the preceding step settles. Commit after request admission, once per logical step. */
  getSteering?: () => SteeringSnapshot | undefined
  /** Prepare the model request for each logical step (Step 1..N). May be synchronous or asynchronous. */
  prepareStep?: (
    context: ModelLoopPrepareStepContext
  ) => Promise<PreparedStepInput> | PreparedStepInput
  /**
   * Post-step hook invoked after each step settles. On a wrap-up step, it still runs as an
   * observer (throws and aborts propagate), while its return value is ignored and the loop
   * finishes with `stopReason: 'wrapped_up'`.
   */
  onAfterStep?: (
    step: AgentStep,
    context: AfterStepContext,
    pauseTimer: (reason: string) => () => void
  ) => Promise<AfterStepDecision | void> | AfterStepDecision | void
  /** Configure or disable the repeated-tool-failure loop breaker. */
  failureGuard?: false | FailureGuardOptions
  maxSteps?: number
  maxDurationMs?: number
  maxAttempts?: number
  retryDelayMs?: number
  maxRetryAfterMs?: number
  /** Optional per-attempt idle/stall watchdog in ms; resets on every received chunk. */
  stepStallTimeoutMs?: number
  telemetry?: TelemetryContext
}

interface InvalidToolEntry {
  result: ChatProviderToolResultPart
  input: JsonObject
  errorKind: ToolErrorKind
}

type StepToolEntry = ToolCall | InvalidToolEntry

interface AssistantResponse {
  assistant: ChatProviderAssistantMessage
  toolEntries: StepToolEntry[]
  finishReason?: TelemetryFinishReason
  usage?: ProviderUsage
  toolTelemetry?: TelemetryContext
}

export type {
  AfterStepContext,
  AfterStepDecision,
  AssistantResponse,
  InvalidToolEntry,
  LoopProgress,
  ModelLoopInput,
  ModelLoopPrepareStepContext,
  PreparedStepInput,
  SteeringSnapshot,
  StepToolEntry
}
