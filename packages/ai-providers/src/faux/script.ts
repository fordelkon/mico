import type { JsonObject, ModelReasoningCapabilities } from '@mico/protocol'
import type { ProviderError } from '../contracts/errors'
import type { ChatProvider, ChatProviderStreamInput } from '../contracts/provider'
import type { ProviderContinuation, ProviderFinishReason, ProviderUsage } from '../contracts/stream'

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
}

interface FauxChatProvider extends ChatProvider {
  setResponses: (steps: readonly FauxTurnStep[]) => void
  appendResponses: (steps: readonly FauxTurnStep[]) => void
  getState: () => FauxProviderState
  reset: () => void
}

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
export { fauxError, fauxInvalidToolCall, fauxResponse, fauxText, fauxThinking, fauxToolCall }
