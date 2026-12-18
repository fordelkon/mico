import type { ToolCall, ToolErrorKind } from '@mico/agent-core'
import type { ChatProviderToolResultPart, JsonValue } from '@mico/ai-providers'
import type { ToolInput } from '../contract'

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

type ToolHookOptions = {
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

function freezeInput(input: ToolInput): ToolInput {
  // SAFETY: ToolInput is JSON protocol data; the reviver preserves its values
  // and freezes nested containers before exposing them to internal hooks.
  return JSON.parse(JSON.stringify(input), (_key, value) => Object.freeze(value)) as ToolInput
}

function snapshotToolCall(call: ToolCall): ToolCall {
  return { ...call, input: freezeInput(call.input) }
}

async function resolveBeforeToolCall(
  snapshot: ToolCall,
  cwd: string,
  signal: AbortSignal,
  options: ToolHookOptions
): Promise<ResolvedBeforeToolCall> {
  const beforeToolCall = options.interceptors?.beforeToolCall
  if (!beforeToolCall) return { kind: 'allow' }
  const hookTimeoutMs = resolveHookTimeoutMs(options.hookTimeoutMs)
  try {
    const decision = await runWithHookTimeout(signal, hookTimeoutMs, (hookSignal) =>
      beforeToolCall({
        toolCallId: snapshot.toolCallId,
        toolName: snapshot.toolName,
        input: snapshot.input,
        cwd,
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
        error instanceof Error ? error.message : 'Tool call blocked by beforeToolCall interceptor.'
    }
  }
}

type ToolOutcome = {
  result: ChatProviderToolResultPart
  details: JsonValue | undefined
  errorKind: ToolErrorKind | undefined
}

async function applyAfterToolCall(
  snapshot: ToolCall,
  cwd: string,
  signal: AbortSignal,
  hook: NonNullable<ToolInterceptors['afterToolCall']>,
  timeoutMs: number | undefined,
  outcome: ToolOutcome
): Promise<ToolOutcome> {
  let { result, details, errorKind } = outcome
  try {
    const modified = await runWithHookTimeout(
      signal,
      resolveHookTimeoutMs(timeoutMs),
      (hookSignal) => {
        const context: AfterToolCallContext = {
          toolCallId: snapshot.toolCallId,
          toolName: snapshot.toolName,
          input: snapshot.input,
          output: outcome.result.output,
          isError: outcome.result.isError,
          cwd,
          signal: hookSignal
        }
        if (outcome.details !== undefined) context.details = outcome.details
        if (outcome.errorKind !== undefined) context.errorKind = outcome.errorKind
        return hook(context)
      }
    )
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
  return { result, details, errorKind }
}

export {
  applyAfterToolCall,
  resolveBeforeToolCall,
  snapshotToolCall,
  type AfterToolCallContext,
  type AfterToolCallModification,
  type BeforeToolCallContext,
  type BeforeToolCallDecision,
  type ResolvedBeforeToolCall,
  type ToolHookOptions,
  type ToolInterceptors
}
