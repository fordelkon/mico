import type {
  AgentTool,
  ToolBatchRequest,
  ToolCall,
  ToolExecution,
  ToolExecutionPort
} from '../execution/contracts'

function buildToolExecution(
  call: ToolCall,
  startedAt: number,
  output: string,
  options: {
    isError: boolean
    errorKind?: ToolExecution['trace']['errorKind']
    details?: ToolExecution['trace']['details']
    structuredContent?: ToolExecution['structuredContent']
  }
): ToolExecution {
  const finishedAt = Date.now()
  const trace: ToolExecution['trace'] = {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    input: call.input,
    output,
    isError: options.isError,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt - startedAt)
  }
  if (options.details !== undefined) trace.details = options.details
  if (options.errorKind !== undefined) trace.errorKind = options.errorKind
  const execution: ToolExecution = {
    result: {
      type: 'tool-result',
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      output,
      isError: options.isError
    },
    trace
  }
  if (options.structuredContent !== undefined) {
    return { ...execution, structuredContent: options.structuredContent }
  }
  return execution
}

/**
 * Lightweight `ToolExecutionPort` adapter built from declarative `AgentTool` definitions.
 * Executes parallel-capable tools concurrently unless any call in the batch requests
 * sequential execution, while preserving assistant submission order on return.
 */
function createToolExecutor(tools: readonly AgentTool[]): ToolExecutionPort {
  const byName = new Map<string, AgentTool>()
  for (const tool of tools) byName.set(tool.name, tool)

  const runSingle = async (call: ToolCall, request: ToolBatchRequest): Promise<ToolExecution> => {
    const startedAt = Date.now()
    request.callbacks?.onExecutionStarted?.(call, startedAt)
    const tool = byName.get(call.toolName)
    let execution: ToolExecution
    if (!tool) {
      execution = buildToolExecution(call, startedAt, `Unknown tool: ${call.toolName}.`, {
        isError: true,
        errorKind: 'validation'
      })
    } else {
      try {
        request.signal.throwIfAborted()
        const result = await tool.execute(call.input, {
          toolCallId: call.toolCallId,
          signal: request.signal,
          onUpdate: request.onOutputDelta
        })
        execution = buildToolExecution(call, startedAt, result.content, {
          isError: result.isError === true,
          errorKind: result.isError ? (result.errorKind ?? 'execution') : undefined,
          details: result.details,
          structuredContent: result.structuredContent
        })
      } catch (error) {
        const aborted = request.signal.aborted
        const message =
          error instanceof Error ? error.message : 'Tool execution failed unexpectedly.'
        execution = buildToolExecution(call, startedAt, message, {
          isError: true,
          errorKind: aborted ? 'aborted' : 'execution'
        })
      }
    }
    request.callbacks?.onExecutionSettled?.(execution)
    return execution
  }

  return {
    async executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]> {
      const forceSequential = request.calls.some(
        (call) => byName.get(call.toolName)?.concurrency === 'sequential'
      )
      if (forceSequential || request.calls.length <= 1) {
        const results: ToolExecution[] = []
        for (const call of request.calls) {
          results.push(await runSingle(call, request))
        }
        return results
      }
      return Promise.all(request.calls.map((call) => runSingle(call, request)))
    }
  }
}

export { createToolExecutor }
