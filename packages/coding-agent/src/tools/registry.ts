import type { ChatProviderTool, ChatProviderToolResultPart, JsonValue } from '@mico/ai-providers'
import type {
  ToolCall,
  ToolErrorKind,
  ToolExecution,
  ToolExecutionCallbacks,
  ToolExecutionTrace,
  ToolOutputDelta
} from '@mico/agent-core'

import {
  ToolExecutionFailureError,
  ToolValidationError,
  type RegisteredAgentTool,
  type ToolInput
} from './contract'
import { authorizeTool, ToolPermissionDeniedError, type ToolPermissionOptions } from './permissions'

type BeforeToolCallContext = {
  toolCallId: string
  toolName: string
  input: ToolInput
  cwd: string
  signal: AbortSignal
}

type BeforeToolCallDecision =
  | { action: 'allow' }
  | { action: 'ask'; reason?: string }
  | { action: 'block'; reason: string }
  | { action: 'modify'; input: ToolInput; askReason?: string }

type ResolvedBeforeToolCall =
  | { kind: 'allow' }
  | { kind: 'ask'; reason: string }
  | { kind: 'block'; reason: string }
  | { kind: 'modify'; input: ToolInput; askReason?: string }

type AfterToolCallContext = {
  toolCallId: string
  toolName: string
  input: ToolInput
  output: string
  details?: JsonValue
  isError: boolean
  errorKind?: ToolErrorKind
  cwd: string
  signal: AbortSignal
}

type AfterToolCallModification = {
  output?: string
  details?: JsonValue
  isError?: boolean
}

type ToolInterceptors = {
  beforeToolCall?: (
    context: BeforeToolCallContext
  ) => Promise<BeforeToolCallDecision | void> | BeforeToolCallDecision | void
  afterToolCall?: (
    context: AfterToolCallContext
  ) => Promise<AfterToolCallModification | void> | AfterToolCallModification | void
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

type ToolRegistryOptions = ToolPermissionOptions & {
  interceptors?: ToolInterceptors
  hookTimeoutMs?: number
}

const DEFAULT_HOOK_TIMEOUT_MS = 10_000
const DEFAULT_BEFORE_HOOK_ASK_REASON = 'A beforeToolCall hook requires your approval.'

function resolveHookTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) return timeoutMs
  return DEFAULT_HOOK_TIMEOUT_MS
}

