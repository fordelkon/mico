import { ProviderError } from '../contracts/errors'
import type { ChatProviderMessage } from '../contracts/messages'
import type { ChatProviderStreamInput } from '../contracts/provider'
import {
  type ProviderFinish,
  type ProviderFinishReason,
  type ProviderStreamPart,
  providerFinish
} from '../contracts/stream'
import { buildContentChunks } from './chunk-emitter'
import { computeSimulatedUsage } from './prompt-cache'
import {
  type FauxChatProvider,
  type FauxChatProviderOptions,
  type FauxProviderState,
  type FauxTurnResponse,
  type FauxTurnStep,
  fauxText
} from './script'

const MAX_FACTORY_DEPTH = 8

function cloneMessage(message: ChatProviderMessage): ChatProviderMessage {
  if (message.role === 'assistant') return { ...message, parts: [...message.parts] }
  if (message.role === 'tool') return { ...message, parts: [...message.parts] }
  return { ...message, parts: [...message.parts] }
}

function snapshotRequest(input: ChatProviderStreamInput): ChatProviderStreamInput {
  const snapshot: ChatProviderStreamInput = {
    ...input,
    messages: input.messages.map(cloneMessage)
  }
  if (input.tools !== undefined) snapshot.tools = [...input.tools]
  return snapshot
}

function resolveTurnStep(
  step: FauxTurnStep,
  input: ChatProviderStreamInput,
  state: FauxProviderState
): FauxTurnResponse {
  let current: FauxTurnStep = step
  let depth = 0
  while (current instanceof Function) {
    depth += 1
    if (depth > MAX_FACTORY_DEPTH) throw new ProviderError('provider')
    current = current(input, state)
  }
  return current
}

function createFauxChatProvider(options: FauxChatProviderOptions = {}): FauxChatProvider {
  const initialResponses = [...(options.responses ?? [])]
  const capabilities = options.capabilities ?? null
  const defaultChunkSize = options.defaultChunkSize
  const simulatePromptCache = options.simulatePromptCache ?? false

  let queue: FauxTurnStep[] = [...initialResponses]
  let callCount = 0
  let requests: ChatProviderStreamInput[] = []
  let partCounter = 0
  let toolCallCounter = 0
  const promptCache = new Map<string, string>()

  const ids = {
    nextPartId: (prefix: string): string => {
      partCounter += 1
      return `faux-${prefix}-${partCounter}`
    },
    nextToolCallId: (): string => {
      toolCallCounter += 1
      return `faux-call-${toolCallCounter}`
    }
  }

  const getState = (): FauxProviderState => ({
    callCount,
    requests: [...requests],
    pendingCount: queue.length
  })

  return {
    getModelCapabilities: async () => capabilities,
    setResponses: (steps) => {
      queue = [...steps]
    },
    appendResponses: (steps) => {
      queue.push(...steps)
    },
    getState,
    reset: () => {
      queue = [...initialResponses]
      callCount = 0
      requests = []
      partCounter = 0
      toolCallCounter = 0
      promptCache.clear()
    },
    stream: async (rawInput) => {
      const signal = rawInput.signal ?? new AbortController().signal
      signal.throwIfAborted()
      const input: ChatProviderStreamInput = {
        ...rawInput,
        thinkingEffort: rawInput.thinkingEffort ?? 'none',
        signal
      }
      callCount += 1
      requests.push(snapshotRequest(input))

      const nextStep = queue.shift()
      if (!nextStep) throw new ProviderError('provider')

      const outcome = resolveTurnStep(nextStep, input, getState())

      if (outcome.kind === 'error') {
        const afterChunks =
          outcome.afterChunks !== undefined && outcome.afterChunks > 0
            ? Math.floor(outcome.afterChunks)
            : 0
        if (afterChunks === 0) throw outcome.error

        const errorChunks =
          outcome.content !== undefined
            ? buildContentChunks(outcome.content, ids, outcome.chunkSize ?? defaultChunkSize)
            : buildContentChunks([fauxText('x'.repeat(afterChunks))], ids, 1)
        const emitted = errorChunks.slice(0, afterChunks)

        return (async function* (): AsyncIterable<ProviderStreamPart> {
          signal.throwIfAborted()
          for (const chunk of emitted) {
            signal.throwIfAborted()
            yield chunk
          }
          signal.throwIfAborted()
          throw outcome.error
        })()
      }

      const chunks = buildContentChunks(outcome.content, ids, outcome.chunkSize ?? defaultChunkSize)
      const hasToolCalls = outcome.content.some(
        (part) => part.type === 'tool-call' || part.type === 'tool-call-error'
      )
      const reason: ProviderFinishReason =
        outcome.finishReason ?? (hasToolCalls ? 'tool-calls' : 'stop')
      const usage =
        outcome.usage ??
        (simulatePromptCache
          ? computeSimulatedUsage(promptCache, input, outcome.content)
          : undefined)
      const finishPayload: Omit<ProviderFinish, 'type'> = { reason }
      if (outcome.continuation !== undefined) finishPayload.continuation = outcome.continuation
      if (usage !== undefined) finishPayload.usage = usage

      return (async function* (): AsyncIterable<ProviderStreamPart> {
        signal.throwIfAborted()
        for (const chunk of chunks) {
          signal.throwIfAborted()
          yield chunk
        }
        signal.throwIfAborted()
        if (usage?.outputTokens !== undefined) {
          input.onPerformanceMetrics?.({ outputTokens: usage.outputTokens })
        }
        yield providerFinish(finishPayload)
      })()
    }
  }
}

export { createFauxChatProvider }
