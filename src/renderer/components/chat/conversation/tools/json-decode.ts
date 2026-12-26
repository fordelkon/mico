import type { JsonObject, JsonValue } from '@mico/protocol'

const MAX_JSON_DEPTH = 32
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isStringTag<T>(value: T): boolean {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isNumberTag<T>(value: T): boolean {
  return Object.prototype.toString.call(value) === '[object Number]'
}

function isPlainObjectTag<T>(value: T): boolean {
  if (Object.prototype.toString.call(value) !== '[object Object]') return false
  const proto: null | Record<string, JsonValue> = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Decodes an untyped external payload (e.g., AI SDK tool inputs/outputs or JSON.parse output)
 * into a concrete `@mico/protocol` `JsonValue`, rejecting non-JSON values and excessive nesting.
 */
function decodeJsonValue<T>(raw: T, depth = 0): JsonValue | undefined {
  if (depth > MAX_JSON_DEPTH) return undefined
  if (raw === null) return null
  if (raw === true) return true
  if (raw === false) return false
  if (isStringTag(raw)) return String(raw)
  if (isNumberTag(raw)) {
    const num = Number(raw)
    return Number.isFinite(num) ? num : undefined
  }
  if (Array.isArray(raw)) {
    // SAFETY: `Array.isArray(raw)` confirmed `raw` is an array; every element is recursively decoded below.
    const rawItems = raw as readonly JsonValue[]
    const items: JsonValue[] = []
    for (const entry of rawItems) {
      const decoded = decodeJsonValue(entry, depth + 1)
      if (decoded === undefined) return undefined
      items.push(decoded)
    }
    return items
  }
  if (isPlainObjectTag(raw)) {
    // SAFETY: `isPlainObjectTag(raw)` confirmed `raw` is a plain object; every own value is recursively decoded below.
    const rawRecord = raw as Record<string, JsonValue>
    const result: JsonObject = {}
    for (const [key, entry] of Object.entries(rawRecord)) {
      if (entry === undefined) continue
      const decoded = decodeJsonValue(entry, depth + 1)
      if (decoded === undefined) return undefined
      result[key] = decoded
    }
    return result
  }
  return undefined
}

function decodeJsonObject<T>(raw: T): JsonObject | undefined {
  const decoded = decodeJsonValue(raw)
  return isJsonObject(decoded) ? decoded : undefined
}

function parseJsonText(raw: string): JsonValue | undefined {
  try {
    return decodeJsonValue(JSON.parse(raw))
  } catch {
    return undefined
  }
}

function isJsonString(value: JsonValue | undefined): value is string {
  return value !== undefined && isStringTag(value)
}

function isJsonNumber(value: JsonValue | undefined): value is number {
  return value !== undefined && isNumberTag(value) && Number.isFinite(Number(value))
}

function isJsonBoolean(value: JsonValue | undefined): value is boolean {
  return value === true || value === false
}

function isJsonArray(value: JsonValue | undefined): value is JsonValue[] {
  return Array.isArray(value)
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== undefined && value !== null && !Array.isArray(value) && isPlainObjectTag(value)
}

type StringConstraints = {
  readonly min?: number
  readonly max?: number
  readonly trim?: boolean
  readonly pattern?: RegExp
}

function readString(
  value: JsonValue | undefined,
  constraints?: StringConstraints
): string | undefined {
  if (!isJsonString(value)) return undefined
  const normalized = constraints?.trim ? value.trim() : value
  if (constraints?.min !== undefined && normalized.length < constraints.min) return undefined
  if (constraints?.max !== undefined && normalized.length > constraints.max) return undefined
  if (constraints?.pattern && !constraints.pattern.test(normalized)) return undefined
  return normalized
}

function readUuid(value: JsonValue | undefined): string | undefined {
  return readString(value, { pattern: UUID_RE })
}

function readBoolean(value: JsonValue | undefined): boolean | undefined {
  return isJsonBoolean(value) ? value : undefined
}

type NumberConstraints = {
  readonly min?: number
  readonly max?: number
}

function readInt(
  value: JsonValue | undefined,
  constraints?: NumberConstraints
): number | undefined {
  if (!isJsonNumber(value) || !Number.isInteger(value)) return undefined
  if (constraints?.min !== undefined && value < constraints.min) return undefined
  if (constraints?.max !== undefined && value > constraints.max) return undefined
  return value
}

function readFiniteNumber(
  value: JsonValue | undefined,
  constraints?: NumberConstraints
): number | undefined {
  if (!isJsonNumber(value)) return undefined
  if (constraints?.min !== undefined && value < constraints.min) return undefined
  if (constraints?.max !== undefined && value > constraints.max) return undefined
  return value
}

function readEnum<const T extends readonly string[]>(
  value: JsonValue | undefined,
  allowed: T
): T[number] | undefined {
  if (!isJsonString(value)) return undefined
  for (const candidate of allowed) {
    if (value === candidate) return candidate
  }
  return undefined
}

type StringArrayConstraints = StringConstraints & {
  readonly minItems?: number
  readonly maxItems?: number
}

function readStringArray(
  value: JsonValue | undefined,
  constraints?: StringArrayConstraints
): string[] | undefined {
  if (!isJsonArray(value)) return undefined
  if (constraints?.minItems !== undefined && value.length < constraints.minItems) return undefined
  if (constraints?.maxItems !== undefined && value.length > constraints.maxItems) return undefined
  const result: string[] = []
  for (const item of value) {
    const text = readString(item, constraints)
    if (text === undefined) return undefined
    result.push(text)
  }
  return result
}

function hasOnlyKeys(record: JsonObject, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false
  }
  return true
}

/** Extracts text output from a raw tool output (string or `{ output | stdout | content | text }`). */
function decodeToolOutputText<T>(raw: T): string | undefined {
  const value = decodeJsonValue(raw)
  if (value === undefined) return undefined
  if (isJsonString(value)) return value
  if (!isJsonObject(value)) return undefined
  if (isJsonString(value.output)) return value.output
  if (isJsonString(value.stdout)) return value.stdout
  if (isJsonString(value.content)) return value.content
  if (isJsonString(value.text)) return value.text
  return undefined
}

export {
  decodeJsonObject,
  decodeJsonValue,
  decodeToolOutputText,
  hasOnlyKeys,
  isJsonArray,
  isJsonBoolean,
  isJsonNumber,
  isJsonObject,
  isJsonString,
  parseJsonText,
  readBoolean,
  readEnum,
  readFiniteNumber,
  readInt,
  readString,
  readStringArray,
  readUuid
}
