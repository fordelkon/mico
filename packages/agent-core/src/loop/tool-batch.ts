import type { ChatProviderToolResultPart } from '@mico/ai-providers'
import type { UIMessageChunk } from 'ai'
import * as z from 'zod'
import type {
  AgentEvent,
  ExecutionJournal,
  ToolBatchRequest,
  ToolCall,
  ToolExecution,
  ToolExecutionCallbacks,
  ToolExecutionPort,
  ToolExecutionTrace,
  ToolOutputDelta
} from '../contracts'
import {
  createTelemetryId,
  emitSpanEnd,
  emitSpanStart,
  telemetryNowMs,
  type TelemetryContext,
  type TelemetrySpanEnd,
  type TelemetrySpanStart,
  type TelemetrySpanStatus
} from '../telemetry'
import type { AssistantResponse, InvalidToolEntry } from './assistant-stream'
import { stableStringify } from './repeated-tool-failures'

const TRUNCATED_TOOL_CALL_MESSAGE =
  'This tool call was truncated by the model output token limit and was not executed. Retry with concise arguments.'

const NestedToolCallSchema = z.object({
  toolCallId: z.string().trim().min(1).max(200),
  toolName: z.string().trim().min(1).max(100),
  phase: z.enum(['start', 'delta', 'end', 'paused_approval']),
  isError: z.boolean().optional(),
  durationMs: z.number().finite().nonnegative().optional(),
  summary: z
    .string()
    .max(4 * 1024)
    .optional()
})

const ToolOutputDeltaSchema = z
  .object({
    toolCallId: z.string().trim().min(1).max(200),
    toolName: z.string().trim().min(1).max(100),
    stream: z.enum(['preview', 'stderr', 'stdout']),
    delta: z.string().max(64 * 1024),
    parentToolCallId: z.string().trim().min(1).max(200).optional(),
    nestedCall: NestedToolCallSchema.optional()
  })
  .refine((value) => value.delta.length > 0 || value.nestedCall !== undefined, {
    message: 'Tool output delta must be non-empty unless nestedCall is provided.'
  })

interface BatchContext {
  step: number
  signal: AbortSignal
  journal?: ExecutionJournal
  onToolResult?: (trace: ToolExecutionTrace) => void
  onEvent?: (event: AgentEvent) => void
  emit: (chunk: UIMessageChunk) => void
  pauseTimer?: (reason: string) => () => void
}

interface ToolBatch {
  calls: (ToolCall | null)[]
  execute(context: BatchContext): Promise<ChatProviderToolResultPart[]>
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
  { step, signal, journal, onToolResult, onEvent, emit, pauseTimer }: BatchContext,
  telemetry: TelemetryContext | undefined,
  calls: ToolCall[],
  entries: AssistantResponse['toolEntries'],
  registry: ToolExecutionPort | undefined
): Promise<ChatProviderToolResultPart[]> {
  const started = new Map<string, TelemetrySpanStart[]>()
  const settled: ToolExecution[] = []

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
      const queue = started.get(call.toolCallId)
      if (queue) queue.push(span)
      else started.set(call.toolCallId, [span])
      emitSpanStart(telemetry, { ...span })
    }
    onEvent?.({ type: 'tool_execution_start', step, call, startedAt })
  }

  const settle = (execution: ToolExecution): void => {
    journal?.recordToolExecutionSettled({ index: step, ...execution })
    if (telemetry) {
      const id = execution.result.toolCallId
      const queue = started.get(id)
      recordToolSpan(telemetry, step, execution.trace, queue?.shift())
      if (!queue?.length) started.delete(id)
    }
    onToolResult?.(execution.trace)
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
        const parsed = ToolOutputDeltaSchema.safeParse(delta)
        if (!parsed.success) return
        emit({ type: 'data-tool-output-delta', data: parsed.data })
        onEvent?.({ type: 'tool_execution_update', step, delta: parsed.data })
      }
      const callbacks: ToolExecutionCallbacks = {
        onExecutionStarted: start,
        onExecutionSettled: (execution) => {
          settle(execution)
          settled.push(execution)
        }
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
        for (const queue of started.values()) {
          for (const span of queue) {
            emitSpanEnd(telemetry, {
              ...span,
              finishedAtMs,
              durationMs: Math.max(0, Math.round(finishedAtMs - span.startedAtMs)),
              status: signal.aborted ? 'aborted' : 'error',
              errorKind: signal.aborted ? 'aborted' : 'execution'
            })
          }
        }
      }
      throw error
    }
  }

  if (settled.length < executions.length) {
    for (const execution of missingSettlements(executions, settled)) settle(execution)
  }
  return orderToolResults(entries, executions)
}

// Ports may deliver only some callbacks, in any order, including copies. Avoid
// serializing payloads on the normal full-callback and unique-ID paths.
function missingSettlements(
  executions: ToolExecution[],
  settled: ToolExecution[]
): ToolExecution[] {
  if (!settled.length) return executions
  const ids = new Set<string>()
  const repeated = new Set<string>()
  for (const { result } of executions) {
    if (ids.has(result.toolCallId)) repeated.add(result.toolCallId)
    ids.add(result.toolCallId)
  }
  const key = (execution: ToolExecution): string =>
    repeated.has(execution.result.toolCallId)
      ? stableStringify({ ...execution, trace: { ...execution.trace } })
      : `id:${execution.result.toolCallId}`
  const counts = new Map<string, number>()
  for (const execution of settled) {
    const id = key(execution)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return executions.filter((execution) => {
    const id = key(execution)
    const count = counts.get(id) ?? 0
    if (!count) return true
    counts.set(id, count - 1)
    return false
  })
}

function orderToolResults(
  entries: AssistantResponse['toolEntries'],
  executions: ToolExecution[]
): ChatProviderToolResultPart[] {
  const resultsByToolCallId = new Map<
    string,
    { results: ChatProviderToolResultPart[]; next: number }
  >()
  for (const { result } of executions) {
    const queue = resultsByToolCallId.get(result.toolCallId)
    if (queue) queue.results.push(result)
    else resultsByToolCallId.set(result.toolCallId, { results: [result], next: 0 })
  }
  const results: ChatProviderToolResultPart[] = []
  for (const entry of entries) {
    if ('result' in entry) {
      results.push(entry.result)
      continue
    }
    const queue = resultsByToolCallId.get(entry.toolCallId)
    const next =
      queue && queue.next < queue.results.length ? queue.results[queue.next++] : undefined
    if (next) results.push(next)
  }
  return results
}

function emitToolResult(
  result: ChatProviderToolResultPart,
  emit: (chunk: UIMessageChunk) => void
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
