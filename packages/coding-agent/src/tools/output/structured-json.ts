import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

const JsonValueSchema = z.json()

function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && !Array.isArray(value) && Object(value) === value
}

function parseStructuredJson(text: string): JsonObject | JsonValue[] | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null
  try {
    const parsed = JsonValueSchema.safeParse(JSON.parse(trimmed))
    if (!parsed.success) return null
    const value = parsed.data
    if (Array.isArray(value) || isJsonObject(value)) return value
    return null
  } catch {
    return null
  }
}

export { isJsonObject, JsonValueSchema, parseStructuredJson }
