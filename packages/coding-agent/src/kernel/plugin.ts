import type { ChatProviderMessage, JsonObject, ThinkingSelection } from '@mico/ai-providers'
import type { Extension } from '../extensions/types'
import type { PromptSection } from '../prompt/system-prompt'
import type { RegisteredAgentTool } from '../tools/contract'
import type {
  AfterCompactEvent,
  AfterStepDecision,
  AfterStepEvent,
  AfterToolResultEvent,
  AfterToolResultPatch,
  AfterTurnEvent,
  AgentPlugin,
  BeforeCompactDecision,
  BeforeCompactEvent,
  BeforeStepEvent,
  BeforeStepPatch,
  BeforeToolCallDecision,
  BeforeToolCallEvent,
  BeforeTurnEvent,
  BranchEvent,
  PluginAPI,
  PluginContext,
  PluginErrorEvent,
  PolicyWrapper,
  StateKey
} from './types'

const DEFAULT_PLUGIN_HOOK_TIMEOUT_MS = 10_000

function defineStateKey<T>(spec: StateKey<T>): StateKey<T> {
  return spec
}

function definePlugin(plugin: AgentPlugin): AgentPlugin {
  return plugin
}

/**
 * Manages typed per-session state slots owned by plugins, automatically running
 * declared `onCompact`, `onBranch`, and `onReset` transitions.
 */
class SessionStateBag {
  private readonly slots = new Map<string, { key: StateKey<unknown>; value: unknown }>()

  get<T>(key: StateKey<T>): T {
    const existing = this.slots.get(key.id)
    if (existing !== undefined) {
      // SAFETY: slot values are strictly created and written through the matching `StateKey<T>`.
      return existing.value as T
    }
    const initial = key.initial()
    // SAFETY: widen `StateKey<T>` into heterogeneous map entry keyed by unique `key.id`.
    this.slots.set(key.id, { key: key as StateKey<unknown>, value: initial })
    return initial
  }

  set<T>(key: StateKey<T>, value: T): void {
    // SAFETY: widen `StateKey<T>` into heterogeneous map entry keyed by unique `key.id`.
    this.slots.set(key.id, { key: key as StateKey<unknown>, value })
  }

  notifyCompact(event: AfterCompactEvent): void {
    for (const entry of this.slots.values()) {
      if (entry.key.onCompact) {
        entry.value = entry.key.onCompact(entry.value, event)
      }
    }
  }

  notifyBranch(event: BranchEvent): void {
    for (const entry of this.slots.values()) {
      if (entry.key.onBranch) {
        entry.value = entry.key.onBranch(entry.value, event)
      }
    }
  }

  notifyReset(): void {
    for (const entry of this.slots.values()) {
      entry.value = entry.key.onReset ? entry.key.onReset(entry.value) : entry.key.initial()
    }
  }
}

type RegisteredHandler<Handler> = {
  readonly pluginName: string
  readonly handler: Handler
}

type OrderedSection = {
  readonly section: PromptSection
  readonly order: number
}

async function runWithTimeout<T>(
  hookName: string,
  timeoutMs: number,
  run: () => Promise<T> | T,
  parentSignal?: AbortSignal
): Promise<T> {
  parentSignal?.throwIfAborted()
  const controller = new AbortController()
  const onAbort = (): void => {
    controller.abort(parentSignal?.reason ?? new Error(`Plugin ${hookName} hook aborted.`))
  }
  parentSignal?.addEventListener('abort', onAbort, { once: true })

  let timer: ReturnType<typeof setTimeout> | undefined
  const interrupted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(controller.signal.reason ?? new Error(`Plugin ${hookName} hook aborted.`)),
      { once: true }
    )
    timer = setTimeout(() => {
      controller.abort(
        new Error(`Plugin ${hookName} hook timed out after ${timeoutMs} milliseconds.`)
      )
    }, timeoutMs)
  })

  const task = Promise.resolve().then(run)
  void task.catch(() => {})

  try {
    return await Promise.race([task, interrupted])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onAbort)
  }
}

