import type { ChatProviderStreamInput } from '../contracts/provider'
import type { ProviderUsage } from '../contracts/stream'
import type { FauxContentPart } from './script'

const DEFAULT_CACHE_SESSION_KEY = '__default__'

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

function computeSimulatedUsage(
  promptCache: Map<string, string>,
  input: ChatProviderStreamInput,
  content: readonly FauxContentPart[]
): ProviderUsage {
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

export {
  commonPrefixLength,
  computeSimulatedUsage,
  estimateOutputTokens,
  estimateTokensFromLength,
  serializePrompt
}
