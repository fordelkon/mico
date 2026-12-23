import type {
  CacheRetention,
  ChatProvider,
  ChatProviderAssistantMessage,
  ChatProviderMessage,
  ChatProviderStreamInput,
  ChatProviderTool,
  ThinkingSelection
} from '@mico/ai-providers'
import type { UIMessageChunk } from 'ai'
import {
  addProviderUsage,
  emptyAggregatedUsage,
  type AgentEvent,
  type AgentStep,
  type AggregatedUsage,
  type ToolExecutionPort
} from './contracts'
import { runModelLoop, type ModelLoopInput, type PreparedStepInput } from './loop/model-loop'
import type { TelemetryContext } from './telemetry'

type QueueMode = 'all' | 'one-at-a-time'

interface AgentRunOptions {
  signal?: AbortSignal
}

interface AgentHistoryPort {
  getMessages(): readonly ChatProviderMessage[]
  /** Synchronous append matching runModelLoop's synchronous onStep / steering_applied callbacks. */
  append(messages: readonly ChatProviderMessage[]): void
  /** Optional full-history replacement for mutable array stores; omitted by append-only SessionTree. */
  replace?(messages: readonly ChatProviderMessage[]): void
  /** Optional async durability barrier invoked after user/follow-up appends, each pass, and in finally. */
  flush?(): Promise<void>
  reset?(messages?: readonly ChatProviderMessage[]): void
}

interface AgentBeforeRunContext {
  text?: string
  signal: AbortSignal
}

interface AgentBeforePassContext {
  passIndex: number
  history: readonly ChatProviderMessage[]
  signal: AbortSignal
}

interface AgentAfterRunContext {
  text: string
  steps: readonly AgentStep[]
  aborted: boolean
  error?: Error
}

interface AgentControllerOptions {
  provider: ChatProvider
  systemPrompt?: string
  tools?: readonly ChatProviderTool[]
  registry?: ToolExecutionPort
  thinkingEffort?: ThinkingSelection
  maxSteps?: number
  maxAttempts?: number
  retryDelayMs?: number
  /** Optional per-attempt idle/stall watchdog in ms forwarded to `runModelLoop`. */
  stepStallTimeoutMs?: number
  cacheRetention?: CacheRetention
  sessionId?: string
  steeringMode?: QueueMode
  followUpMode?: QueueMode
  initialMessages?: readonly ChatProviderMessage[]
  history?: AgentHistoryPort
  transformContext?: (
    messages: readonly ChatProviderMessage[],
    toolsAllowed: boolean
  ) => Pick<ChatProviderStreamInput, 'messages' | 'tools'>
  prepareStep?: ModelLoopInput['prepareStep']
  prepareNextStep?: ModelLoopInput['prepareNextStep']
  onAfterStep?: ModelLoopInput['onAfterStep']
  onBeforeRun?: (context: AgentBeforeRunContext) => Promise<void> | void
  onBeforePass?: (context: AgentBeforePassContext) => Promise<void> | void
  onAfterRun?: (context: AgentAfterRunContext) => Promise<void> | void
  onReset?: () => void
  onChunk?: (chunk: UIMessageChunk) => void
  telemetry?: TelemetryContext
}

interface AgentRunResult {
  text: string
  steps: AgentStep[]
  messages: ChatProviderMessage[]
  usage: AggregatedUsage
  aborted: boolean
}

interface AgentControllerState {
  messages: readonly ChatProviderMessage[]
  isRunning: boolean
  steeringQueue: readonly string[]
  followUpQueue: readonly string[]
  totalUsage: AggregatedUsage
  error: Error | null
}

interface ExecuteRunConfig {
  promptText?: string
  externalSignal?: AbortSignal
  resolveInitialMessages: () => ChatProviderMessage[]
}

function createUserMessage(text: string): ChatProviderMessage {
  return { role: 'user', parts: [{ type: 'text', text }] }
}

