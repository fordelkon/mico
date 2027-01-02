import type {
  ChatProviderAssistantMessage,
  ChatProviderMessage,
  ChatProviderToolResultPart,
  JsonValue,
  ProviderMetadata,
  ProviderUsage
} from '@mico/ai-providers'
import type { AggregatedUsage } from '../usage/provider-usage'
import type { ToolCall, ToolExecution, ToolExecutionTrace, ToolOutputDelta } from './tools'

interface RetryEvent {
  attempt: number
  maxAttempts: number
  retryDelayMs: number
}

type AgentStopReason = 'completed' | 'stopped_by_hook' | 'wrapped_up'

type ContinuationSource = 'output_recovery' | 'failure_guard' | 'hook' | 'wrap_up'

interface Continuation {
  readonly source: ContinuationSource
  readonly text: string
}

interface AgentStep {
  index: number
  assistant: ChatProviderAssistantMessage
  toolResults: ChatProviderToolResultPart[]
}

interface AgentRunResult {
  readonly text: string
  readonly messages: readonly ChatProviderMessage[]
  readonly steps: readonly AgentStep[]
  readonly toolTraces: readonly ToolExecutionTrace[]
  readonly usage: AggregatedUsage
  readonly stopReason: AgentStopReason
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

export type {
  AgentEvent,
  AgentRunResult,
  AgentStep,
  AgentStopReason,
  Continuation,
  ContinuationSource,
  ExecutionJournal,
  ModelStepAccepted,
  RetryEvent,
  ToolExecutionSettled,
  ToolExecutionStarted
}
