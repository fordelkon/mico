import { fnv1a32Hex } from '../contracts/json'

const ANTHROPIC_MAX_TOOL_CALL_ID_LENGTH = 64
const OPENAI_RESPONSES_MAX_TOOL_CALL_ID_LENGTH = 64
const OPENAI_MAX_TOOL_CALL_ID_LENGTH = 40
const HASH_LENGTH = 8

function clampWithHash(value: string, original: string, maxLength: number): string {
  if (value.length <= maxLength) return value
  const prefixLength = Math.max(0, maxLength - HASH_LENGTH - 1)
  return `${value.slice(0, prefixLength)}_${fnv1a32Hex(original)}`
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

export {
  normalizeAnthropicToolCallId,
  normalizeOpenAIResponsesToolCallId,
  normalizeOpenAIToolCallId
}