type ResolvedToolCallHook =
  | { readonly action: 'block'; readonly reason: string }
  | {
      readonly action: 'allow'
      readonly input: JsonObject
      readonly requireApprovalReason?: string
    }

type ResolvedToolResultHook = {
  readonly output: string
  readonly details?: AfterToolResultEvent['details']
  readonly isError: boolean
}

type ResolvedBeforeStepHook = {
  readonly messages: ChatProviderMessage[]
  readonly thinkingEffort?: ThinkingSelection
}

class PluginHost {
  private readonly tools = new Map<string, RegisteredAgentTool>()
  private readonly promptSections = new Map<string, OrderedSection>()
  private readonly policyWrappers: PolicyWrapper[] = []
  private readonly beforeTurn: RegisteredHandler<
    (event: BeforeTurnEvent, ctx: PluginContext) => Promise<void> | void
  >[] = []
  private readonly afterTurn: RegisteredHandler<
    (event: AfterTurnEvent, ctx: PluginContext) => Promise<void> | void
  >[] = []
  private readonly beforeStep: RegisteredHandler<
    (
      event: BeforeStepEvent,
      ctx: PluginContext
    ) => Promise<BeforeStepPatch | void> | BeforeStepPatch | void
  >[] = []
  private readonly afterStep: RegisteredHandler<
    (
      event: AfterStepEvent,
      ctx: PluginContext
    ) => Promise<AfterStepDecision | void> | AfterStepDecision | void
  >[] = []
  private readonly beforeToolCall: RegisteredHandler<
    (
      event: BeforeToolCallEvent,
      ctx: PluginContext
    ) => Promise<BeforeToolCallDecision | void> | BeforeToolCallDecision | void
  >[] = []
  private readonly afterToolResult: RegisteredHandler<
    (
      event: AfterToolResultEvent,
      ctx: PluginContext
    ) => Promise<AfterToolResultPatch | void> | AfterToolResultPatch | void
  >[] = []
  private readonly beforeCompact: RegisteredHandler<
    (
      event: BeforeCompactEvent,
      ctx: PluginContext
    ) => Promise<BeforeCompactDecision | void> | BeforeCompactDecision | void
  >[] = []
  private readonly afterCompact: RegisteredHandler<
    (event: AfterCompactEvent, ctx: PluginContext) => Promise<void> | void
  >[] = []
  private readonly disposers: RegisteredHandler<() => Promise<void> | void>[] = []
  private sectionOrder = 0
  private readonly hookTimeoutMs: number
  private readonly onError?: (event: PluginErrorEvent) => void

  constructor(hookTimeoutMs: number, onError?: (event: PluginErrorEvent) => void) {
    this.hookTimeoutMs = hookTimeoutMs
    this.onError = onError
  }

  static async create(
    plugins: readonly AgentPlugin[],
    options?: { hookTimeoutMs?: number; onError?: (event: PluginErrorEvent) => void }
  ): Promise<PluginHost> {
    const timeoutMs =
      options?.hookTimeoutMs !== undefined &&
      Number.isFinite(options.hookTimeoutMs) &&
      options.hookTimeoutMs > 0
        ? options.hookTimeoutMs
        : DEFAULT_PLUGIN_HOOK_TIMEOUT_MS
    const host = new PluginHost(timeoutMs, options?.onError)
    for (const plugin of plugins) {
      await host.register(plugin)
    }
    return host
  }

  private reportError(pluginName: string, hook: string, error: Error): void {
    if (!this.onError) return
    try {
      this.onError({ pluginName, hook, error })
    } catch {
      // Observer failures must not break plugin error handling.
    }
  }

