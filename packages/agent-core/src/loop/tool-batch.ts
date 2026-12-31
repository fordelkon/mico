import type { ChatProviderToolResultPart } from '@mico/ai-providers'
import { decodeToolOutputDeltaData } from '@mico/protocol'
import type {
  AgentEvent,
  AgentStreamChunk,
  ExecutionJournal,
  ToolBatchRequest,
  ToolCall,
  ToolExecution,
  ToolExecutionCallbacks,
  ToolExecutionPort,
  ToolExecutionTrace,
  ToolOutputDelta
} from '../execution/contracts'
import {
  createTelemetryId,
  emitSpanEnd,
  emitSpanStart,
  telemetryNowMs,
  type TelemetryContext,
  type TelemetrySpanEnd,
  type TelemetrySpanStart,
  type TelemetrySpanStatus
} from '../execution/telemetry'
import type { AssistantResponse, InvalidToolEntry } from './assistant-stream'

const TRUNCATED_TOOL_CALL_MESSAGE =
  'This tool call was truncated by the model output token limit and was not executed. Retry with concise arguments.'

interface BatchContext {
  step: number
  signal: AbortSignal
  journal?: ExecutionJournal
  onEvent?: (event: AgentEvent) => void
  emit: (chunk: AgentStreamChunk) => void
  pauseTimer?: (reason: string) => () => void
}

interface ToolBatchResult {
  results: ChatProviderToolResultPart[]
  traces: ToolExecutionTrace[]
}

interface ToolBatch {
  calls: (ToolCall | null)[]
  execute(context: BatchContext): Promise<ToolBatchResult>
}

/** Invalid, disabled and truncated calls settle without a start or a dispatch. */
function prepareToolBatch(
  response: AssistantResponse,
  toolsAllowed: boolean,
  registry: ToolExecutionPort | undefined
): ToolBatch | undefined {
  if (!response.toolEntries.length) return undefined
  const blocked = !toolsAllowed || response.finishReason === 'length'
  const entries = response.toolEntries.map((entry): ToolCall | InvalidToolEntry => {
    if ('result' in entry || !blocked) return entry
    return {
      result: {
        type: 'tool-result',
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        output: toolsAllowed
          ? TRUNCATED_TOOL_CALL_MESSAGE
          : 'This call did not run. Tools are disabled for this step.',
        isError: true
      },
      input: entry.input,
      errorKind: toolsAllowed ? 'execution' : 'blocked'
    }
  })
  const calls = entries.filter((entry): entry is ToolCall => !('result' in entry))
  if (!registry && calls.length) {
    throw new Error('The model requested a tool outside a project session.')
  }

  return {
    calls: entries.map((entry) => ('result' in entry ? null : entry)),
    execute: (context) =>
      executeToolBatch(context, response.toolTelemetry, calls, entries, registry)
  }
}

function invalidExecution(entry: InvalidToolEntry): ToolExecution {
  const now = Date.now()
  const { result } = entry
  return {
    result,
    trace: {
      toolCallId: result.toolCallId,
      toolName: result.toolName,
      input: entry.input,
      output: result.output,
      isError: true,
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      errorKind: entry.errorKind
    }
  }
}

function recordToolSpan(
  telemetry: TelemetryContext,
  step: number,
  trace: ToolExecutionTrace,
  started?: TelemetrySpanStart
): void {
  const spanId = started?.spanId ?? createTelemetryId('tool')
  const finishedAtMs = telemetryNowMs()
  const durationMs =
    trace.durationMs !== undefined
      ? Math.max(0, Math.round(trace.durationMs))
      : started !== undefined
        ? Math.max(0, Math.round(finishedAtMs - started.startedAtMs))
        : Math.max(0, trace.finishedAt - trace.startedAt)
  const status: TelemetrySpanStatus = trace.isError
    ? trace.errorKind === 'aborted'
      ? 'aborted'
      : 'error'
    : 'ok'
  const startedAtMs = started?.startedAtMs ?? Math.max(0, finishedAtMs - durationMs)
  const spanEnd: TelemetrySpanEnd = {
    traceId: telemetry.traceId,
    spanId,
    kind: 'tool_execution',
    name: `tool:${trace.toolName}`,
    startedAtMs,
    finishedAtMs,
    durationMs,
    status,
    step,
    toolName: trace.toolName
  }
  if (telemetry.parentSpanId !== undefined) spanEnd.parentSpanId = telemetry.parentSpanId
  if (trace.errorKind !== undefined) spanEnd.errorKind = trace.errorKind
  emitSpanEnd(telemetry, spanEnd)
}

