import {
  COMMAND_INTENTS,
  type JsonObject,
  type JsonValue,
  PERMISSION_SESSION_RULE_SCOPES,
  TOOL_PERMISSION_STATES,
  type ToolPermissionData
} from '@mico/protocol'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_JSON_DEPTH = 32
const FOLLOW_UP_PREFIX = 'follow-up:'
const SESSION_RULE_KEYS = new Set(['scope', 'value', 'label'])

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

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== undefined && value !== null && !Array.isArray(value) && isPlainObjectTag(value)
}

function isJsonString(value: JsonValue | undefined): value is string {
  return value !== undefined && isStringTag(value)
}

function readString(
  value: JsonValue | undefined,
  opts?: { min?: number; max?: number; trim?: boolean; pattern?: RegExp }
): string | undefined {
  if (!isJsonString(value)) return undefined
  const text = opts?.trim ? value.trim() : value
  if (opts?.min !== undefined && text.length < opts.min) return undefined
  if (opts?.max !== undefined && text.length > opts.max) return undefined
  if (opts?.pattern && !opts.pattern.test(text)) return undefined
  return text
}

function readEnum<const T extends readonly string[]>(
  value: JsonValue | undefined,
  allowed: T
): T[number] | undefined {
  const text = readString(value)
  if (text === undefined) return undefined
  for (const candidate of allowed) {
    if (text === candidate) return candidate
  }
  return undefined
}

/** Parses and validates a follow-up request identifier (trimmed, 1..64 characters). */
function parseFollowUpId<T>(raw: T): string {
  const decoded = decodeJsonValue(raw)
  const id = readString(decoded, { trim: true, min: 1, max: 64 })
  if (id === undefined) {
    throw new Error('Invalid follow-up identifier.')
  }
  return id
}

/** Validates a streamed `data-tool-permission` payload into `ToolPermissionData`. */
function decodeToolPermissionData<T>(raw: T): ToolPermissionData | undefined {
  const record = decodeJsonValue(raw)
  if (!isJsonObject(record)) return undefined

  const approvalId = readString(record.approvalId, { pattern: UUID_RE })
  const toolCallId = readString(record.toolCallId, { min: 1 })
  const toolName = readString(record.toolName, { min: 1 })
  const cwd = readString(record.cwd, { min: 1 })
  const reason = readString(record.reason, { min: 1 })
  const state = readEnum(record.state, TOOL_PERMISSION_STATES)
  if (!approvalId || !toolCallId || !toolName || !cwd || !reason || !state) return undefined
  if (!isJsonObject(record.input)) return undefined

  const result: ToolPermissionData = {
    approvalId,
    toolCallId,
    toolName,
    cwd,
    reason,
    input: record.input,
    state
  }

  if (record.intent !== undefined) {
    const intent = readEnum(record.intent, COMMAND_INTENTS)
    if (intent === undefined) return undefined
    result.intent = intent
  }

  if (record.suggestedSessionRule !== undefined) {
    if (!isJsonObject(record.suggestedSessionRule)) return undefined
    for (const key of Object.keys(record.suggestedSessionRule)) {
      if (!SESSION_RULE_KEYS.has(key)) return undefined
    }
    const scope = readEnum(record.suggestedSessionRule.scope, PERMISSION_SESSION_RULE_SCOPES)
    const value = readString(record.suggestedSessionRule.value, { trim: true, min: 1, max: 512 })
    const label = readString(record.suggestedSessionRule.label, { trim: true, min: 1, max: 160 })
    if (!scope || !value || !label) return undefined
    result.suggestedSessionRule = { scope, value, label }
  }

  if (record.allowEditInput !== undefined) {
    if (record.allowEditInput !== true && record.allowEditInput !== false) return undefined
    result.allowEditInput = record.allowEditInput
  }

  if (record.mcp !== undefined) {
    if (!isJsonObject(record.mcp)) return undefined
    const serverId = readString(record.mcp.serverId, { pattern: UUID_RE })
    const serverName = readString(record.mcp.serverName, { min: 1, max: 128 })
    const target = readString(record.mcp.target, { min: 1, max: 4096 })
    if (!serverId || !serverName || !target) return undefined
    result.mcp = { serverId, serverName, target }
  }

  return result
}

export { decodeToolPermissionData, FOLLOW_UP_PREFIX, parseFollowUpId }
