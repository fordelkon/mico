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
import { runModelLoop, type ModelLoopInput, type PreparedStepInput } from './model-loop'

type QueueMode = 'all' | 'one-at-a-time'

interface AgentRunOptions {
  signal?: AbortSignal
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
  cacheRetention?: CacheRetention
  sessionId?: string
  steeringMode?: QueueMode
  followUpMode?: QueueMode
  initialMessages?: readonly ChatProviderMessage[]
  transformContext?: (
    messages: readonly ChatProviderMessage[],
    toolsAllowed: boolean
  ) => Pick<ChatProviderStreamInput, 'messages' | 'tools'>
  prepareNextStep?: ModelLoopInput['prepareNextStep']
  onAfterStep?: ModelLoopInput['onAfterStep']
  onChunk?: (chunk: UIMessageChunk) => void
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
  readonly #cacheRetention?: CacheRetention
  readonly #sessionId?: string
  readonly #steeringMode: QueueMode
  readonly #followUpMode: QueueMode
  readonly #transformContext?: AgentControllerOptions['transformContext']
  readonly #prepareNextStep?: ModelLoopInput['prepareNextStep']
  readonly #onAfterStep?: ModelLoopInput['onAfterStep']
  readonly #onChunk?: (chunk: UIMessageChunk) => void

  #messages: ChatProviderMessage[]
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
    this.#cacheRetention = options.cacheRetention
    this.#sessionId = options.sessionId
    this.#steeringMode = options.steeringMode ?? 'all'
    this.#followUpMode = options.followUpMode ?? 'one-at-a-time'
    this.#transformContext = options.transformContext
    this.#prepareNextStep = options.prepareNextStep
    this.#onAfterStep = options.onAfterStep
    this.#onChunk = options.onChunk
    this.#messages = options.initialMessages ? [...options.initialMessages] : []
  }

  async prompt(text: string, options?: AgentRunOptions): Promise<AgentRunResult> {
    if (this.#isRunning) {
      throw new Error('Agent is already running. Wait for the current run to finish or abort it.')
    }
    this.#messages = [...this.#messages, createUserMessage(text)]
    return this.#executeRun(options?.signal)
  }

  async continue(options?: AgentRunOptions): Promise<AgentRunResult> {
    if (this.#isRunning) {
      throw new Error('Agent is already running. Wait for the current run to finish or abort it.')
    }
    const lastMessage = this.#messages.at(-1)
    const hasNonSystemMessage = this.#messages.some((message) => message.role !== 'system')
    if (!lastMessage || !hasNonSystemMessage) {
      throw new Error('Cannot continue without a conversation message.')
    }
    if (lastMessage.role === 'system') {
      throw new Error('Cannot continue when the last message is a system message.')
    }
    if (lastMessage.role === 'assistant') {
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
      this.#messages = [...this.#messages, ...queued.map(createUserMessage)]
    }
    return this.#executeRun(options?.signal)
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
    this.#messages = messages ? [...messages] : []
    this.#steeringQueue.length = 0
    this.#steeringGeneration += 1
    this.#followUpQueue.length = 0
    this.#error = null
    this.#totalUsage = emptyAggregatedUsage()
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  getState(): AgentControllerState {
    return {
      messages: [...this.#messages],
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

    let prepared: PreparedStepInput
    if (this.#transformContext) {
      const transformed = this.#transformContext(baseMessages, toolsAllowed)
      prepared = { messages: [...transformed.messages] }
      if ('tools' in transformed) {
        prepared.tools = transformed.tools
      } else if (toolsAllowed && this.#tools && this.#tools.length > 0) {
        prepared.tools = this.#tools
      }
    } else {
      prepared = { messages: baseMessages }
      if (toolsAllowed && this.#tools && this.#tools.length > 0) {
        prepared.tools = this.#tools
      }
    }

    if (!toolsAllowed) {
      prepared.tools = undefined
    }
    if (this.#cacheRetention !== undefined) {
      prepared.cacheRetention = this.#cacheRetention
    }
    if (this.#sessionId !== undefined) {
      prepared.sessionId = this.#sessionId
    }
    return prepared
  }

  async #executeRun(externalSignal?: AbortSignal): Promise<AgentRunResult> {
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

    try {
      for (;;) {
        let pendingReplacedHistory: ChatProviderMessage[] | undefined
        const loopInput: ModelLoopInput = {
          provider: this.#provider,
          messages: this.#messages,
          thinkingEffort: this.#thinkingEffort,
          signal: runController.signal,
          emit: (chunk) => {
            this.#onChunk?.(chunk)
          },
          prepareStep: (history, toolsAllowed) => this.#prepareStep(history, toolsAllowed),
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
            const nextMessages: ChatProviderMessage[] = [...this.#messages, step.assistant]
            if (step.toolResults.length > 0) {
              nextMessages.push({ role: 'tool', parts: step.toolResults })
            }
            if (step.continuationPrompt) {
              nextMessages.push(createUserMessage(step.continuationPrompt))
            }
            this.#messages = nextMessages
          },
          onEvent: (event) => {
            if (event.type === 'steering_applied') {
              if (pendingReplacedHistory !== undefined) {
                this.#messages = pendingReplacedHistory
                pendingReplacedHistory = undefined
              } else {
                this.#messages = [...this.#messages, ...event.texts.map(createUserMessage)]
              }
            } else if (event.type === 'step_start') {
              if (pendingReplacedHistory !== undefined) {
                this.#messages = pendingReplacedHistory
                pendingReplacedHistory = undefined
              }
            } else if (event.type === 'step_end') {
              runUsage = addProviderUsage(runUsage, event.usage)
              this.#totalUsage = addProviderUsage(this.#totalUsage, event.usage)
            } else if (event.type === 'agent_end') {
              this.#messages = [...event.messages]
            }
            this.#emitEvent(event)
          }
        }
        if (this.#registry !== undefined) loopInput.registry = this.#registry
        if (this.#maxSteps !== undefined) loopInput.maxSteps = this.#maxSteps
        if (this.#maxAttempts !== undefined) loopInput.maxAttempts = this.#maxAttempts
        if (this.#retryDelayMs !== undefined) loopInput.retryDelayMs = this.#retryDelayMs
        if (this.#onAfterStep !== undefined) loopInput.onAfterStep = this.#onAfterStep
        if (this.#prepareNextStep !== undefined) {
          const prepareNextStep = this.#prepareNextStep
          loopInput.prepareNextStep = async (context) => {
            const replaced = await prepareNextStep(context)
            if (replaced) {
              pendingReplacedHistory = [...replaced]
            }
            return replaced
          }
        }

        await runModelLoop(loopInput)

        if (runController.signal.aborted) {
          aborted = true
          break
        }
        const followUps = takeQueuedItems(this.#followUpQueue, this.#followUpMode)
        if (followUps.length === 0) break
        this.#messages = [...this.#messages, ...followUps.map(createUserMessage)]
      }
    } catch (error) {
      if (runController.signal.aborted) {
        aborted = true
      } else {
        const normalized = error instanceof Error ? error : new Error(String(error))
        this.#error = normalized
        throw normalized
      }
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort)
      this.#abortController = null
      this.#isRunning = false
      this.#idlePromise = null
      resolveIdle()
    }

    const lastStep = collectedSteps.at(-1)
    return {
      text: lastStep ? extractAssistantText(lastStep.assistant) : '',
      steps: collectedSteps,
      messages: [...this.#messages],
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
  AgentControllerOptions,
  AgentControllerState,
  AgentRunOptions,
  AgentRunResult,
  QueueMode
}
