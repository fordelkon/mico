import type { JsonObject, JsonValue, ProviderStreamChunk } from '@mico/protocol'
import * as z from 'zod'

const ToolArgumentsSchema = z.record(z.string(), z.json())

const VALID_SINGLE_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't'])
const HEX_QUAD_PATTERN = /^[0-9a-fA-F]{4}$/

/**
 * Conservatively repairs common LLM JSON string literal glitches without
 * guessing missing syntax: escapes raw control characters (`0x00`-`0x1f`) and
 * invalid backslash escapes inside quoted string literals while preserving
 * valid JSON escapes and text outside strings.
 */
function repairJsonString(raw: string): string {
  let inString = false
  let repaired = ''

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i)
    if (!inString) {
      if (ch === '"') inString = true
      repaired += ch
      continue
    }

    if (ch === '"') {
      inString = false
      repaired += ch
      continue
    }

    if (ch === '\\') {
      if (i + 1 < raw.length) {
        const next = raw.charAt(i + 1)
        if (VALID_SINGLE_ESCAPES.has(next)) {
          repaired += `\\${next}`
          i += 1
          continue
        }
        if (next === 'u' && i + 5 < raw.length && HEX_QUAD_PATTERN.test(raw.slice(i + 2, i + 6))) {
          repaired += raw.slice(i, i + 6)
          i += 5
          continue
        }
        repaired += '\\\\'
        continue
      }
      repaired += ch
      continue
    }

    const code = raw.charCodeAt(i)
    if (code < 0x20) {
      if (ch === '\n') repaired += '\\n'
      else if (ch === '\r') repaired += '\\r'
      else if (ch === '\t') repaired += '\\t'
      else repaired += `\\u${code.toString(16).padStart(4, '0')}`
      continue
    }

    repaired += ch
  }

  return repaired
}

function parseToolArgumentsJson(argumentsJson: string): JsonObject | undefined {
  try {
    const result = ToolArgumentsSchema.safeParse(JSON.parse(argumentsJson))
    return result.success ? result.data : undefined
  } catch {
    // Retry once after conservative string-literal repair when initial JSON parsing fails.
  }

  try {
    const result = ToolArgumentsSchema.safeParse(JSON.parse(repairJsonString(argumentsJson)))
    return result.success ? result.data : undefined
  } catch {
    return undefined
  }
}

type ToolCallAssembler = {
  /** Emits tool-input-start at most once per toolCallId. */
  start: (toolCallId: string, toolName: string) => ProviderStreamChunk[]
  delta: (toolCallId: string, inputTextDelta: string) => ProviderStreamChunk[]
  /**
   * Terminal chunk for arguments received as a JSON text: available with the
   * parsed object on success, error with the raw text preserved on failure.
   */
  completeJson: (
    toolCallId: string,
    toolName: string,
    argumentsJson: string
  ) => ProviderStreamChunk[]
  /**
   * Terminal chunk for arguments received as an already-parsed JSON value:
   * available with the validated object on success, error with the raw value
   * preserved on failure.
   */
  completeValue: (toolCallId: string, toolName: string, value: JsonValue) => ProviderStreamChunk[]
}

function createToolCallAssembler(errorText: string): ToolCallAssembler {
  const started = new Set<string>()
  const start = (toolCallId: string, toolName: string): ProviderStreamChunk[] => {
    if (started.has(toolCallId)) return []
    started.add(toolCallId)
    return [{ type: 'tool-input-start', toolCallId, toolName }]
  }
  return {
    start,
    delta: (toolCallId, inputTextDelta) => [
      { type: 'tool-input-delta', toolCallId, inputTextDelta }
    ],
    completeJson: (toolCallId, toolName, argumentsJson) => {
      const parsed = parseToolArgumentsJson(argumentsJson)
      if (parsed !== undefined) {
        return [{ type: 'tool-input-available', toolCallId, toolName, input: parsed }]
      }
      return [{ type: 'tool-input-error', toolCallId, toolName, input: argumentsJson, errorText }]
    },
    completeValue: (toolCallId, toolName, value) => {
      const parsed = ToolArgumentsSchema.safeParse(value)
      if (parsed.success) {
        return [{ type: 'tool-input-available', toolCallId, toolName, input: parsed.data }]
      }
      return [{ type: 'tool-input-error', toolCallId, toolName, input: value, errorText }]
    }
  }
}

export { createToolCallAssembler }
