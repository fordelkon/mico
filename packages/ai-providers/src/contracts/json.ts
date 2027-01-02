import type { JsonObject, JsonValue } from '@mico/protocol'

const FNV1A_32_OFFSET_BASIS = 0x811c9dc5
const FNV1A_32_PRIME = 0x01000193
const FNV1A_32_HEX_LENGTH = 8

function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && Object.getPrototypeOf(value) === Object.prototype
}

/**
 * Parses a JSON string as a plain object, returning `{}` when the input is
 * malformed JSON or decodes to a non-object value (`null`, array, primitive).
 */
function safeParseJsonObject(raw: string): JsonObject {
  try {
    const parsed: JsonValue = JSON.parse(raw)
    return isJsonObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Computes a deterministic 32-bit FNV-1a hash as an 8-character lowercase hex string. */
function fnv1a32Hex(value: string): string {
  let hash = FNV1A_32_OFFSET_BASIS
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, FNV1A_32_PRIME)
  }
  return (hash >>> 0).toString(16).padStart(FNV1A_32_HEX_LENGTH, '0')
}

export { fnv1a32Hex, safeParseJsonObject }
