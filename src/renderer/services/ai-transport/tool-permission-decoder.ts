import {
  APPROVAL_GRANT_MATCHERS,
  APPROVAL_GRANT_SCOPES,
  APPROVAL_MODES,
  COMMAND_INTENTS,
  type JsonObject,
  type JsonValue,
  OS_SANDBOX_BACKENDS,
  PERMISSION_SESSION_RULE_SCOPES,
  SANDBOX_MODES,
  SANDBOX_NETWORK_POLICIES,
  TOOL_PERMISSION_STATES,
  type ToolOutputDeltaData,
  type ToolPermissionData
} from '@mico/protocol'

import { FOLLOW_UP_PREFIX } from '@shared/ipc/constants/follow-ups'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256_RE = /^[a-f0-9]{64}$/
const MAX_JSON_DEPTH = 32
const SESSION_RULE_KEYS = new Set(['scope', 'value', 'label'])
const SUGGESTED_GRANT_KEYS = new Set([
  'scope',
  'matcherKind',
  'matcherValue',
  'label',
  'schemaDigest'
])
const CONTAINMENT_KEYS = new Set([
  'backend',
  'active',
  'networkPolicy',
  'writableRoots',
  'degradedReason'
])
const SUBAGENT_ORIGIN_KEYS = new Set(['subagentRunId', 'workerId', 'role'])
const CLASSIFIER_VERDICT_KEYS = new Set(['decision', 'rationale'])
const CLASSIFIER_VERDICT_DECISIONS = ['escalate', 'deny'] as const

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

  if (record.suggestedGrant !== undefined) {
    if (!isJsonObject(record.suggestedGrant)) return undefined
    for (const key of Object.keys(record.suggestedGrant)) {
      if (!SUGGESTED_GRANT_KEYS.has(key)) return undefined
    }
    const scope = readEnum(record.suggestedGrant.scope, APPROVAL_GRANT_SCOPES)
    const matcherKind = readEnum(record.suggestedGrant.matcherKind, APPROVAL_GRANT_MATCHERS)
    const matcherValue = readString(record.suggestedGrant.matcherValue, {
      trim: true,
      min: 1,
      max: 512
    })
    const label = readString(record.suggestedGrant.label, { trim: true, min: 1, max: 160 })
    if (!scope || !matcherKind || !matcherValue || !label) return undefined
    result.suggestedGrant = { scope, matcherKind, matcherValue, label }
    if (record.suggestedGrant.schemaDigest !== undefined) {
      const schemaDigest = readString(record.suggestedGrant.schemaDigest, { pattern: SHA256_RE })
      if (!schemaDigest) return undefined
      result.suggestedGrant.schemaDigest = schemaDigest
    }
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
    if (record.mcp.schemaDigest !== undefined) {
      const schemaDigest = readString(record.mcp.schemaDigest, { pattern: SHA256_RE })
      if (!schemaDigest) return undefined
      result.mcp.schemaDigest = schemaDigest
    }
  }

  if (record.sandboxMode !== undefined) {
    const sandboxMode = readEnum(record.sandboxMode, SANDBOX_MODES)
    if (sandboxMode === undefined) return undefined
    result.sandboxMode = sandboxMode
  }

  if (record.approvalMode !== undefined) {
    const approvalMode = readEnum(record.approvalMode, APPROVAL_MODES)
    if (approvalMode === undefined) return undefined
    result.approvalMode = approvalMode
  }

  if (record.containment !== undefined) {
    if (!isJsonObject(record.containment)) return undefined
    for (const key of Object.keys(record.containment)) {
      if (!CONTAINMENT_KEYS.has(key)) return undefined
    }
    const backend = readEnum(record.containment.backend, OS_SANDBOX_BACKENDS)
    const active = record.containment.active
    const networkPolicy = readEnum(record.containment.networkPolicy, SANDBOX_NETWORK_POLICIES)
    if (!backend || (active !== true && active !== false) || !networkPolicy) return undefined
    result.containment = { backend, active, networkPolicy }
    if (record.containment.writableRoots !== undefined) {
      if (
        !Array.isArray(record.containment.writableRoots) ||
        record.containment.writableRoots.length > 64
      ) {
        return undefined
      }
      const writableRoots: string[] = []
      for (const entry of record.containment.writableRoots) {
        const root = readString(entry, { min: 1, max: 1024 })
        if (!root) return undefined
        writableRoots.push(root)
      }
      result.containment.writableRoots = writableRoots
    }
    if (record.containment.degradedReason !== undefined) {
      const degradedReason = readString(record.containment.degradedReason, {
        trim: true,
        min: 1,
        max: 512
      })
      if (!degradedReason) return undefined
      result.containment.degradedReason = degradedReason
    }
  }

  if (record.sourceSubagent !== undefined) {
    if (!isJsonObject(record.sourceSubagent)) return undefined
    for (const key of Object.keys(record.sourceSubagent)) {
      if (!SUBAGENT_ORIGIN_KEYS.has(key)) return undefined
    }
    const subagentRunId = readString(record.sourceSubagent.subagentRunId, {
      trim: true,
      min: 1,
      max: 128
    })
    const workerId = readString(record.sourceSubagent.workerId, { trim: true, min: 1, max: 128 })
    const role = readString(record.sourceSubagent.role, { trim: true, min: 1, max: 64 })
    if (!subagentRunId || !workerId || !role) return undefined
    result.sourceSubagent = { subagentRunId, workerId, role }
  }

  if (record.classifierVerdict !== undefined) {
    if (!isJsonObject(record.classifierVerdict)) return undefined
    for (const key of Object.keys(record.classifierVerdict)) {
      if (!CLASSIFIER_VERDICT_KEYS.has(key)) return undefined
    }
    const decision = readEnum(record.classifierVerdict.decision, CLASSIFIER_VERDICT_DECISIONS)
    if (!decision) return undefined
    result.classifierVerdict = { decision }
    if (record.classifierVerdict.rationale !== undefined) {
      const rationale = readString(record.classifierVerdict.rationale, {
        trim: true,
        min: 1,
        max: 1000
      })
      if (!rationale) return undefined
      result.classifierVerdict.rationale = rationale
    }
  }

  return result
}

const TOOL_OUTPUT_STREAMS = ['preview', 'stderr', 'stdout'] as const

/** Validates a streamed `data-tool-output-delta` payload into `ToolOutputDeltaData`. */
function decodeToolOutputDeltaData<T>(raw: T): ToolOutputDeltaData | undefined {
  const record = decodeJsonValue(raw)
  if (!isJsonObject(record)) return undefined
  const toolCallId = readString(record.toolCallId, { min: 1 })
  const toolName = readString(record.toolName, { min: 1 })
  const stream = readEnum(record.stream, TOOL_OUTPUT_STREAMS)
  const delta = readString(record.delta)
  if (!toolCallId || !toolName || !stream || delta === undefined) return undefined
  const parentToolCallId =
    record.parentToolCallId !== undefined
      ? readString(record.parentToolCallId, { min: 1 })
      : undefined
  if (record.parentToolCallId !== undefined && !parentToolCallId) return undefined
  return parentToolCallId
    ? { toolCallId, toolName, stream, delta, parentToolCallId }
    : { toolCallId, toolName, stream, delta }
}

export { decodeToolOutputDeltaData, decodeToolPermissionData, FOLLOW_UP_PREFIX, parseFollowUpId }
