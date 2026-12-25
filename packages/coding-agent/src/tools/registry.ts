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
import {
  authorizeTool,
  ToolPermissionDeniedError,
  validateModifiedToolOperation,
  type ToolPermissionOptions
} from './permissions'

class ToolInterceptorBlockedError extends Error {
  readonly errorKind: ToolErrorKind = 'blocked'

  constructor(message: string) {
    super(message)
    this.name = 'ToolInterceptorBlockedError'
  }
}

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

type ToolPreparation = {
  snapshot: ToolCall
  prepared?: Awaited<ReturnType<RegisteredAgentTool['prepare']>>
  result?: ChatProviderToolResultPart
  details?: JsonValue
  errorKind?: ToolErrorKind
  interceptorAskReason?: string
}

type ToolExecutionOutcome = {
  result: ChatProviderToolResultPart
  details?: JsonValue
  errorKind?: ToolErrorKind
}

// A UTF-16 slice may encode to up to four bytes per code unit. Keep each IPC
// fragment safely below the shared 64 KiB payload ceiling while preserving all
// output from tools whose previews are larger than one renderer update.
const MAX_OUTPUT_DELTA_CHARS = 16 * 1024

class ToolRegistry {
  readonly #tools: Map<string, RegisteredAgentTool>
  readonly #cwd: string
  readonly #options: ToolRegistryOptions
  readonly #classifierDenials: Map<string, string>