function extractAssistantText(assistant: ChatProviderAssistantMessage): string {
  return assistant.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

function takeQueuedItems(queue: string[], mode: QueueMode): string[] {
  if (queue.length === 0) return []
  return mode === 'one-at-a-time' ? queue.splice(0, 1) : queue.splice(0)
}

function createInMemoryHistoryPort(
  initialMessages?: readonly ChatProviderMessage[]
): AgentHistoryPort {
  let messages: ChatProviderMessage[] = initialMessages ? [...initialMessages] : []
  return {
    getMessages: () => [...messages],
    append: (nextMessages) => {
      if (nextMessages.length === 0) return
      messages = [...messages, ...nextMessages]
    },
    replace: (nextMessages) => {
      messages = [...nextMessages]
    },
    reset: (nextMessages) => {
      messages = nextMessages ? [...nextMessages] : []
    }
  }
}

/** Level-1 stateful mini harness managing history, queues, subscribers, and cancellation. */
class AgentController {
  readonly #provider: ChatProvider
  readonly #systemPrompt?: string
  readonly #tools?: readonly ChatProviderTool[]
  readonly #registry?: ToolExecutionPort
  readonly #thinkingEffort: ThinkingSelection
  readonly #maxSteps?: number
  readonly #maxAttempts?: number
  readonly #retryDelayMs?: number
  readonly #stepStallTimeoutMs?: number
  readonly #cacheRetention?: CacheRetention
  readonly #sessionId?: string
  readonly #steeringMode: QueueMode
  readonly #followUpMode: QueueMode
  readonly #history: AgentHistoryPort
  readonly #transformContext?: AgentControllerOptions['transformContext']
  readonly #prepareStepOverride?: ModelLoopInput['prepareStep']
  readonly #prepareNextStep?: ModelLoopInput['prepareNextStep']
  readonly #onAfterStep?: ModelLoopInput['onAfterStep']
  readonly #onBeforeRun?: AgentControllerOptions['onBeforeRun']
  readonly #onBeforePass?: AgentControllerOptions['onBeforePass']
  readonly #onAfterRun?: AgentControllerOptions['onAfterRun']
  readonly #onReset?: AgentControllerOptions['onReset']
  readonly #onChunk?: (chunk: UIMessageChunk) => void
  readonly #telemetry?: TelemetryContext

  #isRunning = false
  readonly #steeringQueue: string[] = []
  #steeringGeneration = 0
  readonly #followUpQueue: string[] = []
  #totalUsage: AggregatedUsage = emptyAggregatedUsage()
  #error: Error | null = null
  #abortController: AbortController | null = null
  #idlePromise: Promise<void> | null = null
  readonly #listeners = new Set<(event: AgentEvent) => void>()

  constructor(options: AgentControllerOptions) {
    if (
      options.maxSteps !== undefined &&
      (!Number.isInteger(options.maxSteps) || options.maxSteps < 1)
    ) {
      throw new RangeError('maxSteps must be a positive integer.')
    }
    this.#provider = options.provider
    this.#systemPrompt = options.systemPrompt
    this.#tools = options.tools ? [...options.tools] : undefined
    this.#registry = options.registry
    this.#thinkingEffort = options.thinkingEffort ?? 'none'
    this.#maxSteps = options.maxSteps
    this.#maxAttempts = options.maxAttempts
    this.#retryDelayMs = options.retryDelayMs
    this.#stepStallTimeoutMs = options.stepStallTimeoutMs
    this.#cacheRetention = options.cacheRetention
    this.#sessionId = options.sessionId
    this.#steeringMode = options.steeringMode ?? 'all'
    this.#followUpMode = options.followUpMode ?? 'one-at-a-time'
    this.#history = options.history ?? createInMemoryHistoryPort(options.initialMessages)
    this.#transformContext = options.transformContext
    this.#prepareStepOverride = options.prepareStep
    this.#prepareNextStep = options.prepareNextStep
    this.#onAfterStep = options.onAfterStep
    this.#onBeforeRun = options.onBeforeRun
    this.#onBeforePass = options.onBeforePass
    this.#onAfterRun = options.onAfterRun
    this.#onReset = options.onReset
    this.#onChunk = options.onChunk
    this.#telemetry = options.telemetry
  }

  async prompt(text: string, options?: AgentRunOptions): Promise<AgentRunResult> {
    if (this.#isRunning) {
      throw new Error('Agent is already running. Wait for the current run to finish or abort it.')
    }
    return this.#executeRun({
      promptText: text,
      externalSignal: options?.signal,
      resolveInitialMessages: () => [createUserMessage(text)]
    })
  }

  async continue(options?: AgentRunOptions): Promise<AgentRunResult> {
    if (this.#isRunning) {
      throw new Error('Agent is already running. Wait for the current run to finish or abort it.')
    }
    const messages = this.#history.getMessages()
    const lastMessage = messages.at(-1)
    const hasNonSystemMessage = messages.some((message) => message.role !== 'system')
    if (!lastMessage || !hasNonSystemMessage) {
      throw new Error('Cannot continue without a conversation message.')
    }
    if (lastMessage.role === 'system') {
      throw new Error('Cannot continue when the last message is a system message.')
    }
    const drainAssistantTail = lastMessage.role === 'assistant'
    if (
      drainAssistantTail &&
      this.#steeringQueue.length === 0 &&
      this.#followUpQueue.length === 0
    ) {
      throw new Error(
        'Cannot continue from an assistant message without queued steering or follow-up messages.'
      )
    }
    return this.#executeRun({
      externalSignal: options?.signal,
      resolveInitialMessages: () => {
        if (!drainAssistantTail) return []
        const drainedSteering = this.#steeringQueue.length > 0
        const queued = drainedSteering
          ? takeQueuedItems(this.#steeringQueue, this.#steeringMode)
          : takeQueuedItems(this.#followUpQueue, this.#followUpMode)
        if (drainedSteering) this.#steeringGeneration += 1
        if (queued.length === 0) {
          throw new Error(
            'Cannot continue from an assistant message without queued steering or follow-up messages.'
          )
        }
        return queued.map(createUserMessage)
      }
    })
  }

  steer(text: string): void {
    const trimmed = text.trim()
    if (!trimmed) return
    this.#steeringQueue.push(trimmed)
  }

  followUp(text: string): void {
    const trimmed = text.trim()
    if (!trimmed) return
    this.#followUpQueue.push(trimmed)
  }

  clearQueues(): void {
    this.#steeringQueue.length = 0
    this.#steeringGeneration += 1
    this.#followUpQueue.length = 0
  }

  abort(): void {
    this.#abortController?.abort()
  }

  waitForIdle(): Promise<void> {
    return this.#idlePromise ?? Promise.resolve()
  }

  reset(messages?: readonly ChatProviderMessage[]): void {
    if (this.#isRunning) {
      throw new Error('Cannot reset while the agent is running.')
    }
    if (this.#history.reset) {
      this.#history.reset(messages)
    } else if (this.#history.replace) {
      this.#history.replace(messages ? [...messages] : [])
    }
    this.#steeringQueue.length = 0
    this.#steeringGeneration += 1
    this.#followUpQueue.length = 0
    this.#error = null
    this.#totalUsage = emptyAggregatedUsage()
    this.#onReset?.()
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  getState(): AgentControllerState {
    return {
      messages: [...this.#history.getMessages()],
      isRunning: this.#isRunning,
      steeringQueue: [...this.#steeringQueue],
      followUpQueue: [...this.#followUpQueue],
      totalUsage: { ...this.#totalUsage },
      error: this.#error
    }
  }

  #emitEvent(event: AgentEvent): void {
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener(event)
      } catch {
        // Subscriber errors stay isolated from the agent lifecycle.
      }
    }
  }

  #prepareStep(history: readonly ChatProviderMessage[], toolsAllowed: boolean): PreparedStepInput {
    const baseMessages: ChatProviderMessage[] =
      this.#systemPrompt !== undefined && this.#systemPrompt.length > 0
        ? [{ role: 'system', parts: [{ type: 'text', text: this.#systemPrompt }] }, ...history]
        : [...history]

    const preserveToolsForCache = !toolsAllowed && this.#cacheRetention !== 'none'
    const shouldAttachDefaultTools =
      (toolsAllowed || preserveToolsForCache) && this.#tools !== undefined && this.#tools.length > 0

    let prepared: PreparedStepInput
    if (this.#transformContext) {
      const transformed = this.#transformContext(baseMessages, toolsAllowed)
      prepared = { messages: [...transformed.messages] }
      if ('tools' in transformed) {
        prepared.tools = transformed.tools
      } else if (shouldAttachDefaultTools) {
        prepared.tools = this.#tools
      }
    } else {
      prepared = { messages: baseMessages }
      if (shouldAttachDefaultTools) {
        prepared.tools = this.#tools
      }
    }

    if (!toolsAllowed && this.#cacheRetention === 'none') {
      prepared.tools = undefined
    }
    if (this.#cacheRetention !== undefined) {
      prepared.cacheRetention = this.#cacheRetention
    }
    if (this.#sessionId !== undefined) {
      prepared.sessionId = this.#sessionId
    }
    prepared.collectPerformanceMetrics = true
    return prepared
  }

  async #executeRun(config: ExecuteRunConfig): Promise<AgentRunResult> {
    const { promptText, externalSignal, resolveInitialMessages } = config
    this.#isRunning = true
    this.#error = null
    const runController = new AbortController()
    this.#abortController = runController

    let resolveIdle = (): void => {}
    this.#idlePromise = new Promise<void>((resolve) => {
      resolveIdle = resolve
    })

    const onExternalAbort = (): void => {
      runController.abort(externalSignal?.reason)
    }
    if (externalSignal) {
      if (externalSignal.aborted) {
        runController.abort(externalSignal.reason)
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    const collectedSteps: AgentStep[] = []
    let runUsage = emptyAggregatedUsage()
    let aborted = false
    let terminalError: Error | undefined

    try {
      try {
        runController.signal.throwIfAborted()

        if (this.#onBeforeRun) {
          const beforeContext: AgentBeforeRunContext =
            promptText !== undefined
              ? { text: promptText, signal: runController.signal }
              : { signal: runController.signal }
          await this.#onBeforeRun(beforeContext)
          runController.signal.throwIfAborted()
        }

        const initialMessages = resolveInitialMessages()
        if (initialMessages.length > 0) {
          this.#history.append(initialMessages)
          await this.#history.flush?.()
          runController.signal.throwIfAborted()
        }

        let passIndex = 0
        for (;;) {
          runController.signal.throwIfAborted()

          if (this.#onBeforePass) {
            await this.#onBeforePass({
              passIndex,
              history: this.#history.getMessages(),
              signal: runController.signal
            })
            runController.signal.throwIfAborted()
          }

          let pendingReplacedHistory: ChatProviderMessage[] | undefined
          const prepareStepOverride = this.#prepareStepOverride
          const loopInput: ModelLoopInput = {
            provider: this.#provider,
            messages: this.#history.getMessages(),
            thinkingEffort: this.#thinkingEffort,
            signal: runController.signal,
            prepareStep: prepareStepOverride
              ? (history, toolsAllowed, context) =>
                  prepareStepOverride(history, toolsAllowed, context)
              : (history, toolsAllowed) => this.#prepareStep(history, toolsAllowed),
            getSteering: () => {
              if (this.#steeringQueue.length === 0) return undefined
              const count = this.#steeringMode === 'one-at-a-time' ? 1 : this.#steeringQueue.length
              const batch = this.#steeringQueue.slice(0, count)
              const snapshotGeneration = this.#steeringGeneration
              let applied = false
              return {
                texts: batch,
                apply: () => {
                  if (applied) return
                  applied = true
                  if (this.#steeringGeneration !== snapshotGeneration) return
                  let matched = 0
                  while (
                    matched < batch.length &&
                    matched < this.#steeringQueue.length &&
                    this.#steeringQueue[matched] === batch[matched]
                  ) {
                    matched += 1
                  }
                  if (matched > 0) {
                    this.#steeringQueue.splice(0, matched)
                  }
                }
              }
            },
            onStep: (step) => {
              collectedSteps.push(step)
              const stepMessages: ChatProviderMessage[] = [step.assistant]
              if (step.toolResults.length > 0) {
                stepMessages.push({ role: 'tool', parts: step.toolResults })
              }
              if (step.continuationPrompt) {
                stepMessages.push(createUserMessage(step.continuationPrompt))
              }
              this.#history.append(stepMessages)
            },
            onEvent: (event) => {
              if (event.type === 'steering_applied') {
                if (this.#history.replace && pendingReplacedHistory !== undefined) {
                  this.#history.replace(pendingReplacedHistory)
                  pendingReplacedHistory = undefined
                } else {
                  this.#history.append(event.texts.map(createUserMessage))
                  pendingReplacedHistory = undefined
                }
              } else if (event.type === 'continuation_injected') {
                this.#history.append([createUserMessage(event.text)])
              } else if (event.type === 'step_start') {
                if (this.#history.replace && pendingReplacedHistory !== undefined) {
                  this.#history.replace(pendingReplacedHistory)
                  pendingReplacedHistory = undefined
                }
              } else if (event.type === 'step_end') {
                runUsage = addProviderUsage(runUsage, event.usage)
                this.#totalUsage = addProviderUsage(this.#totalUsage, event.usage)
              } else if (event.type === 'agent_end') {
                this.#history.replace?.(event.messages)
              }
              this.#emitEvent(event)
            }
          }
          if (this.#onChunk !== undefined) {
            const onChunk = this.#onChunk
            loopInput.emit = (chunk) => onChunk(chunk)
          }
          if (this.#registry !== undefined) loopInput.registry = this.#registry
          if (this.#maxSteps !== undefined) loopInput.maxSteps = this.#maxSteps
          if (this.#maxAttempts !== undefined) loopInput.maxAttempts = this.#maxAttempts
          if (this.#retryDelayMs !== undefined) loopInput.retryDelayMs = this.#retryDelayMs
          if (this.#stepStallTimeoutMs !== undefined) {
            loopInput.stepStallTimeoutMs = this.#stepStallTimeoutMs
          }
          if (this.#onAfterStep !== undefined) loopInput.onAfterStep = this.#onAfterStep
          if (this.#telemetry !== undefined) loopInput.telemetry = this.#telemetry
          if (this.#prepareNextStep !== undefined) {
            const prepareNextStep = this.#prepareNextStep
            loopInput.prepareNextStep = async (context) => {
              const replaced = await prepareNextStep(context)
              if (replaced && this.#history.replace) {
                pendingReplacedHistory = [...replaced]
              }
              return replaced
            }
          }

          await runModelLoop(loopInput)
          await this.#history.flush?.()

          if (runController.signal.aborted) {
            aborted = true
            break
          }
          const followUps = takeQueuedItems(this.#followUpQueue, this.#followUpMode)
          if (followUps.length === 0) break
          this.#history.append(followUps.map(createUserMessage))
          await this.#history.flush?.()
          passIndex += 1
        }
      } catch (error) {
        if (runController.signal.aborted) {
          aborted = true
        } else {
          terminalError = error instanceof Error ? error : new Error(String(error))
          this.#error = terminalError
        }
      }

      if (this.#history.flush) {
        try {
          await this.#history.flush()
        } catch (flushError) {
          if (terminalError === undefined && !aborted) {
            if (runController.signal.aborted) {
              aborted = true
            } else {
              terminalError =
                flushError instanceof Error ? flushError : new Error(String(flushError))
              this.#error = terminalError
            }
          }
        }
      }

      if (this.#onAfterRun) {
        const lastStep = collectedSteps.at(-1)
        const afterContext: AgentAfterRunContext = {
          text: lastStep ? extractAssistantText(lastStep.assistant) : '',
          steps: collectedSteps,
          aborted
        }
        if (terminalError !== undefined) afterContext.error = terminalError
        try {
          await this.#onAfterRun(afterContext)
        } catch (afterError) {
          if (terminalError === undefined) {
            terminalError = afterError instanceof Error ? afterError : new Error(String(afterError))
            this.#error = terminalError
          }
        }
      }
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort)
      this.#abortController = null
      this.#isRunning = false
      this.#idlePromise = null
      resolveIdle()
    }

    if (terminalError !== undefined) {
      throw terminalError
    }

    const lastStep = collectedSteps.at(-1)
    return {
      text: lastStep ? extractAssistantText(lastStep.assistant) : '',
      steps: collectedSteps,
      messages: [...this.#history.getMessages()],
      usage: runUsage,
      aborted
    }
  }
}

function createAgentController(options: AgentControllerOptions): AgentController {
  return new AgentController(options)
}

export { AgentController, createAgentController }
export type {
  AgentAfterRunContext,
  AgentBeforePassContext,
  AgentBeforeRunContext,
  AgentControllerOptions,
  AgentControllerState,
  AgentHistoryPort,
  AgentRunOptions,
  AgentRunResult,
  QueueMode
}