  private async register(plugin: AgentPlugin): Promise<void> {
    const api: PluginAPI = {
      registerTool: (tool) => {
        this.tools.set(tool.definition.name, tool)
      },
      registerPromptSection: (section) => {
        this.promptSections.set(section.id, { section, order: this.sectionOrder++ })
      },
      wrapPolicy: (wrapper) => {
        this.policyWrappers.push(wrapper)
      },
      onBeforeTurn: (handler) => {
        this.beforeTurn.push({ pluginName: plugin.name, handler })
      },
      onAfterTurn: (handler) => {
        this.afterTurn.push({ pluginName: plugin.name, handler })
      },
      onBeforeStep: (handler) => {
        this.beforeStep.push({ pluginName: plugin.name, handler })
      },
      onAfterStep: (handler) => {
        this.afterStep.push({ pluginName: plugin.name, handler })
      },
      onBeforeToolCall: (handler) => {
        this.beforeToolCall.push({ pluginName: plugin.name, handler })
      },
      onAfterToolResult: (handler) => {
        this.afterToolResult.push({ pluginName: plugin.name, handler })
      },
      onBeforeCompact: (handler) => {
        this.beforeCompact.push({ pluginName: plugin.name, handler })
      },
      onAfterCompact: (handler) => {
        this.afterCompact.push({ pluginName: plugin.name, handler })
      },
      onDispose: (handler) => {
        this.disposers.push({ pluginName: plugin.name, handler })
      }
    }
    try {
      await runWithTimeout('setup', this.hookTimeoutMs, () => plugin.setup(api))
    } catch (error) {
      this.reportError(
        plugin.name,
        'setup',
        error instanceof Error ? error : new Error(String(error))
      )
    }
  }

  getTools(): RegisteredAgentTool[] {
    return [...this.tools.values()]
  }

  getPromptSections(): PromptSection[] {
    return [...this.promptSections.values()]
      .sort((left, right) => {
        const leftPriority = left.section.priority ?? 100
        const rightPriority = right.section.priority ?? 100
        return leftPriority !== rightPriority
          ? leftPriority - rightPriority
          : left.order - right.order
      })
      .map((entry) => entry.section)
  }

  getPolicyWrappers(): readonly PolicyWrapper[] {
    return this.policyWrappers
  }

  async runBeforeTurn(event: BeforeTurnEvent, ctx: PluginContext): Promise<void> {
    for (const { pluginName, handler } of this.beforeTurn) {
      try {
        await runWithTimeout(
          'onBeforeTurn',
          this.hookTimeoutMs,
          () => handler(event, ctx),
          ctx.signal
        )
      } catch (error) {
        if (ctx.signal?.aborted) throw error
        this.reportError(
          pluginName,
          'onBeforeTurn',
          error instanceof Error ? error : new Error(String(error))
        )
      }
    }
  }

  async runAfterTurn(event: AfterTurnEvent, ctx: PluginContext): Promise<void> {
    for (const { pluginName, handler } of this.afterTurn) {
      try {
        await runWithTimeout('onAfterTurn', this.hookTimeoutMs, () => handler(event, ctx))
      } catch (error) {
        this.reportError(
          pluginName,
          'onAfterTurn',
          error instanceof Error ? error : new Error(String(error))
        )
      }
    }
  }

  async runBeforeStep(event: BeforeStepEvent, ctx: PluginContext): Promise<ResolvedBeforeStepHook> {
    let messages = [...event.messages]
    let thinkingEffort: ThinkingSelection | undefined
    for (const { pluginName, handler } of this.beforeStep) {
      try {
        const patch = await runWithTimeout(
          'onBeforeStep',
          this.hookTimeoutMs,
          () => handler({ ...event, messages }, ctx),
          ctx.signal
        )
        if (patch?.messages !== undefined) messages = [...patch.messages]
        if (patch?.thinkingEffort !== undefined) thinkingEffort = patch.thinkingEffort
      } catch (error) {
        if (ctx.signal?.aborted) throw error
        this.reportError(
          pluginName,
          'onBeforeStep',
          error instanceof Error ? error : new Error(String(error))
        )
      }
    }
    return thinkingEffort !== undefined ? { messages, thinkingEffort } : { messages }
  }

