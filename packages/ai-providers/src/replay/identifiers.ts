const MAX_PROMPT_CACHE_KEY_CODE_POINTS = 64
const ANTHROPIC_MAX_TOOL_CALL_ID_LENGTH = 64
const OPENAI_RESPONSES_MAX_TOOL_CALL_ID_LENGTH = 64
const OPENAI_MAX_TOOL_CALL_ID_LENGTH = 40
const HASH_LENGTH = 8

function hashStringHex(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(HASH_LENGTH, '0')
}

function clampWithHash(value: string, original: string, maxLength: number): string {
  if (value.length <= maxLength) return value
  const prefixLength = Math.max(0, maxLength - HASH_LENGTH - 1)
  return `${value.slice(0, prefixLength)}_${hashStringHex(original)}`
}

function normalizeAnthropicToolCallId(id: string): string {
  const sanitized = id.replace(/[^a-zA-Z0-9_-]/g, '_')
  const nonEmpty = sanitized.length > 0 ? sanitized : 'tool'
  return clampWithHash(nonEmpty, id, ANTHROPIC_MAX_TOOL_CALL_ID_LENGTH)
}

function normalizeOpenAIToolCallId(id: string): string {
  const nonEmpty = id.length > 0 ? id : 'call'
  return clampWithHash(nonEmpty, id, OPENAI_MAX_TOOL_CALL_ID_LENGTH)
}

function normalizeOpenAIResponsesToolCallId(id: string): string {
  const nonEmpty = id.length > 0 ? id : 'call'
  return clampWithHash(nonEmpty, id, OPENAI_RESPONSES_MAX_TOOL_CALL_ID_LENGTH)
}

function clampPromptCacheKey(sessionId: string): string {
  const codePoints = Array.from(sessionId)
  if (codePoints.length <= MAX_PROMPT_CACHE_KEY_CODE_POINTS) return sessionId
  const prefixLength = Math.max(0, MAX_PROMPT_CACHE_KEY_CODE_POINTS - HASH_LENGTH - 1)
  return `${codePoints.slice(0, prefixLength).join('')}_${hashStringHex(sessionId)}`
}

export {
  clampPromptCacheKey,
  normalizeAnthropicToolCallId,
  normalizeOpenAIResponsesToolCallId,
  normalizeOpenAIToolCallId
}
