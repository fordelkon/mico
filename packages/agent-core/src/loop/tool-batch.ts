import type { ChatProviderToolResultPart } from '@mico/ai-providers'
import { decodeToolOutputDeltaData } from '@mico/protocol'
import type { AgentEvent, ExecutionJournal } from '../contracts/events'
import type {
  ToolBatchRequest,
  ToolCall,
  ToolExecution,
  ToolExecutionCallbacks,
  ToolExecutionPort,
  ToolExecutionTrace,
  ToolOutputDelta
} from '../contracts/tools'
import { createToolSpanTracker } from '../telemetry/spans'
import type { TelemetryContext } from '../telemetry/types'
import type { AssistantResponse, InvalidToolEntry, StepToolEntry } from './types'

const TRUNCATED_TOOL_CALL_MESSAGE =
  'This tool call was truncated by the model output token limit and was not executed. Retry with concise arguments.'

interface BatchContext {
  step: number
  signal: AbortSignal
  journal?: ExecutionJournal
  onEvent?: (event: AgentEvent) => void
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
  const entries = response.toolEntries.map((entry): StepToolEntry => {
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

/** Publish each fact as soon as known. Only replay waits for assistant submission order. */
async function executeToolBatch(
  { step, signal, journal, onEvent, pauseTimer }: BatchContext,
  telemetry: TelemetryContext | undefined,
  calls: ToolCall[],
  entries: AssistantResponse['toolEntries'],
  registry: ToolExecutionPort | undefined
): Promise<ToolBatchResult> {
  const toolSpans = createToolSpanTracker(telemetry, step)
  const published = new Set<string>()
  const traces: ToolExecutionTrace[] = []

  const start = (call: ToolCall, startedAt: number): void => {
    journal?.recordToolExecutionStarted({ index: step, toolCallId: call.toolCallId, startedAt })
    toolSpans.start(call)
    onEvent?.({ type: 'tool_execution_start', step, call, startedAt })
  }

  const settle = (execution: ToolExecution): void => {
    const id = execution.result.toolCallId
    if (published.has(id)) return
    journal?.recordToolExecutionSettled({ index: step, ...execution })
    published.add(id)
    toolSpans.settle(execution.trace, id)
    traces.push(execution.trace)
    onEvent?.({ type: 'tool_execution_end', step, execution })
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
      toolSpans.closePendingOnError(signal.aborted)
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

export { prepareToolBatch }
