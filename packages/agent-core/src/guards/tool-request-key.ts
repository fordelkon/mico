import type { JsonObject, JsonValue } from '@mico/ai-providers'

function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && !Array.isArray(value) && Object(value) === value
}

/** Serialize a JSON value deterministically regardless of object key order. */
function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  if (!isJsonObject(value)) {
    return JSON.stringify(value)
  }
  const keys = Object.keys(value).sort()
  const entries: string[] = []
  for (const key of keys) {
    const entryValue = value[key]
    if (entryValue === undefined) continue
    entries.push(`${JSON.stringify(key)}:${stableStringify(entryValue)}`)
  }
  return `{${entries.join(',')}}`
}

/** Compare the requested operation independently of the provider's call ID and object key order. */
function toolRequestKey(toolName: string, input: JsonObject | null): string {
  return `[${JSON.stringify(toolName)},${stableStringify(input)}]`
}

export { stableStringify, toolRequestKey }