/** Publish each fact as soon as known. Only replay waits for assistant submission order. */
async function executeToolBatch(
  { step, signal, journal, onEvent, emit, pauseTimer }: BatchContext,
  telemetry: TelemetryContext | undefined,
  calls: ToolCall[],
  entries: AssistantResponse['toolEntries'],
  registry: ToolExecutionPort | undefined
): Promise<ToolBatchResult> {
  const started = new Map<string, TelemetrySpanStart>()
  const published = new Set<string>()
  const traces: ToolExecutionTrace[] = []

  const start = (call: ToolCall, startedAt: number): void => {
    journal?.recordToolExecutionStarted({ index: step, toolCallId: call.toolCallId, startedAt })
    if (telemetry) {
      const span: TelemetrySpanStart = {
        traceId: telemetry.traceId,
        spanId: createTelemetryId('tool'),
        kind: 'tool_execution',
        name: `tool:${call.toolName}`,
        startedAtMs: telemetryNowMs(),
        step,
        toolName: call.toolName
      }
      if (telemetry.parentSpanId !== undefined) span.parentSpanId = telemetry.parentSpanId
      started.set(call.toolCallId, span)
      emitSpanStart(telemetry, { ...span })
    }
    onEvent?.({ type: 'tool_execution_start', step, call, startedAt })
  }

  const settle = (execution: ToolExecution): void => {
    const id = execution.result.toolCallId
    if (published.has(id)) return
    journal?.recordToolExecutionSettled({ index: step, ...execution })
    published.add(id)
    if (telemetry) {
      recordToolSpan(telemetry, step, execution.trace, started.get(id))
      started.delete(id)
    }
    traces.push(execution.trace)
    onEvent?.({ type: 'tool_execution_end', step, execution })
    emitToolResult(execution.result, emit)
  }

  for (const entry of entries) {
    if ('result' in entry) settle(invalidExecution(entry))
  }
  let executions: ToolExecution[] = []
  if (registry && calls.length) {
    try {
      const onOutputDelta = (delta: ToolOutputDelta): void => {
        const data = decodeToolOutputDeltaData(delta)
        if (!data) return
        emit({ type: 'data-tool-output-delta', data })
        onEvent?.({ type: 'tool_execution_update', step, delta: data })
      }
      const callbacks: ToolExecutionCallbacks = {
        onExecutionStarted: start,
        onExecutionSettled: settle
      }
      const batchRequest: ToolBatchRequest =
        pauseTimer !== undefined
          ? { calls, signal, onOutputDelta, callbacks, pauseTimer }
          : { calls, signal, onOutputDelta, callbacks }
      executions = await registry.executeBatch(batchRequest)
    } catch (error) {
      // Close outstanding spans without fabricating results for unknown outcomes.
      if (telemetry && started.size) {
        const finishedAtMs = telemetryNowMs()
        for (const span of started.values()) {
          emitSpanEnd(telemetry, {
            ...span,
            finishedAtMs,
            durationMs: Math.max(0, Math.round(finishedAtMs - span.startedAtMs)),
            status: signal.aborted ? 'aborted' : 'error',
            errorKind: signal.aborted ? 'aborted' : 'execution'
          })
        }
      }
      throw error
    }
  }

  // A port may omit some callbacks or return compacted results for replay.
  // Publish each settlement once, then pair the returned results by local ID.
  const replay = new Map<string, ChatProviderToolResultPart>()
  for (const execution of executions) {
    settle(execution)
    replay.set(execution.result.toolCallId, execution.result)
  }
  const results = entries.map((entry) => {
    if ('result' in entry) return entry.result
    const result = replay.get(entry.toolCallId)
    if (!result) throw new Error('A tool call did not return a result for replay.')
    return result
  })
  return { results, traces }
}

function emitToolResult(
  result: ChatProviderToolResultPart,
  emit: (chunk: AgentStreamChunk) => void
): void {
  if (result.isError) {
    emit({
      type: 'tool-output-error',
      toolCallId: result.toolCallId,
      errorText: result.output,
      dynamic: true
    })
    return
  }
  emit({
    type: 'tool-output-available',
    toolCallId: result.toolCallId,
    output: result.output,
    dynamic: true
  })
}

export { prepareToolBatch }
