import type { ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'

import { composeToolInterceptors } from '../tools/registry/compose'
import { jsonValuesEqual, type ToolInterceptors } from '../tools/registry/interceptors'
import type {
  AfterModelStepHandler,
  AfterModelStepHookEvent,
  AfterModelStepHookResult,
  AfterTurnHandler,
  AfterTurnHookEvent,
  BeforeModelStepHandler,
  BeforeModelStepHookEvent,
  BeforeModelStepOutcome,
  BeforeTurnHandler,
  BeforeTurnHookEvent,
  Extension,
  ExtensionAPI,
  ExtensionErrorEvent,
  ExtensionRunnerOptions,
  ToolCallDecision,
  ToolCallHandler,
  ToolCallHookEvent,
  ToolResultHandler,
  ToolResultHookEvent,
  ToolResultOutcome
} from './types'

const DEFAULT_HOOK_TIMEOUT_MS = 10_000

type RegisteredHandler<Handler> = {
  extensionName: string
  handler: Handler
}

type ExtensionState = {
  extensionNames: string[]
  beforeTurn: RegisteredHandler<BeforeTurnHandler>[]
  afterTurn: RegisteredHandler<AfterTurnHandler>[]
  beforeModelStep: RegisteredHandler<BeforeModelStepHandler>[]
  afterModelStep: RegisteredHandler<AfterModelStepHandler>[]
  toolCall: RegisteredHandler<ToolCallHandler>[]
  toolResult: RegisteredHandler<ToolResultHandler>[]
}

function emptyExtensionState(): ExtensionState {
  return {
    extensionNames: [],
    beforeTurn: [],
    afterTurn: [],
    beforeModelStep: [],
    afterModelStep: [],
    toolCall: [],
    toolResult: []
  }
}

function resolveHookTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) return timeoutMs
  return DEFAULT_HOOK_TIMEOUT_MS
}

async function runWithTimeout<Result>(
  hookName: string,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<Result> | Result,
  parentSignal?: AbortSignal
): Promise<Result> {
  parentSignal?.throwIfAborted()
  const controller = new AbortController()
  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason ?? new Error(`Extension ${hookName} hook aborted.`))
  }
  parentSignal?.addEventListener('abort', onParentAbort, { once: true })

  let timer: NodeJS.Timeout | undefined
  const interrupted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(controller.signal.reason ?? new Error(`Extension ${hookName} hook aborted.`)),
      { once: true }
    )
    timer = setTimeout(() => {
      controller.abort(
        new Error(`Extension ${hookName} hook timed out after ${timeoutMs} milliseconds.`)
      )
    }, timeoutMs)
  })

  const task = Promise.resolve().then(() => run(controller.signal))
  // Attach a no-op rejection observer so late rejections after a timeout do not become unhandled.
  void task.catch(() => {})

  try {
    return await Promise.race([task, interrupted])
  } finally {
    if (timer) clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onParentAbort)
  }
}

class ExtensionRunner {
  readonly #state: ExtensionState
  readonly #onError?: (event: ExtensionErrorEvent) => void
  readonly hookTimeoutMs: number

  constructor(state: ExtensionState, options: ExtensionRunnerOptions = {}) {
    this.#state = state
    this.#onError = options.onError
    this.hookTimeoutMs = resolveHookTimeoutMs(options.hookTimeoutMs)
  }

  static empty(options?: ExtensionRunnerOptions): ExtensionRunner {
    return new ExtensionRunner(emptyExtensionState(), options)
  }

  get extensionNames(): readonly string[] {
    return [...this.#state.extensionNames]
  }

  async runBeforeTurn(event: BeforeTurnHookEvent): Promise<void> {
    for (const { extensionName, handler } of this.#state.beforeTurn) {
      try {
        await runWithTimeout('beforeTurn', this.hookTimeoutMs, () => handler({ ...event }))
      } catch (caught) {
        this.#reportError(
          extensionName,
          'beforeTurn',
          caught instanceof Error ? caught : new Error(String(caught))
        )
      }
    }
  }

