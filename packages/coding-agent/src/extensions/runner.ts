import type { ChatProviderMessage } from '@mico/ai-providers'

import type { RegisteredAgentTool } from '../tools/contract'
import type { ToolHooks } from '../tools/hooks'
import type {
  AfterCompactHandler,
  AfterCompactHookEvent,
  AfterTurnHandler,
  AfterTurnHookEvent,
  BeforeCompactDecision,
  BeforeCompactHandler,
  BeforeCompactHookEvent,
  BeforeModelStepHandler,
  BeforeModelStepHookEvent,
  BeforeModelStepOutcome,
  BeforeTurnHandler,
  BeforeTurnHookEvent,
  Extension,
  ExtensionAPI,
  ExtensionErrorEvent,
  ExtensionRunnerOptions,
  PromptSection,
  ToolCallDecision,
  ToolCallHandler,
  ToolCallHookEvent,
  ToolResultHandler,
  ToolResultHookEvent,
  ToolResultOutcome,
  TransformContextHandler
} from './types'

const DEFAULT_HOOK_TIMEOUT_MS = 10_000

type RegisteredHandler<Handler> = {
  extensionName: string
  handler: Handler
}

type OrderedPromptSection = {
  section: PromptSection
  order: number
}

type ExtensionState = {
  extensionNames: string[]
  tools: Map<string, RegisteredAgentTool>
  promptSections: Map<string, OrderedPromptSection>
  beforeTurn: RegisteredHandler<BeforeTurnHandler>[]
  afterTurn: RegisteredHandler<AfterTurnHandler>[]
  beforeModelStep: RegisteredHandler<BeforeModelStepHandler>[]
  transformContext: RegisteredHandler<TransformContextHandler>[]
  toolCall: RegisteredHandler<ToolCallHandler>[]
  toolResult: RegisteredHandler<ToolResultHandler>[]
  beforeCompact: RegisteredHandler<BeforeCompactHandler>[]
  afterCompact: RegisteredHandler<AfterCompactHandler>[]
}

