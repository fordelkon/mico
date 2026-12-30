import {
  providerFinish,
  type ChatProvider,
  type ChatProviderMessage,
  type ChatProviderStreamInput,
  type DiscoverableProviderId,
  type JsonObject,
  type ModelReasoningCapabilities,
  type ProviderContinuation,
  type ProviderFinish,
  type ProviderFinishReason,
  type ProviderMetadata,
  type ProviderProtocolCapabilities,
  type ProviderStreamChunk,
  type ProviderStreamPart,
  type ProviderUsage
} from './provider/contracts'
import { transformMessages } from './replay/transform-messages'
import { ProviderError } from './transport/provider-error'

type FauxTextPart = {
  type: 'text'
  text: string
}

type FauxThinkingPart = {
  type: 'thinking'
  text: string
  signature?: string
  redacted?: boolean
}

type FauxToolCallPart = {
  type: 'tool-call'
  toolName: string
  input: JsonObject
  toolCallId?: string
}

type FauxInvalidToolCallPart = {
  type: 'tool-call-error'
  toolName: string
  rawInput: string
  errorText: string
  toolCallId?: string
}

type FauxContentPart = FauxTextPart | FauxThinkingPart | FauxToolCallPart | FauxInvalidToolCallPart

type FauxResponseOptions = {
  finishReason?: ProviderFinishReason
  usage?: ProviderUsage
  continuation?: ProviderContinuation
  chunkSize?: number
}

type FauxErrorOptions = {
  /** Emit this many stream chunks before throwing to simulate a mid-stream failure. */
  afterChunks?: number
  /** Optional content to stream before throwing when `afterChunks` is positive. */
  content?: string | readonly FauxContentPart[]
  /** Optional chunk size for `content` when `afterChunks` is positive. */
  chunkSize?: number
}

type FauxTurnResponse =
  | {
      kind: 'response'
      content: readonly FauxContentPart[]
      finishReason?: ProviderFinishReason
      usage?: ProviderUsage
      continuation?: ProviderContinuation
      chunkSize?: number
    }
  | {
      kind: 'error'
      error: ProviderError | Error
      afterChunks?: number
      content?: readonly FauxContentPart[]
      chunkSize?: number
    }

type FauxProviderState = {
  callCount: number
  requests: readonly ChatProviderStreamInput[]
  pendingCount: number
}

type FauxResponseFactory = (
  input: ChatProviderStreamInput,
  state: FauxProviderState
) => FauxTurnStep

type FauxTurnStep = FauxTurnResponse | FauxResponseFactory

type FauxChatProviderOptions = {
  responses?: readonly FauxTurnStep[]
  capabilities?: ModelReasoningCapabilities | null
  defaultChunkSize?: number
  simulatePromptCache?: boolean
  provider?: DiscoverableProviderId
  modelId?: string
  protocolCapabilities?: ProviderProtocolCapabilities
  runTransformMessages?: boolean
}

interface FauxChatProvider extends ChatProvider {
  setResponses: (steps: readonly FauxTurnStep[]) => void
  appendResponses: (steps: readonly FauxTurnStep[]) => void
  getState: () => FauxProviderState
  reset: () => void
}

const DEFAULT_CACHE_SESSION_KEY = '__default__'
const MAX_FACTORY_DEPTH = 8

function isContentPartArray(
  content: string | readonly FauxContentPart[]
): content is readonly FauxContentPart[] {
  return Array.isArray(content)
}

function normalizeContent(
  content: string | readonly FauxContentPart[]
): readonly FauxContentPart[] {
  return isContentPartArray(content) ? content : [fauxText(content)]
}

function fauxText(text: string): FauxTextPart {
  return { type: 'text', text }
}

function fauxThinking(
  text: string,
  options?: { signature?: string; redacted?: boolean }
): FauxThinkingPart {
  const part: FauxThinkingPart = { type: 'thinking', text }
  if (options?.signature !== undefined) part.signature = options.signature
  if (options?.redacted !== undefined) part.redacted = options.redacted
  return part
}

function fauxToolCall(toolName: string, input: JsonObject, toolCallId?: string): FauxToolCallPart {
  const part: FauxToolCallPart = { type: 'tool-call', toolName, input }
  if (toolCallId !== undefined) part.toolCallId = toolCallId
  return part
}

function fauxInvalidToolCall(
  toolName: string,
  rawInput: string,
  errorText: string,
  toolCallId?: string
): FauxInvalidToolCallPart {
  const part: FauxInvalidToolCallPart = {
    type: 'tool-call-error',
    toolName,
    rawInput,
    errorText
  }
  if (toolCallId !== undefined) part.toolCallId = toolCallId
  return part
}