  async runAfterStep(
    event: AfterStepEvent,
    ctx: PluginContext
  ): Promise<AfterStepDecision | undefined> {
    let decision: AfterStepDecision | undefined
    for (const { pluginName, handler } of this.afterStep) {
      try {
        const next = await runWithTimeout(
          'onAfterStep',
          this.hookTimeoutMs,
          () => handler(event, ctx),
          event.signal
        )
        if (!next) continue
        if (next.action === 'stop') return next
        decision = next
      } catch (error) {
        if (event.signal.aborted) throw error
        this.reportError(
          pluginName,
          'onAfterStep',
          error instanceof Error ? error : new Error(String(error))
        )
      }
    }
    return decision
  }

  async runBeforeToolCall(
    event: BeforeToolCallEvent,
    ctx: PluginContext
  ): Promise<ResolvedToolCallHook> {
    let input: JsonObject = structuredClone(event.input)
    let requireApprovalReason: string | undefined
    for (const { pluginName, handler } of this.beforeToolCall) {
      try {
        const decision = await runWithTimeout(
          'onBeforeToolCall',
          this.hookTimeoutMs,
          () => handler({ ...event, input: structuredClone(input) }, ctx),
          event.signal
        )
        if (!decision || decision.action === 'allow') continue
        if (decision.action === 'block') {
          return { action: 'block', reason: decision.reason }
        }
        if (decision.action === 'require_approval') {
          requireApprovalReason ??= decision.reason ?? `Plugin "${pluginName}" requires approval.`
          continue
        }
        if (decision.action === 'modify') {
          input = structuredClone(decision.input)
          if (decision.requireApprovalReason !== undefined) {
            requireApprovalReason ??= decision.requireApprovalReason
          }
        }
      } catch (error) {
        if (event.signal.aborted) throw error
        const err = error instanceof Error ? error : new Error(String(error))
        this.reportError(pluginName, 'onBeforeToolCall', err)
        // Fail closed: a crashing safety hook must never silently permit execution.
        return {
          action: 'block',
          reason: `Plugin "${pluginName}" failed during pre-tool check: ${err.message}`
        }
      }
    }
    return requireApprovalReason !== undefined
      ? { action: 'allow', input, requireApprovalReason }
      : { action: 'allow', input }
  }

  async runAfterToolResult(
    event: AfterToolResultEvent,
    ctx: PluginContext
  ): Promise<ResolvedToolResultHook> {
    let output = event.output
    let details = event.details
    let isError = event.isError
    for (const { pluginName, handler } of this.afterToolResult) {
      try {
        const patch = await runWithTimeout(
          'onAfterToolResult',
          this.hookTimeoutMs,
          () => handler({ ...event, output, details, isError }, ctx),
          event.signal
        )
        if (!patch) continue
        if (patch.output !== undefined) output = patch.output
        if (patch.details !== undefined) details = patch.details
        if (patch.isError !== undefined) isError = patch.isError
      } catch (error) {
        if (event.signal.aborted) throw error
        this.reportError(
          pluginName,
          'onAfterToolResult',
          error instanceof Error ? error : new Error(String(error))
        )
      }
    }
    return details !== undefined ? { output, details, isError } : { output, isError }
  }

  async runBeforeCompact(
    event: BeforeCompactEvent,
    ctx: PluginContext
  ): Promise<{ cancel: boolean; customInstructions?: string }> {
    let cancel = false
    const instructions: string[] = []
    for (const { pluginName, handler } of this.beforeCompact) {
      try {
        const result = await runWithTimeout(
          'onBeforeCompact',
          this.hookTimeoutMs,
          () => handler(event, ctx),
          ctx.signal
        )
        if (!result) continue
        if (result.cancel) cancel = true
        if (result.customInstructions?.trim()) instructions.push(result.customInstructions.trim())
      } catch (error) {
        if (ctx.signal?.aborted) throw error
        this.reportError(
          pluginName,
          'onBeforeCompact',
          error instanceof Error ? error : new Error(String(error))
        )
      }
    }
    return instructions.length > 0
      ? { cancel, customInstructions: instructions.join('\n\n') }
      : { cancel }
  }

