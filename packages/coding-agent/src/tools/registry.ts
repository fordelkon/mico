import type { ChatProviderTool, ChatProviderToolResultPart, JsonValue } from '@mico/ai-providers'
import type {
  ToolCall,
  ToolBatchRequest,
  ToolErrorKind,
  ToolExecution,
  ToolExecutionCallbacks,
  ToolExecutionTrace,
  ToolOutputDelta
} from '@mico/agent-core'

import {
  ToolExecutionFailureError,
  ToolValidationError,
  type RegisteredAgentTool
} from './contract'
import { executeToolBatch } from './execution/batch'
import {
  applyAfterToolCall,
  resolveBeforeToolCall,
  snapshotToolCall,
  type ResolvedBeforeToolCall,
  type ToolHookOptions
} from './execution/interceptors'
import { authorizeTool, ToolPermissionDeniedError, type ToolPermissionOptions } from './permissions'

type ToolPromptDescriptor = {
  readonly name: string
  readonly description: string
  readonly promptSnippet?: string
  readonly promptGuidelines?: readonly string[]
}

type MutableToolPromptDescriptor = {
  name: string
  description: string
  promptSnippet?: string
  promptGuidelines?: readonly string[]
}

type ToolRegistryOptions = ToolPermissionOptions & ToolHookOptions

// A UTF-16 slice may encode to up to four bytes per code unit. Keep each IPC
// fragment safely below the shared 64 KiB payload ceiling while preserving all
// output from tools whose previews are larger than one renderer update.
const MAX_OUTPUT_DELTA_CHARS = 16 * 1024

class ToolRegistry {
  readonly #tools: Map<string, RegisteredAgentTool>
  readonly #cwd: string
  readonly #options: ToolRegistryOptions

  constructor(cwd: string, tools: RegisteredAgentTool[], options: ToolRegistryOptions = {}) {
    this.#cwd = cwd
    this.#tools = new Map(tools.map((tool) => [tool.definition.name, tool]))
    this.#options = options
  }