function fauxResponse(
  content: string | readonly FauxContentPart[],
  options?: FauxResponseOptions
): Extract<FauxTurnResponse, { kind: 'response' }> {
  const response: Extract<FauxTurnResponse, { kind: 'response' }> = {
    kind: 'response',
    content: normalizeContent(content)
  }
  if (options?.finishReason !== undefined) response.finishReason = options.finishReason
  if (options?.usage !== undefined) response.usage = options.usage
  if (options?.continuation !== undefined) response.continuation = options.continuation
  if (options?.chunkSize !== undefined) response.chunkSize = options.chunkSize
  return response
}

function fauxError(
  error: ProviderError | Error,
  options?: FauxErrorOptions
): Extract<FauxTurnResponse, { kind: 'error' }> {
  const response: Extract<FauxTurnResponse, { kind: 'error' }> = {
    kind: 'error',
    error
  }
  if (options?.afterChunks !== undefined) response.afterChunks = options.afterChunks
  if (options?.content !== undefined) response.content = normalizeContent(options.content)
  if (options?.chunkSize !== undefined) response.chunkSize = options.chunkSize
  return response
}

function splitText(text: string, chunkSize?: number): string[] {
  if (!text) return []
  if (chunkSize === undefined || !Number.isFinite(chunkSize) || chunkSize < 1) return [text]
  const step = Math.floor(chunkSize)
  const slices: string[] = []
  for (let index = 0; index < text.length; index += step) {
    slices.push(text.slice(index, index + step))
  }
  return slices
}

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

function estimateTokensFromLength(charCount: number): number {
  return charCount === 0 ? 0 : Math.max(1, Math.ceil(charCount / 4))
}

function serializePrompt(input: ChatProviderStreamInput): string {
  const segments: string[] = [`tools:${JSON.stringify(input.tools ?? [])}`]
  for (const message of input.messages) {
    segments.push(JSON.stringify(message))
  }
  return segments.join('\n')
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length)
  let index = 0
  while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) index += 1
  return index
}

