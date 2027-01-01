import * as z from 'zod'

import type {
  ChatProviderAssistantMessage,
  ChatProviderMessage,
  ChatProviderReasoningPart,
  DiscoverableProviderId,
  JsonObject,
  ProviderContinuation
} from '../provider/contracts'

type TransformMessagesOptions = {
  targetProvider: DiscoverableProviderId
  targetModelId: string
  normalizeToolCallId?: (id: string) => string
}

const JsonObjectSchema = z.record(z.string(), z.json())

function safeParseJsonObject(raw: string): JsonObject {
  try {
    const parsed = JsonObjectSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : {}
  } catch {
    return {}
  }
}

type ModelMatchTarget = {
  readonly targetProvider: DiscoverableProviderId
  readonly targetModelId?: string
}

function isSameModel(message: ChatProviderAssistantMessage, options: ModelMatchTarget): boolean {
  if (message.provider !== undefined && message.provider !== options.targetProvider) return false
  if (
    options.targetModelId !== undefined &&
    message.modelId !== undefined &&
    message.modelId !== options.targetModelId
  )
    return false
  if (message.replay !== undefined && message.replay.provider !== options.targetProvider)
    return false
  return true
}

function cloneContinuation(replay: ProviderContinuation): ProviderContinuation {
  if (replay.provider === 'anthropic-compatible') {
    return {
      provider: 'anthropic-compatible',
      reasoningSignatures: { ...replay.reasoningSignatures }
    }
  }
  return { ...replay }
}

function cloneReasoningPart(part: ChatProviderReasoningPart): ChatProviderReasoningPart {
  const cloned: ChatProviderReasoningPart = { type: 'reasoning', text: part.text }
  if (part.redacted !== undefined) cloned.redacted = part.redacted
  if (part.signature !== undefined) cloned.signature = part.signature
  if (part.providerMetadata !== undefined) cloned.providerMetadata = part.providerMetadata
  return cloned
}

function resolveUniqueToolCallId(
  rawId: string,
  normalizeToolCallId: (id: string) => string,
  claimedByRawId: Map<string, string>,
  idMap: Map<string, string>
): string {
  const existing = idMap.get(rawId)
  if (existing !== undefined) return existing

  const candidate = normalizeToolCallId(rawId)
  let unique = candidate
  let counter = 2
  while (claimedByRawId.has(unique) && claimedByRawId.get(unique) !== rawId) {
    const suffix = `_${counter}`
    const normalizedAppended = normalizeToolCallId(`${candidate}${suffix}`)
    if (normalizedAppended !== candidate) {
      unique = normalizedAppended
    } else {
      const headLength = Math.max(0, candidate.length - suffix.length)
      unique = `${candidate.slice(0, headLength)}${suffix}`
    }
    counter += 1
  }

  claimedByRawId.set(unique, rawId)
  if (unique !== rawId) idMap.set(rawId, unique)
  return unique
}