  async runAfterCompact(event: AfterCompactEvent, ctx: PluginContext): Promise<void> {
    for (const { pluginName, handler } of this.afterCompact) {
      try {
        await runWithTimeout('onAfterCompact', this.hookTimeoutMs, () => handler(event, ctx))
      } catch (error) {
        this.reportError(
          pluginName,
          'onAfterCompact',
          error instanceof Error ? error : new Error(String(error))
        )
      }
    }
  }

  async dispose(): Promise<void> {
    for (const { pluginName, handler } of [...this.disposers].reverse()) {
      try {
        await runWithTimeout('onDispose', this.hookTimeoutMs, () => handler())
      } catch (error) {
        this.reportError(
          pluginName,
          'onDispose',
          error instanceof Error ? error : new Error(String(error))
        )
      }
    }
  }
}

/** Adapts an existing `Extension` to the unified `AgentPlugin` interface with zero boilerplate. */
function adaptLegacyExtension(extension: Extension): AgentPlugin {
  return definePlugin({
    name: extension.name,
    async setup(api) {
      await extension.setup({
        registerTool: (tool) => api.registerTool(tool),
        registerPromptSection: (section) => api.registerPromptSection(section),
        onBeforeTurn: (handler) => {
          api.onBeforeTurn((event) =>
            handler({
              sessionId: event.sessionId,
              promptText: event.promptText,
              cwd: event.cwd,
              workspaceGeneration: event.workspaceGeneration
            })
          )
        },
        onAfterTurn: (handler) => {
          api.onAfterTurn((event) => handler(event))
        },
        onBeforeModelStep: (handler) => {
          api.onBeforeStep(async (event) => {
            const result = await handler({
              sessionId: event.sessionId,
              step: event.step,
              messages: event.messages,
              toolsAllowed: event.toolsAllowed,
              adaptiveThinking:
                event.thinkingMode === undefined ? undefined : event.thinkingMode === 'adaptive'
            })
            if (!result) return
            return {
              messages: result.messages,
              thinkingEffort: result.thinkingEffort
            }
          })
        },
        onTransformContext: (handler) => {
          api.onBeforeStep(async (event) => {
            const messages = await handler({
              sessionId: event.sessionId,
              messages: event.messages
            })
            return messages ? { messages } : undefined
          })
        },
        onAfterModelStep: (handler) => {
          api.onAfterStep((event) => handler(event))
        },
        onToolCall: (handler) => {
          api.onBeforeToolCall(async (event) => {
            const result = await handler({
              sessionId: event.sessionId,
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: event.input,
              cwd: event.cwd ?? '',
              signal: event.signal
            })
            if (!result || result.action === 'allow') return { action: 'allow' }
            if (result.action === 'ask') {
              return { action: 'require_approval', reason: result.reason }
            }
            if (result.action === 'block') return result
            return { action: 'modify', input: result.input }
          })
        },
        onToolResult: (handler) => {
          api.onAfterToolResult((event) =>
            handler({
              sessionId: event.sessionId,
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: event.input,
              output: event.output,
              details: event.details,
              isError: event.isError,
              errorKind: event.errorKind,
              cwd: event.cwd ?? '',
              signal: event.signal
            })
          )
        },
        onBeforeCompact: (handler) => {
          api.onBeforeCompact((event) => handler(event))
        },
        onAfterCompact: (handler) => {
          api.onAfterCompact((event) => handler(event))
        }
      })
    }
  })
}

export { adaptLegacyExtension, definePlugin, defineStateKey, PluginHost, SessionStateBag }
export type { ResolvedBeforeStepHook, ResolvedToolCallHook, ResolvedToolResultHook }
