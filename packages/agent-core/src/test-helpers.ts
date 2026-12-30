import type { ChatProvider, JsonObject } from '@mico/ai-providers'
import type { ToolCall, ToolExecution, ToolExecutionPort } from './execution/contracts'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

interface ToolExecutionOptions {
  output?: string
  isError?: boolean
  input?: JsonObject
  startedAt?: number
  finishedAt?: number
}

function makeToolExecution(call: ToolCall, options: ToolExecutionOptions = {}): ToolExecution {
  const { output = 'ok', isError = false, startedAt = 1, finishedAt = 2 } = options
  const input = options.input ?? call.input
  return {
    result: {
      type: 'tool-result',
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      output,
      isError
    },
    trace: {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input,
      output,
      isError,
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt
    }
  }
}

function createToolPort(
  resolve: (call: ToolCall, index: number) => ToolExecution = (call) => makeToolExecution(call)
): ToolExecutionPort {
  return {
    executeBatch: async ({ calls }) => calls.map((call, index) => resolve(call, index))
  }
}

function providerOf(stream: ChatProvider['stream']): ChatProvider {
  return { getModelCapabilities: async () => null, stream }
}

export { createToolPort, deferred, makeToolExecution, providerOf }
export type { Deferred, ToolExecutionOptions }