function estimateOutputTokens(content: readonly FauxContentPart[]): number {
  let chars = 0
  for (const part of content) {
    if (part.type === 'text' || part.type === 'thinking') chars += part.text.length
    else if (part.type === 'tool-call')
      chars += part.toolName.length + JSON.stringify(part.input).length
    else chars += part.toolName.length + part.rawInput.length
  }
  return estimateTokensFromLength(chars)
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

  const nextPartId = (prefix: string): string => {
    partCounter += 1
    return `faux-${prefix}-${partCounter}`
  }

  const nextToolCallId = (): string => {
    toolCallCounter += 1
    return `faux-call-${toolCallCounter}`
  }

  const getState = (): FauxProviderState => ({
    callCount,
    requests: [...requests],
    pendingCount: queue.length
  })

  const buildContentChunks = (
    content: readonly FauxContentPart[],
    chunkSize?: number
  ): ProviderStreamChunk[] => {
    const chunks: ProviderStreamChunk[] = []
    for (const part of content) {
      if (part.type === 'text') {
        if (!part.text) continue
        const id = nextPartId('text')
        chunks.push({ type: 'text-start', id })
        for (const delta of splitText(part.text, chunkSize)) {
          chunks.push({ type: 'text-delta', id, delta })
        }
        chunks.push({ type: 'text-end', id })
        continue
      }

      if (part.type === 'thinking') {
        let providerMetadata: ProviderMetadata | undefined
        if (part.signature !== undefined || part.redacted !== undefined) {
          const fauxMeta: JsonObject = {}
          if (part.signature !== undefined) fauxMeta.signature = part.signature
          if (part.redacted !== undefined) fauxMeta.redacted = part.redacted
          providerMetadata = { faux: fauxMeta }
        }
        if (!part.text && !providerMetadata) continue
        const id = nextPartId('reasoning')
        chunks.push({ type: 'reasoning-start', id })
        for (const delta of splitText(part.text, chunkSize)) {
          chunks.push({ type: 'reasoning-delta', id, delta })
        }
        chunks.push(
          providerMetadata
            ? { type: 'reasoning-end', id, providerMetadata }
            : { type: 'reasoning-end', id }
        )
        continue
      }

      if (part.type === 'tool-call') {
        const toolCallId = part.toolCallId ?? nextToolCallId()
        const argumentsJson = JSON.stringify(part.input)
        chunks.push({ type: 'tool-input-start', toolCallId, toolName: part.toolName })
        for (const inputTextDelta of splitText(argumentsJson, chunkSize)) {
          chunks.push({ type: 'tool-input-delta', toolCallId, inputTextDelta })
        }
        chunks.push({
          type: 'tool-input-available',
          toolCallId,
          toolName: part.toolName,
          input: part.input
        })
        continue
      }

      const toolCallId = part.toolCallId ?? nextToolCallId()
      chunks.push({ type: 'tool-input-start', toolCallId, toolName: part.toolName })
      for (const inputTextDelta of splitText(part.rawInput, chunkSize)) {
        chunks.push({ type: 'tool-input-delta', toolCallId, inputTextDelta })
      }
      chunks.push({
        type: 'tool-input-error',
        toolCallId,
        toolName: part.toolName,
        input: part.rawInput,
        errorText: part.errorText
      })
    }
    return chunks
  }

  const computeSimulatedUsage = (
    input: ChatProviderStreamInput,
    content: readonly FauxContentPart[]
  ): ProviderUsage => {
    const serialized = serializePrompt(input)
    const rawInputTokens = estimateTokensFromLength(serialized.length)
    const outputTokens = estimateOutputTokens(content)

    if (input.cacheRetention === 'none') {
      return {
        inputTokens: rawInputTokens,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens,
        totalTokens: rawInputTokens + outputTokens
      }
    }

    const sessionKey = input.sessionId ?? DEFAULT_CACHE_SESSION_KEY
    const previous = promptCache.get(sessionKey)
    let cachedInputTokens = 0
    if (previous !== undefined) {
      const prefixChars = commonPrefixLength(previous, serialized)
      cachedInputTokens =
        prefixChars === serialized.length
          ? rawInputTokens
          : Math.min(rawInputTokens, Math.floor(prefixChars / 4))
    }
    const cacheWriteTokens = rawInputTokens - cachedInputTokens
    promptCache.set(sessionKey, serialized)

    return {
      inputTokens: 0,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
      totalTokens: cachedInputTokens + cacheWriteTokens + outputTokens
    }
  }

  const protocolCapabilities: ProviderProtocolCapabilities | undefined =
    options.protocolCapabilities

  const fauxProvider: FauxChatProvider & {
    provider?: DiscoverableProviderId
    modelId?: string
    getProtocolCapabilities?: () => ProviderProtocolCapabilities
    isAdaptiveThinking?: () => boolean
  } = {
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
      const messages = options.runTransformMessages
        ? transformMessages(rawInput.messages, {
            targetProvider: options.provider ?? 'openai-compatible',
            targetModelId: options.modelId ?? 'faux'
          })
        : rawInput.messages
      const input: ChatProviderStreamInput = {
        ...rawInput,
        messages,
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
            ? buildContentChunks(outcome.content, outcome.chunkSize ?? defaultChunkSize)
            : buildContentChunks([fauxText('x'.repeat(afterChunks))], 1)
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

      const chunks = buildContentChunks(outcome.content, outcome.chunkSize ?? defaultChunkSize)
      const hasToolCalls = outcome.content.some(
        (part) => part.type === 'tool-call' || part.type === 'tool-call-error'
      )
      const reason: ProviderFinishReason =
        outcome.finishReason ?? (hasToolCalls ? 'tool-calls' : 'stop')
      const usage =
        outcome.usage ??
        (simulatePromptCache ? computeSimulatedUsage(input, outcome.content) : undefined)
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
  if (options.provider !== undefined) fauxProvider.provider = options.provider
  if (options.modelId !== undefined) fauxProvider.modelId = options.modelId
  if (protocolCapabilities !== undefined) {
    fauxProvider.getProtocolCapabilities = () => protocolCapabilities
    fauxProvider.isAdaptiveThinking = () => protocolCapabilities.thinkingMode === 'adaptive'
  }
  return fauxProvider
}

export {
  createFauxChatProvider,
  fauxError,
  fauxInvalidToolCall,
  fauxResponse,
  fauxText,
  fauxThinking,
  fauxToolCall
}
export type {
  FauxChatProvider,
  FauxChatProviderOptions,
  FauxContentPart,
  FauxErrorOptions,
  FauxInvalidToolCallPart,
  FauxProviderState,
  FauxResponseFactory,
  FauxResponseOptions,
  FauxTextPart,
  FauxThinkingPart,
  FauxToolCallPart,
  FauxTurnResponse,
  FauxTurnStep
}
