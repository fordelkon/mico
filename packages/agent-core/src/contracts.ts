import type {
  ChatProviderAssistantMessage,
  ChatProviderMessage,
  ChatProviderToolResultPart,
  JsonObject,
  JsonValue,
  ProviderUsage
} from '@mico/ai-providers'

type ToolErrorKind = 'validation' | 'denied' | 'blocked' | 'aborted' | 'not_found' | 'execution'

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

interface ToolOutputNestedCall {
  toolCallId: string
  toolName: string
  phase: 'start' | 'delta' | 'end' | 'paused_approval'
  isError?: boolean
  durationMs?: number
  summary?: string
}

interface ToolOutputDelta {
  toolCallId: string
  toolName: string
  stream: 'preview' | 'stderr' | 'stdout'
  delta: string
  parentToolCallId?: string
  nestedCall?: ToolOutputNestedCall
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

/** Execution only needs dispatch; tool registration and request budgets belong to callers. */
interface ToolExecutionPort {
  executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]>
}

interface AgentStep {
  index: number
  assistant: ChatProviderAssistantMessage
  toolResults: ChatProviderToolResultPart[]
  continuationPrompt?: string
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
  recordContinuationPrompt?: (step: { index: number; text: string }) => void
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
  | { type: 'text_delta'; step: number; delta: string }
  | { type: 'thinking_delta'; step: number; delta: string }
  | { type: 'tool_call'; step: number; call: ToolCall }
  | { type: 'tool_execution_start'; step: number; call: ToolCall; startedAt: number }
  | { type: 'tool_execution_update'; step: number; delta: ToolOutputDelta }
  | { type: 'tool_execution_end'; step: number; execution: ToolExecution }
  | { type: 'loop_paused'; step: number; reason: string }
  | { type: 'loop_resumed'; step: number; reason: string; pausedMs: number }
  | { type: 'steering_applied'; step: number; texts: readonly string[] }
  | { type: 'continuation_injected'; step: number; text: string }
  | ({ type: 'retry' } & RetryEvent)
  | { type: 'step_end'; step: AgentStep; usage?: ProviderUsage }
  | {
      type: 'agent_end'
      steps: number
      messages: readonly ChatProviderMessage[]
      usage: AggregatedUsage
    }

function validTokenCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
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
  if (!usage) return { ...acc }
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
    return { ...acc }
  }
  return {
    inputTokens: acc.inputTokens + (inputTokens ?? 0),
    cachedInputTokens: acc.cachedInputTokens + (cachedInputTokens ?? 0),
    cacheWriteTokens: acc.cacheWriteTokens + (cacheWriteTokens ?? 0),
    outputTokens: acc.outputTokens + (outputTokens ?? 0),
    reasoningTokens: acc.reasoningTokens + (reasoningTokens ?? 0),
    totalTokens: acc.totalTokens + (totalTokens ?? 0),
    stepsWithUsage: acc.stepsWithUsage + 1
  }
}

export { addProviderUsage, emptyAggregatedUsage }
export type {
  AgentEvent,
  AgentStep,
  AggregatedUsage,
  ExecutionJournal,
  ModelStepAccepted,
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