  get historyBudgets(): ReadonlyMap<string, number> {
    return new Map([...this.#tools].map(([name, tool]) => [name, tool.maxHistoryOutputBytes]))
  }

  get definitions(): readonly ChatProviderTool[] {
    return [...this.#tools.values()].map((tool) => tool.definition)
  }

  get toolPromptDescriptors(): readonly ToolPromptDescriptor[] {
    return [...this.#tools.values()].map((tool) => {
      const descriptor: MutableToolPromptDescriptor = {
        name: tool.definition.name,
        description: tool.definition.description
      }
      if (tool.promptSnippet !== undefined) descriptor.promptSnippet = tool.promptSnippet
      if (tool.promptGuidelines !== undefined) descriptor.promptGuidelines = tool.promptGuidelines
      return descriptor
    })
  }

  /**
   * Returns a narrowed registry keeping only tools whose names appear in `names`,
   * preserving original registration order for prompt-cache stability.
   */
  withActiveTools(names: readonly string[]): ToolRegistry {
    const active = new Set(names)
    const filtered = [...this.#tools.values()].filter((tool) => active.has(tool.definition.name))
    return new ToolRegistry(this.#cwd, filtered, this.#options)
  }

  async execute(
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    callbacks?: ToolExecutionCallbacks
  ): Promise<ToolExecution> {
    return this.executeCall(snapshotToolCall(call), signal, onOutputDelta, callbacks)
  }

  private async executeCall(
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    callbacks?: ToolExecutionCallbacks,
    preResolvedBefore?: ResolvedBeforeToolCall
  ): Promise<ToolExecution> {
    const startedAt = Date.now()
    const startedPerf = performance.now()
    let snapshot: ToolCall = { ...call }
    const interceptors = this.#options.interceptors
    const hookTimeoutMs = this.#options.hookTimeoutMs
    signal.throwIfAborted()
    const tool = this.#tools.get(call.toolName)
    let prepared: Awaited<ReturnType<RegisteredAgentTool['prepare']>> | undefined
    let result: ChatProviderToolResultPart | undefined
    let details: JsonValue | undefined
    let errorKind: ToolErrorKind | undefined
    let interceptorAskReason: string | undefined

    if (!tool) {
      result = this.errorResult(call, `Tool "${call.toolName}" is unavailable.`)
      errorKind = 'not_found'
    } else {
      const beforeDecision =
        preResolvedBefore ??
        (await resolveBeforeToolCall(snapshot, this.#cwd, signal, this.#options))
      if (beforeDecision.kind === 'block') {
        result = this.errorResult(call, beforeDecision.reason)
        errorKind = 'blocked'
      } else if (beforeDecision.kind === 'modify') {
        snapshot = { ...call, input: beforeDecision.input }
        if (beforeDecision.askReason !== undefined) {
          interceptorAskReason = beforeDecision.askReason
        }
      } else if (beforeDecision.kind === 'ask') {
        interceptorAskReason = beforeDecision.reason
      }

      if (!result) {
        try {
          prepared = await tool.prepare(snapshot.input, {
            toolCallId: snapshot.toolCallId,
            cwd: this.#cwd,
            signal,
            onOutputDelta: (delta) => {
              for (let offset = 0; offset < delta.delta.length; offset += MAX_OUTPUT_DELTA_CHARS)
                onOutputDelta?.({
                  toolCallId: call.toolCallId,
                  toolName: call.toolName,
                  stream: delta.stream,
                  delta: delta.delta.slice(offset, offset + MAX_OUTPUT_DELTA_CHARS)
                })
            }
          })
        } catch (error) {
          if (signal.aborted) throw error
          result = this.errorResult(
            call,
            error instanceof Error ? error.message : 'Tool validation failed.'
          )
          errorKind = classifyError(error instanceof Error ? error : undefined, 'validation')
        }
      }

      if (!result && prepared) {
        try {
          await authorizeTool(
            snapshot,
            this.#cwd,
            signal,
            prepared.operation,
            this.#options,
            interceptorAskReason
          )
          signal.throwIfAborted()
        } catch (error) {
          if (signal.aborted) throw error
          result = this.errorResult(
            call,
            error instanceof Error ? error.message : 'Tool authorization failed.'
          )
          errorKind = classifyError(error instanceof Error ? error : undefined, 'execution')
        }
      }
    }

    if (!result && prepared) {
      callbacks?.onExecutionStarted?.(snapshot, Date.now())
      try {
        const output = await prepared.execute()
        result = {
          type: 'tool-result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: output.output,
          isError: false
        }
        details = output.details
      } catch (error) {
        // An interrupted side effect has no known result; leave its durable start unsettled.
        if (signal.aborted) throw error
        result = this.errorResult(
          call,
          error instanceof Error ? error.message : 'Tool execution failed.'
        )
        errorKind = classifyError(error instanceof Error ? error : undefined, 'execution')
        if (error instanceof ToolExecutionFailureError && error.details !== undefined) {
          details = error.details
        }
      }
    }
    if (!result) throw new Error('Tool execution produced no result.')

    if (interceptors?.afterToolCall && !signal.aborted) {
      const outcome = await applyAfterToolCall(
        snapshot,
        this.#cwd,
        signal,
        interceptors.afterToolCall,
        hookTimeoutMs,
        { result, details, errorKind }
      )
      result = outcome.result
      details = outcome.details
      errorKind = outcome.errorKind
    }

    const finishedAt = Date.now()
    const durationMs = Math.max(0, Math.round(performance.now() - startedPerf))
    const trace: ToolExecutionTrace = {
      toolCallId: snapshot.toolCallId,
      toolName: snapshot.toolName,
      input: snapshot.input,
      output: result.output,
      isError: result.isError,
      startedAt,
      finishedAt,
      durationMs
    }
    if (details !== undefined) trace.details = details
    if (errorKind !== undefined) trace.errorKind = errorKind

    const execution: ToolExecution = { result, trace }
    // Durability failures escape without becoming fabricated tool observations.
    callbacks?.onExecutionSettled?.(execution)
    return execution
  }

  /**
   * Executes calls in submission order. Consecutive concurrency-safe calls
   * merge into one parallel batch; a call classified unsafe (per its input,
   * fail-closed) breaks the run and executes alone, so the next call observes
   * its effects. Results always come back indexed by submission order.
   */
  async executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]>
  /** @deprecated Use the request-object form. Kept for direct registry consumers during migration. */
  async executeBatch(
    calls: readonly ToolCall[],
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    callbacks?: ToolExecutionCallbacks
  ): Promise<ToolExecution[]>
  async executeBatch(
    requestOrCalls: ToolBatchRequest | readonly ToolCall[],
    signal?: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    callbacks?: ToolExecutionCallbacks
  ): Promise<ToolExecution[]> {
    const request: ToolBatchRequest =
      'calls' in requestOrCalls
        ? requestOrCalls
        : { calls: requestOrCalls, signal: signal!, onOutputDelta, callbacks }
    const {
      calls,
      signal: requestSignal,
      onOutputDelta: requestOutputDelta,
      callbacks: requestCallbacks
    } = request
    return executeToolBatch(calls, requestSignal, {
      isConcurrencySafe: (call) =>
        this.#tools.get(call.toolName)?.isConcurrencySafe(call.input) ?? false,
      resolveBefore: this.#options.interceptors?.beforeToolCall
        ? (call) => resolveBeforeToolCall(call, this.#cwd, requestSignal, this.#options)
        : undefined,
      execute: (call, decision) =>
        this.executeCall(call, requestSignal, requestOutputDelta, requestCallbacks, decision)
    })
  }

  private errorResult(call: ToolCall, output: string): ChatProviderToolResultPart {
    return {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      output,
      isError: true,
      type: 'tool-result'
    }
  }
}

function classifyError(error: Error | undefined, fallback: ToolErrorKind): ToolErrorKind {
  if (error instanceof ToolValidationError) return error.errorKind
  if (error instanceof ToolPermissionDeniedError) return error.errorKind
  if (error instanceof ToolExecutionFailureError) return error.errorKind
  return fallback
}

export { ToolRegistry, type ToolPromptDescriptor, type ToolRegistryOptions }
export type {
  AfterToolCallContext,
  AfterToolCallModification,
  BeforeToolCallContext,
  BeforeToolCallDecision,
  ToolInterceptors
} from './execution/interceptors'
