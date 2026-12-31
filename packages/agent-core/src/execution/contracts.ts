import type {
  ChatProviderAssistantMessage,
  ChatProviderMessage,
  ChatProviderToolResultPart,
  JsonObject,
  JsonValue,
  ProviderMetadata,
  ProviderUsage
} from '@mico/ai-providers'
import type {
  ToolErrorKind,
  ToolOutputDeltaData as ToolOutputDelta,
  ToolOutputNestedCall
} from '@mico/protocol'

interface ToolCall {
  toolCallId: string
  toolName: string
  input: JsonObject
}

interface ToolExecutionTrace extends ToolCall {
  output: string
  isError: boolean
  startedAt: number
  finishedAt: number
  details?: JsonValue
  errorKind?: ToolErrorKind
  durationMs?: number
}

interface ToolExecution {
  result: ChatProviderToolResultPart
  trace: ToolExecutionTrace
  readonly structuredContent?: JsonValue
}

interface ToolExecutionCallbacks {
  onExecutionStarted?: (call: ToolCall, startedAt: number) => void
  onExecutionSettled?: (execution: ToolExecution) => void
}

interface ToolBatchRequest {
  calls: readonly ToolCall[]
  signal: AbortSignal
  onOutputDelta?: (delta: ToolOutputDelta) => void
  callbacks?: ToolExecutionCallbacks
  readonly pauseTimer?: (reason: string) => () => void
}

interface FailureGuardOptions {
  readonly warnAfter?: number
  readonly disableAfter?: number
  readonly windowSize?: number
  /** Extracts a logical resource target key to clear prior failures on success. */
  readonly targetKey?: (toolName: string, input: JsonObject) => string | null
}

type AgentStopReason = 'completed' | 'stopped_by_hook' | 'wrapped_up'

type ContinuationSource = 'output_recovery' | 'failure_guard' | 'hook' | 'wrap_up'

interface Continuation {
  readonly source: ContinuationSource
  readonly text: string
}

interface AgentRunResult {
  readonly text: string
  readonly messages: readonly ChatProviderMessage[]
  readonly steps: readonly AgentStep[]
  readonly toolTraces: readonly ToolExecutionTrace[]
  readonly usage: AggregatedUsage
  readonly stopReason: AgentStopReason
}

/** Execution only needs dispatch; tool registration and request budgets belong to callers. */
interface ToolExecutionPort {
  executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]>
}

interface AgentStep {
  index: number
  assistant: ChatProviderAssistantMessage
  toolResults: ChatProviderToolResultPart[]
}

interface ModelStepAccepted {
  index: number
  assistant: ChatProviderAssistantMessage
  usage?: ProviderUsage
}

interface ToolExecutionStarted {
  index: number
  toolCallId: string
  startedAt: number
}

interface ToolExecutionSettled extends ToolExecution {
  index: number
}

/** Synchronous acknowledgements may reject execution before a side effect begins. */
interface ExecutionJournal {
  recordModelStep: (step: ModelStepAccepted) => void
  recordToolExecutionStarted: (execution: ToolExecutionStarted) => void
  recordToolExecutionSettled: (execution: ToolExecutionSettled) => void
  recordContinuationPrompt?: (step: {
    index: number
    text: string
    source?: ContinuationSource
  }) => void
}

interface AggregatedUsage {
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  stepsWithUsage: number
}

interface RetryEvent {
  attempt: number
  maxAttempts: number
  retryDelayMs: number
}