  constructor(
    cwd: string,
    tools: RegisteredAgentTool[],
    options: ToolRegistryOptions = {},
    classifierDenials: Map<string, string> = new Map()
  ) {
    this.#cwd = cwd
    this.#tools = new Map(tools.map((tool) => [tool.definition.name, tool]))
    this.#options = options
    this.#classifierDenials = classifierDenials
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
    return new ToolRegistry(this.#cwd, filtered, this.#options, this.#classifierDenials)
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
    signal.throwIfAborted()
    const preparation = await this.prepareToolCall(call, signal, onOutputDelta, preResolvedBefore)
    const outcome = await this.executePrepared(call, preparation, signal, callbacks)
    return this.settleExecution(
      preparation.snapshot,
      outcome,
      signal,
      callbacks,
      startedAt,
      startedPerf
    )
  }

  private async prepareToolCall(
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    preResolvedBefore?: ResolvedBeforeToolCall
  ): Promise<ToolPreparation> {
    let snapshot: ToolCall = { ...call }
    const tool = this.#tools.get(call.toolName)
    if (!tool) {
      return {
        snapshot,
        result: this.errorResult(call, `Tool "${call.toolName}" is unavailable.`),
        errorKind: 'not_found'
      }
    }

    const beforeDecision =
      preResolvedBefore ?? (await resolveBeforeToolCall(snapshot, this.#cwd, signal, this.#options))
    let interceptorAskReason: string | undefined
    if (beforeDecision.kind === 'block') {
      return {
        snapshot,
        result: this.errorResult(call, beforeDecision.reason),
        errorKind: 'blocked'
      }
    }
    if (beforeDecision.kind === 'modify') {
      snapshot = { ...call, input: beforeDecision.input }
      interceptorAskReason = beforeDecision.askReason
    } else if (beforeDecision.kind === 'ask') {
      interceptorAskReason = beforeDecision.reason
    }

    const prepareContext = {
      toolCallId: snapshot.toolCallId,
      cwd: this.#cwd,
      signal,
      onOutputDelta: (delta: { stream: 'stdout' | 'stderr' | 'preview'; delta: string }) => {
        for (let offset = 0; offset < delta.delta.length; offset += MAX_OUTPUT_DELTA_CHARS)
          onOutputDelta?.({
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            stream: delta.stream,
            delta: delta.delta.slice(offset, offset + MAX_OUTPUT_DELTA_CHARS)
          })
      }
    }

    try {
      const prepared = await tool.prepare(snapshot.input, prepareContext)
      try {
        const auth = await authorizeTool(
          snapshot,
          this.#cwd,
          signal,
          prepared.operation,
          this.#options,
          interceptorAskReason,
          this.#classifierDenials
        )
        signal.throwIfAborted()
        if (auth.modifiedInput !== undefined) {
          const modifiedSnapshot = snapshotToolCall({ ...snapshot, input: auth.modifiedInput })
          const reBeforeDecision = await resolveBeforeToolCall(
            modifiedSnapshot,
            this.#cwd,
            signal,
            this.#options
          )
          signal.throwIfAborted()
          if (reBeforeDecision.kind === 'block') {
            throw new ToolInterceptorBlockedError(reBeforeDecision.reason)
          }
          if (reBeforeDecision.kind === 'modify') {
            throw new ToolInterceptorBlockedError(
              'Tool call blocked: beforeToolCall interceptor attempted a rewrite after user modification.'
            )
          }
          const rePrepared = await tool.prepare(modifiedSnapshot.input, prepareContext)
          await validateModifiedToolOperation(
            modifiedSnapshot,
            this.#cwd,
            rePrepared.operation,
            this.#options
          )
          signal.throwIfAborted()
          return { snapshot: modifiedSnapshot, prepared: rePrepared, interceptorAskReason }
        }
        return { snapshot, prepared, interceptorAskReason }
      } catch (error) {
        if (signal.aborted) throw error
        return {
          snapshot,
          result: this.errorResult(
            call,
            error instanceof Error ? error.message : 'Tool authorization failed.'
          ),
          errorKind: classifyError(error instanceof Error ? error : undefined, 'execution'),
          interceptorAskReason
        }
      }
    } catch (error) {
      if (signal.aborted) throw error
      return {
        snapshot,
        result: this.errorResult(
          call,
          error instanceof Error ? error.message : 'Tool validation failed.'
        ),
        errorKind: classifyError(error instanceof Error ? error : undefined, 'validation'),
        interceptorAskReason
      }
    }
  }

  private async executePrepared(
    call: ToolCall,
    preparation: ToolPreparation,
    signal: AbortSignal,
    callbacks?: ToolExecutionCallbacks
  ): Promise<ToolExecutionOutcome> {
    if (!preparation.prepared) {
      if (!preparation.result) throw new Error('Tool preparation produced no result.')
      return {
        result: preparation.result,
        details: preparation.details,
        errorKind: preparation.errorKind
      }
    }

    callbacks?.onExecutionStarted?.(preparation.snapshot, Date.now())
    try {
      const output = await preparation.prepared.execute()
      return {
        result: {
          type: 'tool-result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: output.output,
          isError: false
        },
        details: output.details
      }
    } catch (error) {
      // An interrupted side effect has no known result; leave its durable start unsettled.
      if (signal.aborted) throw error
      return {
        result: this.errorResult(
          call,
          error instanceof Error ? error.message : 'Tool execution failed.'
        ),
        errorKind: classifyError(error instanceof Error ? error : undefined, 'execution'),
        details: error instanceof ToolExecutionFailureError ? error.details : undefined
      }
    }
  }

  private async settleExecution(
    snapshot: ToolCall,
    outcome: ToolExecutionOutcome,
    signal: AbortSignal,
    callbacks: ToolExecutionCallbacks | undefined,
    startedAt: number,
    startedPerf: number
  ): Promise<ToolExecution> {
    let { result, details, errorKind } = outcome
    const interceptors = this.#options.interceptors
    if (interceptors?.afterToolCall && !signal.aborted) {
      const after = await applyAfterToolCall(
        snapshot,
        this.#cwd,
        signal,
        interceptors.afterToolCall,
        this.#options.hookTimeoutMs,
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
      durationMs: Math.max(0, Math.round(performance.now() - startedPerf))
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
  if (error instanceof ToolInterceptorBlockedError) return error.errorKind
  if (error instanceof ToolExecutionFailureError) return error.errorKind
  return fallback
}

export {
  ToolInterceptorBlockedError,
  ToolRegistry,
  type ToolPromptDescriptor,
  type ToolRegistryOptions
}
export type {
  AfterToolCallContext,
  AfterToolCallModification,
  BeforeToolCallContext,
  BeforeToolCallDecision,
  ToolInterceptors
} from './execution/interceptors'