function transformMessages(
  messages: readonly ChatProviderMessage[],
  options: TransformMessagesOptions
): ChatProviderMessage[] {
  const claimedByRawId = new Map<string, string>()
  const idMap = new Map<string, string>()
  const pass1: ChatProviderMessage[] = []

  // Pass 1: cross-provider/model provenance hygiene and deterministic tool-call ID normalization.
  for (const message of messages) {
    if (message.role === 'assistant') {
      const sameModel = isSameModel(message, options)
      const nextParts: ChatProviderAssistantMessage['parts'] = []
      for (const part of message.parts) {
        if (part.type === 'reasoning') {
          if (sameModel) nextParts.push(cloneReasoningPart(part))
          continue
        }
        if (part.type === 'text') {
          nextParts.push({ type: 'text', text: part.text })
          continue
        }
        const nextId = options.normalizeToolCallId
          ? resolveUniqueToolCallId(
              part.toolCallId,
              options.normalizeToolCallId,
              claimedByRawId,
              idMap
            )
          : part.toolCallId
        nextParts.push({
          type: 'tool-call',
          toolCallId: nextId,
          toolName: part.toolName,
          argumentsJson: part.argumentsJson
        })
      }
      if (message.parts.length > 0 && nextParts.length === 0) continue

      const nextAssistant: ChatProviderAssistantMessage = {
        role: 'assistant',
        parts: nextParts
      }
      if (message.provider !== undefined) nextAssistant.provider = message.provider
      if (message.modelId !== undefined) nextAssistant.modelId = message.modelId
      if (sameModel && message.providerMetadata !== undefined)
        nextAssistant.providerMetadata = message.providerMetadata
      if (sameModel && message.replay !== undefined)
        nextAssistant.replay = cloneContinuation(message.replay)
      pass1.push(nextAssistant)
      continue
    }

    if (message.role === 'tool') {
      const nextParts = message.parts.map((part) => {
        const mappedId =
          idMap.get(part.toolCallId) ??
          (options.normalizeToolCallId
            ? options.normalizeToolCallId(part.toolCallId)
            : part.toolCallId)
        return {
          type: 'tool-result' as const,
          toolCallId: mappedId,
          toolName: part.toolName,
          output: part.output,
          isError: part.isError
        }
      })
      const nextTool: Extract<ChatProviderMessage, { role: 'tool' }> = {
        role: 'tool',
        parts: nextParts
      }
      if (message.providerMetadata !== undefined)
        nextTool.providerMetadata = message.providerMetadata
      pass1.push(nextTool)
      continue
    }

    const nextParts = message.parts.map((part) =>
      part.type === 'text' ? { type: 'text' as const, text: part.text } : cloneReasoningPart(part)
    )
    const nextMessage: Extract<ChatProviderMessage, { role: 'system' | 'user' }> = {
      role: message.role,
      parts: nextParts
    }
    if (message.providerMetadata !== undefined)
      nextMessage.providerMetadata = message.providerMetadata
    pass1.push(nextMessage)
  }

  // Pass 2: close orphan tool calls with synthetic error results and keep system messages from splitting tool pairs.
  const output: ChatProviderMessage[] = []
  const pendingToolCalls = new Map<string, { toolCallId: string; toolName: string }>()
  const deferredSystemMessages: ChatProviderMessage[] = []

  const flushPendingOrphans = (): void => {
    if (pendingToolCalls.size > 0) {
      output.push({
        role: 'tool',
        parts: Array.from(pendingToolCalls.values(), ({ toolCallId, toolName }) => ({
          type: 'tool-result' as const,
          toolCallId,
          toolName,
          output: 'No result provided.',
          isError: true
        }))
      })
      pendingToolCalls.clear()
    }
    if (deferredSystemMessages.length > 0) {
      output.push(...deferredSystemMessages)
      deferredSystemMessages.length = 0
    }
  }

  for (const message of pass1) {
    if (message.role === 'system') {
      if (pendingToolCalls.size > 0) {
        deferredSystemMessages.push(message)
      } else {
        output.push(message)
      }
      continue
    }
    if (message.role === 'tool') {
      const matchedParts = message.parts.filter((part) => pendingToolCalls.delete(part.toolCallId))
      if (matchedParts.length > 0) {
        const nextTool: Extract<ChatProviderMessage, { role: 'tool' }> = {
          role: 'tool',
          parts: matchedParts
        }
        if (message.providerMetadata !== undefined) {
          nextTool.providerMetadata = message.providerMetadata
        }
        output.push(nextTool)
      }
      if (pendingToolCalls.size === 0 && deferredSystemMessages.length > 0) {
        output.push(...deferredSystemMessages)
        deferredSystemMessages.length = 0
      }
      continue
    }
    if (message.role === 'user') {
      flushPendingOrphans()
      output.push(message)
      continue
    }
    flushPendingOrphans()
    output.push(message)
    for (const part of message.parts) {
      if (part.type === 'tool-call') {
        pendingToolCalls.set(part.toolCallId, {
          toolCallId: part.toolCallId,
          toolName: part.toolName
        })
      }
    }
  }

  flushPendingOrphans()
  return output
}

export type { ModelMatchTarget, TransformMessagesOptions }
export { isSameModel, safeParseJsonObject, transformMessages }