  async runAfterTurn(event: AfterTurnHookEvent): Promise<void> {
    for (const { extensionName, handler } of this.#state.afterTurn) {
      try {
        await runWithTimeout('afterTurn', this.hookTimeoutMs, () => handler({ ...event }))
      } catch (caught) {
        this.#reportError(
          extensionName,
          'afterTurn',
          caught instanceof Error ? caught : new Error(String(caught))
        )
      }
    }
  }

  async runBeforeModelStep(event: BeforeModelStepHookEvent): Promise<BeforeModelStepOutcome> {
    let messages: ChatProviderMessage[] = [...event.messages]
    let thinkingEffort: ThinkingSelection | undefined
    let thinkingEffortSource: string | undefined
    let thinkingEffortReason: string | undefined
    for (const { extensionName, handler } of this.#state.beforeModelStep) {
      try {
        const hookEvent: BeforeModelStepHookEvent = {
          step: event.step,
          toolsAllowed: event.toolsAllowed,
          messages: [...messages]
        }
        if (event.sessionId !== undefined) hookEvent.sessionId = event.sessionId
        if (event.adaptiveThinking !== undefined) {
          hookEvent.adaptiveThinking = event.adaptiveThinking
        }
        const result = await runWithTimeout('beforeModelStep', this.hookTimeoutMs, () =>
          handler(hookEvent)
        )
        if (result?.messages !== undefined) messages = [...result.messages]
        if (result?.thinkingEffort !== undefined) {
          thinkingEffort = result.thinkingEffort
          thinkingEffortSource = extensionName
          thinkingEffortReason = result.thinkingEffortReason
        }
      } catch (caught) {
        this.#reportError(
          extensionName,
          'beforeModelStep',
          caught instanceof Error ? caught : new Error(String(caught))
        )
      }
    }
    const outcome: BeforeModelStepOutcome = { messages }
    if (thinkingEffort !== undefined) outcome.thinkingEffort = thinkingEffort
    if (thinkingEffortSource !== undefined) outcome.thinkingEffortSource = thinkingEffortSource
    if (thinkingEffortReason !== undefined) outcome.thinkingEffortReason = thinkingEffortReason
    return outcome
  }

  async runAfterModelStep(
    event: AfterModelStepHookEvent
  ): Promise<AfterModelStepHookResult | undefined> {
    if (event.signal?.aborted) return undefined
    for (const { extensionName, handler } of this.#state.afterModelStep) {
      if (event.signal?.aborted) break
      try {
        const result = await runWithTimeout(
          'afterModelStep',
          this.hookTimeoutMs,
          (signal) => {
            const hookEvent: AfterModelStepHookEvent = {
              sessionId: event.sessionId,
              step: event.step,
              history: [...event.history],
              cwd: event.cwd,
              signal
            }
            if (event.usage !== undefined) hookEvent.usage = event.usage
            if (event.maxSteps !== undefined) hookEvent.maxSteps = event.maxSteps
            if (event.remainingSteps !== undefined) hookEvent.remainingSteps = event.remainingSteps
            if (event.elapsedMs !== undefined) hookEvent.elapsedMs = event.elapsedMs
            return handler(hookEvent)
          },
          event.signal
        )
        if (!result) continue
        if (result.action === 'stop') return { action: 'stop' }
        if (result.action === 'continue') return result
      } catch (caught) {
        if (event.signal?.aborted) break
        this.#reportError(
          extensionName,
          'afterModelStep',
          caught instanceof Error ? caught : new Error(String(caught))
        )
      }
    }
    return undefined
  }

  /**
   * Evaluates all `onToolCall` handlers in registration order. Fails closed: any thrown
   * error or timeout notifies `onError` and immediately blocks the tool call.
   */
  async runToolCall(event: ToolCallHookEvent): Promise<ToolCallDecision> {
    event.signal.throwIfAborted()
    let currentInput = structuredClone(event.input)
    let askReason: string | undefined

    for (const { extensionName, handler } of this.#state.toolCall) {
      event.signal.throwIfAborted()
      try {
        const result = await runWithTimeout(
          'toolCall',
          this.hookTimeoutMs,
          (signal) => {
            const hookEvent: ToolCallHookEvent = {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: structuredClone(currentInput),
              cwd: event.cwd,
              signal
            }
            if (event.sessionId !== undefined) hookEvent.sessionId = event.sessionId
            return handler(hookEvent)
          },
          event.signal
        )
        if (!result || result.action === 'allow') continue
        if (result.action === 'block') return { action: 'block', reason: result.reason }
        if (result.action === 'modify') {
          currentInput = structuredClone(result.input)
          continue
        }
        if (askReason === undefined) {
          askReason =
            result.reason?.trim() ||
            `Extension "${extensionName}" requested approval for ${event.toolName}.`
        }
      } catch (caught) {
        if (event.signal.aborted) throw caught
        const error = this.#reportError(
          extensionName,
          'toolCall',
          caught instanceof Error ? caught : new Error(String(caught))
        )
        return {
          action: 'block',
          reason: `Extension "${extensionName}" failed during toolCall hook: ${error.message}`
        }
      }
    }

    const decision: ToolCallDecision = { action: 'allow', input: currentInput }
    if (askReason !== undefined) decision.askReason = askReason
    return decision
  }

  async runToolResult(event: ToolResultHookEvent): Promise<ToolResultOutcome> {
    let output = event.output
    let details = event.details !== undefined ? structuredClone(event.details) : undefined
    let isError = event.isError

    for (const { extensionName, handler } of this.#state.toolResult) {
      if (event.signal.aborted) break
      try {
        const patch = await runWithTimeout(
          'toolResult',
          this.hookTimeoutMs,
          (signal) => {
            const hookEvent: ToolResultHookEvent = {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: structuredClone(event.input),
              output,
              isError,
              cwd: event.cwd,
              signal
            }
            if (event.sessionId !== undefined) hookEvent.sessionId = event.sessionId
            if (details !== undefined) hookEvent.details = structuredClone(details)
            if (event.errorKind !== undefined) hookEvent.errorKind = event.errorKind
            return handler(hookEvent)
          },
          event.signal
        )
        if (!patch) continue
        if (patch.output !== undefined) output = patch.output
        if (patch.details !== undefined) details = structuredClone(patch.details)
        if (patch.isError !== undefined) isError = patch.isError
      } catch (caught) {
        if (event.signal.aborted) break
        this.#reportError(
          extensionName,
          'toolResult',
          caught instanceof Error ? caught : new Error(String(caught))
        )
      }
    }

    const outcome: ToolResultOutcome = { output, isError }
    if (details !== undefined) outcome.details = details
    return outcome
  }

  /**
   * Adapts this runner's `onToolCall` and `onToolResult` hooks into a `ToolInterceptors`
   * adapter for `ToolRegistry`, optionally composing an underlying base interceptor.
   * Only attaches hooks that are actually registered so read-only extensions incur zero
   * tool-batch serialization overhead.
   */
  toToolInterceptors(base?: ToolInterceptors, sessionId?: string): ToolInterceptors {
    const interceptors: ToolInterceptors = {}
    if (this.#state.toolCall.length > 0) {
      interceptors.beforeToolCall = async (context) => {
        const event: ToolCallHookEvent = { ...context }
        if (sessionId !== undefined) event.sessionId = sessionId
        const decision = await this.runToolCall(event)
        if (decision.action === 'block') return decision
        const { input, askReason } = decision
        if (!jsonValuesEqual(context.input, input)) {
          return askReason === undefined
            ? { action: 'modify', input }
            : { action: 'modify', input, askReason }
        }
        return askReason === undefined ? { action: 'allow' } : { action: 'ask', reason: askReason }
      }
    }
    if (this.#state.toolResult.length > 0) {
      interceptors.afterToolCall = (context) => {
        const event: ToolResultHookEvent = { ...context }
        if (sessionId !== undefined) event.sessionId = sessionId
        return this.runToolResult(event)
      }
    }
    return composeToolInterceptors(base, interceptors)
  }

  #reportError(extensionName: string, hook: string, error: Error): Error {
    try {
      this.#onError?.({ extensionName, hook, error })
    } catch {
      // Error observers must never break hook isolation or fail-closed decisions.
    }
    return error
  }
}