function emptyExtensionState(): ExtensionState {
  return {
    extensionNames: [],
    tools: new Map(),
    promptSections: new Map(),
    beforeTurn: [],
    afterTurn: [],
    beforeModelStep: [],
    transformContext: [],
    toolCall: [],
    toolResult: [],
    beforeCompact: [],
    afterCompact: []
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
  readonly #hookTimeoutMs: number

  constructor(state: ExtensionState, options: ExtensionRunnerOptions = {}) {
    this.#state = state
    this.#onError = options.onError
    this.#hookTimeoutMs = resolveHookTimeoutMs(options.hookTimeoutMs)
  }

  static empty(options?: ExtensionRunnerOptions): ExtensionRunner {
    return new ExtensionRunner(emptyExtensionState(), options)
  }

  get extensionNames(): readonly string[] {
    return [...this.#state.extensionNames]
  }

  /**
   * Returns registered custom tools. When multiple extensions register a tool with the same
   * name, the later extension overrides the earlier registration.
   */
  getCustomTools(): readonly RegisteredAgentTool[] {
    return [...this.#state.tools.values()]
  }

  /**
   * Returns registered prompt sections sorted by `priority ?? 0`, preserving registration
   * order on ties. Later registrations with the same `id` override earlier ones.
   */
  getPromptSections(): readonly PromptSection[] {
    return [...this.#state.promptSections.values()]
      .sort((left, right) => {
        const priorityDelta = (left.section.priority ?? 0) - (right.section.priority ?? 0)
        return priorityDelta !== 0 ? priorityDelta : left.order - right.order
      })
      .map(({ section }) => ({ ...section }))
  }

  async runBeforeTurn(event: BeforeTurnHookEvent): Promise<void> {
    for (const { extensionName, handler } of this.#state.beforeTurn) {
      try {
        await runWithTimeout('beforeTurn', this.#hookTimeoutMs, () => handler({ ...event }))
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
        await runWithTimeout('afterTurn', this.#hookTimeoutMs, () => handler({ ...event }))
      } catch (caught) {
        this.#reportError(
          extensionName,
          'afterTurn',
          caught instanceof Error ? caught : new Error(String(caught))
        )
      }
    }
  }

  async runTransformContext(
    messages: readonly ChatProviderMessage[]
  ): Promise<ChatProviderMessage[]> {
    let current: ChatProviderMessage[] = [...messages]
    for (const { extensionName, handler } of this.#state.transformContext) {
      try {
        const next = await runWithTimeout('transformContext', this.#hookTimeoutMs, () =>
          handler({ messages: [...current] })
        )
        if (next !== undefined) current = [...next]
      } catch (caught) {
        this.#reportError(
          extensionName,
          'transformContext',
          caught instanceof Error ? caught : new Error(String(caught))
        )
      }
    }
    return current
  }

  async runBeforeModelStep(event: BeforeModelStepHookEvent): Promise<BeforeModelStepOutcome> {
    let messages: ChatProviderMessage[] = [...event.messages]
    for (const { extensionName, handler } of this.#state.beforeModelStep) {
      try {
        const result = await runWithTimeout('beforeModelStep', this.#hookTimeoutMs, () =>
          handler({
            step: event.step,
            toolsAllowed: event.toolsAllowed,
            messages: [...messages]
          })
        )
        if (result?.messages !== undefined) messages = [...result.messages]
      } catch (caught) {
        this.#reportError(
          extensionName,
          'beforeModelStep',
          caught instanceof Error ? caught : new Error(String(caught))
        )
      }
    }
    return { messages }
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
          this.#hookTimeoutMs,
          (signal) =>
            handler({
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: structuredClone(currentInput),
              cwd: event.cwd,
              signal
            }),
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
          this.#hookTimeoutMs,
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

  async runBeforeCompact(event: BeforeCompactHookEvent): Promise<BeforeCompactDecision> {
    const customInstructions: string[] = []
    for (const { extensionName, handler } of this.#state.beforeCompact) {
      try {
        const result = await runWithTimeout('beforeCompact', this.#hookTimeoutMs, () =>
          handler({ ...event })
        )
        if (!result) continue
        if (result.cancel) return { cancel: true }
        const trimmed = result.customInstructions?.trim()
        if (trimmed) customInstructions.push(trimmed)
      } catch (caught) {
        this.#reportError(
          extensionName,
          'beforeCompact',
          caught instanceof Error ? caught : new Error(String(caught))
        )
      }
    }

    const decision: BeforeCompactDecision = { cancel: false }
    if (customInstructions.length > 0) decision.customInstructions = customInstructions.join('\n\n')
    return decision
  }

  async runAfterCompact(event: AfterCompactHookEvent): Promise<void> {
    for (const { extensionName, handler } of this.#state.afterCompact) {
      try {
        await runWithTimeout('afterCompact', this.#hookTimeoutMs, () =>
          handler({
            sessionId: event.sessionId,
            summary: event.summary,
            readFiles: [...event.readFiles],
            modifiedFiles: [...event.modifiedFiles]
          })
        )
      } catch (caught) {
        this.#reportError(
          extensionName,
          'afterCompact',
          caught instanceof Error ? caught : new Error(String(caught))
        )
      }
    }
  }

  /** Bridges extension tool hooks onto the legacy `ToolHooks` interface used by `ToolRegistry`. */
  toToolHooks(baseHooks?: ToolHooks): ToolHooks {
    const preToolUse: NonNullable<ToolHooks['preToolUse']> = [
      ...(baseHooks?.preToolUse ?? []),
      async (context) => {
        const decision = await this.runToolCall({
          toolCallId: context.toolCallId,
          toolName: context.toolName,
          input: context.input,
          cwd: context.cwd,
          signal: context.signal
        })
        if (decision.action === 'block') return { behavior: 'deny', reason: decision.reason }
        if (decision.askReason !== undefined) {
          return { behavior: 'ask', reason: decision.askReason }
        }
        return { behavior: 'continue' }
      }
    ]

    const postToolUse: NonNullable<ToolHooks['postToolUse']> = [
      ...(baseHooks?.postToolUse ?? []),
      async (context) => {
        await this.runToolResult({
          toolCallId: context.toolCallId,
          toolName: context.toolName,
          input: context.input,
          output: context.output,
          isError: false,
          cwd: context.cwd,
          signal: context.signal
        })
      }
    ]

    const postToolUseFailure: NonNullable<ToolHooks['postToolUseFailure']> = [
      ...(baseHooks?.postToolUseFailure ?? []),
      async (context) => {
        await this.runToolResult({
          toolCallId: context.toolCallId,
          toolName: context.toolName,
          input: context.input,
          output: context.output,
          isError: true,
          cwd: context.cwd,
          signal: context.signal
        })
      }
    ]

    return { preToolUse, postToolUse, postToolUseFailure }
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
  let nextSectionOrder = 0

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

    const stagedTools: RegisteredAgentTool[] = []
    const stagedSections: PromptSection[] = []
    const stagedBeforeTurn: BeforeTurnHandler[] = []
    const stagedAfterTurn: AfterTurnHandler[] = []
    const stagedBeforeModelStep: BeforeModelStepHandler[] = []
    const stagedTransformContext: TransformContextHandler[] = []
    const stagedToolCall: ToolCallHandler[] = []
    const stagedToolResult: ToolResultHandler[] = []
    const stagedBeforeCompact: BeforeCompactHandler[] = []
    const stagedAfterCompact: AfterCompactHandler[] = []

    const api: ExtensionAPI = {
      registerTool(tool) {
        assertActive()
        stagedTools.push(tool)
      },
      registerPromptSection(section) {
        assertActive()
        stagedSections.push({ ...section })
      },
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
      onTransformContext(handler) {
        assertActive()
        stagedTransformContext.push(handler)
      },
      onToolCall(handler) {
        assertActive()
        stagedToolCall.push(handler)
      },
      onToolResult(handler) {
        assertActive()
        stagedToolResult.push(handler)
      },
      onBeforeCompact(handler) {
        assertActive()
        stagedBeforeCompact.push(handler)
      },
      onAfterCompact(handler) {
        assertActive()
        stagedAfterCompact.push(handler)
      }
    }

    try {
      await extension.setup(api)
    } finally {
      setupActive = false
    }

    state.extensionNames.push(extensionName)
    for (const tool of stagedTools) state.tools.set(tool.definition.name, tool)
    for (const section of stagedSections) {
      state.promptSections.set(section.id, { section, order: nextSectionOrder })
      nextSectionOrder += 1
    }
    for (const handler of stagedBeforeTurn) state.beforeTurn.push({ extensionName, handler })
    for (const handler of stagedAfterTurn) state.afterTurn.push({ extensionName, handler })
    for (const handler of stagedBeforeModelStep) {
      state.beforeModelStep.push({ extensionName, handler })
    }
    for (const handler of stagedTransformContext) {
      state.transformContext.push({ extensionName, handler })
    }
    for (const handler of stagedToolCall) state.toolCall.push({ extensionName, handler })
    for (const handler of stagedToolResult) state.toolResult.push({ extensionName, handler })
    for (const handler of stagedBeforeCompact) state.beforeCompact.push({ extensionName, handler })
    for (const handler of stagedAfterCompact) state.afterCompact.push({ extensionName, handler })
  }

  return new ExtensionRunner(state, options)
}

export { createExtensionRunner, ExtensionRunner }