type AgentEvent =
  | { type: 'agent_start' }
  | { type: 'step_start'; step: number }
  | { type: 'text_start'; step: number; id: string; providerMetadata?: ProviderMetadata }
  | {
      type: 'text_delta'
      step: number
      id: string
      delta: string
      providerMetadata?: ProviderMetadata
    }
  | { type: 'text_end'; step: number; id: string; providerMetadata?: ProviderMetadata }
  | { type: 'thinking_start'; step: number; id: string; providerMetadata?: ProviderMetadata }
  | {
      type: 'thinking_delta'
      step: number
      id: string
      delta: string
      providerMetadata?: ProviderMetadata
    }
  | { type: 'thinking_end'; step: number; id: string; providerMetadata?: ProviderMetadata }
  | { type: 'tool_input_start'; step: number; toolCallId: string; toolName: string }
  | { type: 'tool_input_delta'; step: number; toolCallId: string; delta: string }
  | { type: 'tool_call'; step: number; call: ToolCall }
  | {
      type: 'tool_call_error'
      step: number
      toolCallId: string
      toolName: string
      input: JsonValue
      errorText: string
    }
  | { type: 'tool_execution_start'; step: number; call: ToolCall; startedAt: number }
  | { type: 'tool_execution_update'; step: number; delta: ToolOutputDelta }
  | { type: 'tool_execution_end'; step: number; execution: ToolExecution }
  | { type: 'loop_paused'; step: number; reason: string }
  | { type: 'loop_resumed'; step: number; reason: string; pausedMs: number }
  | { type: 'steering_applied'; step: number; texts: readonly string[] }
  | { type: 'continuation_injected'; step: number; text: string; source?: ContinuationSource }
  | ({ type: 'retry' } & RetryEvent)
  | { type: 'step_end'; step: AgentStep; usage?: ProviderUsage }
  | {
      type: 'agent_end'
      steps: number
      messages: readonly ChatProviderMessage[]
      usage: AggregatedUsage
    }

interface NormalizedProviderUsage {
  readonly inputTokens?: number
  readonly cachedInputTokens?: number
  readonly cacheWriteTokens?: number
  readonly outputTokens?: number
  readonly reasoningTokens?: number
  readonly totalTokens?: number
}

function validTokenCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
}

function normalizeProviderUsage(
  usage: ProviderUsage | undefined
): NormalizedProviderUsage | undefined {
  if (!usage) return undefined
  const inputTokens = validTokenCount(usage.inputTokens)
  const cachedInputTokens = validTokenCount(usage.cachedInputTokens)
  const cacheWriteTokens = validTokenCount(usage.cacheWriteTokens)
  const outputTokens = validTokenCount(usage.outputTokens)
  const reasoningTokens = validTokenCount(usage.reasoningTokens)
  const totalTokens = validTokenCount(usage.totalTokens)
  if (
    inputTokens === undefined &&
    cachedInputTokens === undefined &&
    cacheWriteTokens === undefined &&
    outputTokens === undefined &&
    reasoningTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined
  }
  const normalized: {
    -readonly [K in keyof NormalizedProviderUsage]: NormalizedProviderUsage[K]
  } = {}
  if (inputTokens !== undefined) normalized.inputTokens = inputTokens
  if (cachedInputTokens !== undefined) normalized.cachedInputTokens = cachedInputTokens
  if (cacheWriteTokens !== undefined) normalized.cacheWriteTokens = cacheWriteTokens
  if (outputTokens !== undefined) normalized.outputTokens = outputTokens
  if (reasoningTokens !== undefined) normalized.reasoningTokens = reasoningTokens
  if (totalTokens !== undefined) normalized.totalTokens = totalTokens
  return normalized
}

function emptyAggregatedUsage(): AggregatedUsage {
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

function addProviderUsage(acc: AggregatedUsage, usage: ProviderUsage | undefined): AggregatedUsage {
  const normalized = normalizeProviderUsage(usage)
  if (!normalized) return { ...acc }
  return {
    inputTokens: acc.inputTokens + (normalized.inputTokens ?? 0),
    cachedInputTokens: acc.cachedInputTokens + (normalized.cachedInputTokens ?? 0),
    cacheWriteTokens: acc.cacheWriteTokens + (normalized.cacheWriteTokens ?? 0),
    outputTokens: acc.outputTokens + (normalized.outputTokens ?? 0),
    reasoningTokens: acc.reasoningTokens + (normalized.reasoningTokens ?? 0),
    totalTokens: acc.totalTokens + (normalized.totalTokens ?? 0),
    stepsWithUsage: acc.stepsWithUsage + 1
  }
}

export { addProviderUsage, emptyAggregatedUsage, normalizeProviderUsage }
export type {
  AgentEvent,
  AgentRunResult,
  AgentStep,
  AgentStopReason,
  AggregatedUsage,
  Continuation,
  ContinuationSource,
  ExecutionJournal,
  FailureGuardOptions,
  ModelStepAccepted,
  NormalizedProviderUsage,
  RetryEvent,
  ToolCall,
  ToolErrorKind,
  ToolExecution,
  ToolBatchRequest,
  ToolExecutionCallbacks,
  ToolExecutionPort,
  ToolExecutionSettled,
  ToolExecutionStarted,
  ToolExecutionTrace,
  ToolOutputDelta,
  ToolOutputNestedCall
}
