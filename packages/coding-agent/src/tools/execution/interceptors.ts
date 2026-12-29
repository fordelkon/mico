import type { ToolCall, ToolErrorKind } from '@mico/agent-core'
import type { ChatProviderToolResultPart, JsonObject, JsonValue } from '@mico/ai-providers'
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
const HOOK_SELECTOR_FIELDS = ['server', 'serverId', 'session_id', 'environment_id'] as const
const MAX_FAST_CLONE_DEPTH = 64

const DEEP_FROZEN_CONTAINERS = new WeakSet<JsonObject | readonly JsonValue[]>()

function isDeepFrozenInput(input: ToolInput): boolean {
  return DEEP_FROZEN_CONTAINERS.has(input)
}

function isStringPrimitive(value: JsonValue): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isNumberPrimitive(value: JsonValue): value is number {
  return Object.prototype.toString.call(value) === '[object Number]'
}

function isPlainJsonObject(value: JsonValue): value is JsonObject {
  if (value === null || Array.isArray(value) || !(value instanceof Object)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    return false
  }
  if ('toJSON' in value && value.toJSON instanceof Function) {
    return false
  }
  return true
}

function fallbackJsonCloneFreeze<T extends JsonValue>(value: T): T {
  // SAFETY: JSON round-trip preserves JsonValue contract and freezes nested containers.
  const parsed = JSON.parse(JSON.stringify(value), (_key, current) => {
    if (current !== null && current instanceof Object) {
      Object.freeze(current)
      DEEP_FROZEN_CONTAINERS.add(current)
    }
    return current
  }) as T
  return parsed
}

function cloneAndFreezeJsonValue(value: JsonValue, depth: number): JsonValue | undefined {
  if (value === null || value === true || value === false || isStringPrimitive(value)) {
    return value
  }
  if (isNumberPrimitive(value)) {
    return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null
  }
  if (!(value instanceof Object)) {
    return undefined
  }
  if (DEEP_FROZEN_CONTAINERS.has(value)) {
    return value
  }
  if (depth >= MAX_FAST_CLONE_DEPTH) {
    return fallbackJsonCloneFreeze(value)
  }
  if (Array.isArray(value)) {
    const copy: JsonValue[] = Array.from({ length: value.length })
    for (let index = 0; index < value.length; index += 1) {
      const cloned = cloneAndFreezeJsonValue(value[index], depth + 1)
      copy[index] = cloned === undefined ? null : cloned
    }
    Object.freeze(copy)
    DEEP_FROZEN_CONTAINERS.add(copy)
    return copy
  }
  if (isPlainJsonObject(value)) {
    const copy: JsonObject = {}
    for (const key of Object.keys(value)) {
      const child = value[key]
      if (child === undefined || child instanceof Function) {
        continue
      }
      const cloned = cloneAndFreezeJsonValue(child, depth + 1)
      if (cloned !== undefined) {
        copy[key] = cloned
      }
    }
    const frozen = Object.freeze(copy)
    DEEP_FROZEN_CONTAINERS.add(frozen)
    return frozen
  }
  return fallbackJsonCloneFreeze(value)
}

function jsonValuesEqual(left: JsonValue, right: JsonValue): boolean {
  if (Object.is(left, right)) return true
  if (left === null || right === null) return false
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!jsonValuesEqual(left[index], right[index])) return false
    }
    return true
  }
  if (
    !Array.isArray(left) &&
    !Array.isArray(right) &&
    left instanceof Object &&
    right instanceof Object
  ) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    for (const key of leftKeys) {
      if (!Object.hasOwn(right, key)) return false
      if (!jsonValuesEqual(left[key], right[key])) return false
    }
    return true
  }
  return false
}

/**
 * Codex `preserveHookSelector` invariant: if the original tool input specified a routing selector
 * (`server`, `serverId`, `session_id`, `environment_id`), an interceptor input rewrite MUST NOT
 * alter or strip that selector to silently redirect execution to a different MCP server, terminal
 * session, or environment. Returns a clear rejection message on violation, or `null` when intact.
 */
function preserveHookSelector(originalInput: ToolInput, modifiedInput: ToolInput): string | null {
  for (const field of HOOK_SELECTOR_FIELDS) {
    if (!Object.hasOwn(originalInput, field) || originalInput[field] === undefined) {
      continue
    }
    if (!Object.hasOwn(modifiedInput, field) || modifiedInput[field] === undefined) {
      return `Tool call blocked: beforeToolCall interceptor cannot strip routing selector "${field}".`
    }
    if (!jsonValuesEqual(originalInput[field], modifiedInput[field])) {
      return `Tool call blocked: beforeToolCall interceptor cannot alter routing selector "${field}".`
    }
  }
  return null
}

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

/**
 * Clones and deep-freezes tool inputs while sharing immutable V8 strings by reference
 * (avoiding multi-megabyte `JSON.stringify`/`JSON.parse` churn on large `Write`/`Edit`
 * payloads) and returning already deep-frozen snapshots in `O(1)`.
 */
function freezeInput(input: ToolInput): ToolInput {
  if (DEEP_FROZEN_CONTAINERS.has(input)) {
    return input
  }
  if (isPlainJsonObject(input)) {
    const copy: ToolInput = {}
    for (const key of Object.keys(input)) {
      const child = input[key]
      if (child === undefined || child instanceof Function) {
        continue
      }
      const cloned = cloneAndFreezeJsonValue(child, 1)
      if (cloned !== undefined) {
        copy[key] = cloned
      }
    }
    const frozen = Object.freeze(copy)
    DEEP_FROZEN_CONTAINERS.add(frozen)
    return frozen
  }
  return fallbackJsonCloneFreeze(input)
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
      const selectorViolation = preserveHookSelector(snapshot.input, frozenInput)
      if (selectorViolation !== null) {
        return { kind: 'block', reason: selectorViolation }
      }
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
  HOOK_SELECTOR_FIELDS,
  applyAfterToolCall,
  freezeInput,
  isDeepFrozenInput,
  jsonValuesEqual,
  preserveHookSelector,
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