async function createExtensionRunner(
  extensions: readonly Extension[],
  options: ExtensionRunnerOptions = {}
): Promise<ExtensionRunner> {
  const state = emptyExtensionState()

  for (const extension of extensions) {
    const extensionName = extension.name
    let setupActive = true
    const assertActive = (): void => {
      if (!setupActive) {
        throw new Error(
          `Extension "${extensionName}" attempted to register hooks after setup completed.`
        )
      }
    }

    const stagedBeforeTurn: BeforeTurnHandler[] = []
    const stagedAfterTurn: AfterTurnHandler[] = []
    const stagedBeforeModelStep: BeforeModelStepHandler[] = []
    const stagedAfterModelStep: AfterModelStepHandler[] = []
    const stagedToolCall: ToolCallHandler[] = []
    const stagedToolResult: ToolResultHandler[] = []

    const api: ExtensionAPI = {
      onBeforeTurn(handler) {
        assertActive()
        stagedBeforeTurn.push(handler)
      },
      onAfterTurn(handler) {
        assertActive()
        stagedAfterTurn.push(handler)
      },
      onBeforeModelStep(handler) {
        assertActive()
        stagedBeforeModelStep.push(handler)
      },
      onAfterModelStep(handler) {
        assertActive()
        stagedAfterModelStep.push(handler)
      },
      onToolCall(handler) {
        assertActive()
        stagedToolCall.push(handler)
      },
      onToolResult(handler) {
        assertActive()
        stagedToolResult.push(handler)
      }
    }

    try {
      await extension.setup(api)
    } finally {
      setupActive = false
    }

    state.extensionNames.push(extensionName)
    for (const handler of stagedBeforeTurn) state.beforeTurn.push({ extensionName, handler })
    for (const handler of stagedAfterTurn) state.afterTurn.push({ extensionName, handler })
    for (const handler of stagedBeforeModelStep) {
      state.beforeModelStep.push({ extensionName, handler })
    }
    for (const handler of stagedAfterModelStep) {
      state.afterModelStep.push({ extensionName, handler })
    }
    for (const handler of stagedToolCall) state.toolCall.push({ extensionName, handler })
    for (const handler of stagedToolResult) state.toolResult.push({ extensionName, handler })
  }

  return new ExtensionRunner(state, options)
}

export { createExtensionRunner, ExtensionRunner }