/** Limits waits and supplies a deadline signal to cooperative tool interceptors. */
async function runWithHookTimeout<T>(
  signal: AbortSignal,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T> | T
): Promise<T> {
  signal.throwIfAborted()
  const controller = new AbortController()
  const abort = (): void => controller.abort(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const interrupted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
      once: true
    })
    timer = setTimeout(() => controller.abort(new Error('Tool hook timed out.')), timeoutMs)
  })
  const task = Promise.resolve().then(() => run(controller.signal))
  // Attach a no-op rejection observer so late rejections after a timeout never become unhandled.
  void task.catch(() => {})
  try {
    return await Promise.race([task, interrupted])
  } finally {
    if (timer) clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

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
    return this.executeCall(call, signal, onOutputDelta, callbacks)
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
    let snapshot: ToolCall = { ...call, input: freezeInput(call.input) }
    const interceptors = this.#options.interceptors
    const hookTimeoutMs = resolveHookTimeoutMs(this.#options.hookTimeoutMs)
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
        preResolvedBefore ?? (await this.resolveBeforeToolCall(snapshot, signal))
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
      const afterToolCall = interceptors.afterToolCall
      const currentResult = result
      const currentDetails = details
      const currentErrorKind = errorKind
      try {
        const modified = await runWithHookTimeout(signal, hookTimeoutMs, (hookSignal) => {
          const afterContext: AfterToolCallContext = {
            toolCallId: snapshot.toolCallId,
            toolName: snapshot.toolName,
            input: snapshot.input,
            output: currentResult.output,
            isError: currentResult.isError,
            cwd: this.#cwd,
            signal: hookSignal
          }
          if (currentDetails !== undefined) afterContext.details = currentDetails
          if (currentErrorKind !== undefined) afterContext.errorKind = currentErrorKind
          return afterToolCall(afterContext)
        })
        if (modified) {
          if (modified.output !== undefined) result = { ...result, output: modified.output }
          if (modified.details !== undefined) details = modified.details
          if (modified.isError !== undefined) {
            result = { ...result, isError: modified.isError }
            if (!modified.isError) errorKind = undefined
            else if (errorKind === undefined) errorKind = 'execution'
          }
        }
      } catch {
        if (!signal.aborted) {
          console.warn(`An afterToolCall interceptor failed for ${snapshot.toolName}.`)
        }
      }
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
  async executeBatch(
    calls: readonly ToolCall[],
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    callbacks?: ToolExecutionCallbacks
  ): Promise<ToolExecution[]> {
    const results: ToolExecution[] = []
    const hasBeforeToolCall = this.#options.interceptors?.beforeToolCall !== undefined

    for (const batch of partitionCalls(calls, (call) => this.isConcurrencySafe(call))) {
      if (batch.isConcurrencySafe && batch.calls.length > 1 && hasBeforeToolCall) {
        // Resolve beforeToolCall in submission order before committing to parallel dispatch so a
        // modified input that is no longer concurrency-safe breaks out into serial execution.
        const resolvedCalls: ResolvedPartitionedCall[] = []
        for (const { index, toolCall } of batch.calls) {
          signal.throwIfAborted()
          const snapshot: ToolCall = { ...toolCall, input: freezeInput(toolCall.input) }
          const beforeDecision = await this.resolveBeforeToolCall(snapshot, signal)
          const isSafe =
            beforeDecision.kind === 'modify'
              ? this.isConcurrencySafe({ ...toolCall, input: beforeDecision.input })
              : true
          resolvedCalls.push({ index, toolCall, beforeDecision, isSafe })
        }

        for (const subBatch of partitionResolvedCalls(resolvedCalls)) {
          if (subBatch.isConcurrencySafe && subBatch.calls.length > 1) {
            signal.throwIfAborted()
            const settlements = await Promise.allSettled(
              subBatch.calls.map(async (call) => {
                results[call.index] = await this.executeCall(
                  call.toolCall,
                  signal,
                  onOutputDelta,
                  callbacks,
                  call.beforeDecision
                )
              })
            )
            const rejected = settlements.find((outcome) => outcome.status === 'rejected')
            if (rejected?.status === 'rejected') throw rejected.reason
          } else {
            for (const call of subBatch.calls) {
              signal.throwIfAborted()
              results[call.index] = await this.executeCall(
                call.toolCall,
                signal,
                onOutputDelta,
                callbacks,
                call.beforeDecision
              )
            }
          }
        }
        continue
      }

      if (batch.isConcurrencySafe) {
        signal.throwIfAborted()
        const settlements = await Promise.allSettled(
          batch.calls.map(async (call) => {
            results[call.index] = await this.executeCall(
              call.toolCall,
              signal,
              onOutputDelta,
              callbacks
            )
          })
        )
        const rejected = settlements.find((outcome) => outcome.status === 'rejected')
        if (rejected?.status === 'rejected') throw rejected.reason
      } else {
        for (const { index, toolCall } of batch.calls) {
          signal.throwIfAborted()
          results[index] = await this.executeCall(toolCall, signal, onOutputDelta, callbacks)
        }
      }
    }
    return results
  }

  private async resolveBeforeToolCall(
    snapshot: ToolCall,
    signal: AbortSignal
  ): Promise<ResolvedBeforeToolCall> {
    const beforeToolCall = this.#options.interceptors?.beforeToolCall
    if (!beforeToolCall) return { kind: 'allow' }
    const hookTimeoutMs = resolveHookTimeoutMs(this.#options.hookTimeoutMs)
    try {
      const decision = await runWithHookTimeout(signal, hookTimeoutMs, (hookSignal) =>
        beforeToolCall({
          toolCallId: snapshot.toolCallId,
          toolName: snapshot.toolName,
          input: snapshot.input,
          cwd: this.#cwd,
          signal: hookSignal
        })
      )
      signal.throwIfAborted()
      if (decision?.action === 'block') {
        return {
          kind: 'block',
          reason: decision.reason || 'Tool call blocked by beforeToolCall interceptor.'
        }
      }
      if (decision?.action === 'modify') {
        const frozenInput = freezeInput(decision.input)
        return decision.askReason !== undefined
          ? { kind: 'modify', input: frozenInput, askReason: decision.askReason }
          : { kind: 'modify', input: frozenInput }
      }
      if (decision?.action === 'ask') {
        return {
          kind: 'ask',
          reason: decision.reason?.trim() || DEFAULT_BEFORE_HOOK_ASK_REASON
        }
      }
      return { kind: 'allow' }
    } catch (error) {
      if (signal.aborted) throw error
      // Fail closed: interceptor errors and timeouts block execution rather than bypassing checks.
      return {
        kind: 'block',
        reason:
          error instanceof Error
            ? error.message
            : 'Tool call blocked by beforeToolCall interceptor.'
      }
    }
  }

  private isConcurrencySafe(call: ToolCall): boolean {
    return this.#tools.get(call.toolName)?.isConcurrencySafe(call.input) ?? false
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

function freezeInput(input: ToolInput): ToolInput {
  // SAFETY: ToolInput is JSON protocol data; the reviver preserves its values
  // and freezes nested containers before exposing them to internal hooks.
  return JSON.parse(JSON.stringify(input), (_key, value) => Object.freeze(value)) as ToolInput
}

type PartitionedCall = { index: number; toolCall: ToolCall }
type Batch = { isConcurrencySafe: boolean; calls: PartitionedCall[] }
type ResolvedPartitionedCall = {
  index: number
  toolCall: ToolCall
  beforeDecision: ResolvedBeforeToolCall
  isSafe: boolean
}
type ResolvedBatch = { isConcurrencySafe: boolean; calls: ResolvedPartitionedCall[] }

/** Greedy, order-preserving: consecutive safe calls merge; an unsafe call breaks the run. */
function partitionCalls(
  calls: readonly ToolCall[],
  isConcurrencySafe: (call: ToolCall) => boolean
): Batch[] {
  return calls.reduce((batches: Batch[], toolCall, index) => {
    const safe = isConcurrencySafe(toolCall)
    const call = { index, toolCall }
    const last = batches.at(-1)
    if (safe && last?.isConcurrencySafe) last.calls.push(call)
    else batches.push({ isConcurrencySafe: safe, calls: [call] })
    return batches
  }, [])
}

function partitionResolvedCalls(calls: readonly ResolvedPartitionedCall[]): ResolvedBatch[] {
  return calls.reduce((batches: ResolvedBatch[], call) => {
    const last = batches.at(-1)
    if (call.isSafe && last?.isConcurrencySafe) last.calls.push(call)
    else batches.push({ isConcurrencySafe: call.isSafe, calls: [call] })
    return batches
  }, [])
}

function classifyError(error: Error | undefined, fallback: ToolErrorKind): ToolErrorKind {
  if (error instanceof ToolValidationError) return error.errorKind
  if (error instanceof ToolPermissionDeniedError) return error.errorKind
  if (error instanceof ToolExecutionFailureError) return error.errorKind
  return fallback
}

export {
  ToolRegistry,
  type AfterToolCallContext,
  type AfterToolCallModification,
  type BeforeToolCallContext,
  type BeforeToolCallDecision,
  type ToolInterceptors,
  type ToolPromptDescriptor,
  type ToolRegistryOptions
}
