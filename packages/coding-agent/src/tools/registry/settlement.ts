import type {
  ToolCall,
  ToolErrorKind,
  ToolExecution,
  ToolExecutionCallbacks,
  ToolExecutionTrace
} from '@mico/agent-core'
import type { ChatProviderToolResultPart, JsonValue } from '@mico/ai-providers'
import { ToolExecutionFailureError } from '../contract/contract'
import { applyAfterToolCall, type ToolHookOptions } from './interceptors'
import { classifyError, type ToolPreparation } from './preparation'

type ToolExecutionOutcome = {
  result: ChatProviderToolResultPart
  details?: JsonValue
  structuredContent?: JsonValue
  errorKind?: ToolErrorKind
}

function errorResult(call: ToolCall, output: string): ChatProviderToolResultPart {
  return {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    output,
    isError: true,
    type: 'tool-result'
  }
}

async function executePrepared(
  preparation: ToolPreparation,
  signal: AbortSignal,
  callbacks: ToolExecutionCallbacks | undefined,
  executionBlock?: () => string | undefined
): Promise<ToolExecutionOutcome> {
  const call = preparation.snapshot
  if (preparation.status === 'block') {
    return { result: errorResult(call, preparation.reason), errorKind: preparation.errorKind }
  }

  const blocked = executionBlock?.()
  if (blocked !== undefined) {
    return { result: errorResult(call, blocked), errorKind: 'blocked' }
  }
  callbacks?.onExecutionStarted?.(preparation.snapshot, Date.now())
  try {
    const output = await preparation.prepared.execute(
      preparation.executionGrant,
      preparation.executionContext
    )
    const outcome: ToolExecutionOutcome = {
      result: {
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: output.output,
        isError: false
      },
      details: output.details
    }
    if (output.structuredContent !== undefined) {
      outcome.structuredContent = output.structuredContent
    }
    return outcome
  } catch (error) {
    // An interrupted side effect has no known result; leave its durable start unsettled.
    if (signal.aborted) throw error
    return {
      result: errorResult(call, error instanceof Error ? error.message : 'Tool execution failed.'),
      errorKind: classifyError(error instanceof Error ? error : undefined, 'execution'),
      details: error instanceof ToolExecutionFailureError ? error.details : undefined
    }
  }
}

async function settleExecution(
  cwd: string,
  options: ToolHookOptions,
  snapshot: ToolCall,
  outcome: ToolExecutionOutcome,
  signal: AbortSignal,
  callbacks: ToolExecutionCallbacks | undefined,
  startedAt: number,
  startedPerf: number,
  approvalWaitMs = 0
): Promise<ToolExecution> {
  let { result, details, errorKind } = outcome
  const interceptors = options.interceptors
  if (interceptors?.afterToolCall && !signal.aborted) {
    const after = await applyAfterToolCall(
      snapshot,
      cwd,
      signal,
      interceptors.afterToolCall,
      options.hookTimeoutMs,
      { result, details, errorKind }
    )
    result = after.result
    details = after.details
    errorKind = after.errorKind
  }

  const trace: ToolExecutionTrace = {
    toolCallId: snapshot.toolCallId,
    toolName: snapshot.toolName,
    input: snapshot.input,
    output: result.output,
    isError: result.isError,
    startedAt,
    finishedAt: Date.now(),
    durationMs: Math.max(0, Math.round(performance.now() - startedPerf - approvalWaitMs))
  }
  if (details !== undefined) trace.details = details
  if (errorKind !== undefined) trace.errorKind = errorKind
  const execution: ToolExecution =
    outcome.structuredContent !== undefined
      ? { result, trace, structuredContent: outcome.structuredContent }
      : { result, trace }
  // Durability failures escape without becoming fabricated tool observations.
  callbacks?.onExecutionSettled?.(execution)
  return execution
}

export { executePrepared, settleExecution }
