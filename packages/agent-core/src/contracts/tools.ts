import type { ChatProviderToolResultPart, JsonObject, JsonValue } from '@mico/ai-providers'
import type { ToolErrorKind, ToolOutputDeltaData as ToolOutputDelta } from '@mico/protocol'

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

/** Execution only needs dispatch; tool registration and request budgets belong to callers. */
interface ToolExecutionPort {
  executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]>
}

export type {
  ToolBatchRequest,
  ToolCall,
  ToolErrorKind,
  ToolExecution,
  ToolExecutionCallbacks,
  ToolExecutionPort,
  ToolExecutionTrace,
  ToolOutputDelta
}
