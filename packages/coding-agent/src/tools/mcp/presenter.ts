import type { JsonObject, JsonValue } from '@mico/ai-providers'
import { type McpCallResult, sliceUtf16Safe, sliceUtf8Start } from '@mico/protocol'
import { OBSERVATION_HANDLE_HEX_RE } from '../../context/observations/handle-codec'
import { redactSecrets } from '../../governance/security/secret-redactor'
import type { McpToolCallResult } from '../../ports/mcp'
import { isJsonObject, JsonValueSchema, parseStructuredJson } from '../output/structured-json'
import { applyJsonFieldProjection, MAX_JSON_TRAVERSAL_DEPTH } from './projection'

const MAX_MCP_OUTPUT_BYTES = 32 * 1024
const MCP_SPILL_HINT =
  'Full redacted output stored; call ReadToolResult with this handle to inspect omitted sections.'
const MAX_MCP_INLINE_BYTES = 12 * 1024
const MAX_MCP_STRUCTURED_DATA_BYTES = 1024 * 1024

type McpPresenterOptions = {
  readonly maxInlineBytes?: number
}

type McpPresentedOutput = {
  readonly text: string
  readonly isTruncated: boolean
  readonly redactedSecrets: number
  readonly strippedEmptyFields: number
}

type McpSpillObservationHook = (
  text: string,
  meta: { readonly toolName: string; readonly serverName: string }
) => string | undefined

type EmptyFieldStripResult = {
  readonly text: string
  readonly strippedEmptyFields: number
}

function isEmptyJsonFieldValue(value: JsonValue): boolean {
  if (value === null || value === '') return true
  if (Array.isArray(value)) return value.length === 0
  if (isJsonObject(value)) return Object.keys(value).length === 0
  return false
}

function pruneEmptyFields(
  value: JsonValue,
  depth: number,
  counter: { stripped: number }
): JsonValue {
  if (depth >= MAX_JSON_TRAVERSAL_DEPTH) return value
  if (Array.isArray(value)) {
    return value.map((item) => pruneEmptyFields(item, depth + 1, counter))
  }
  if (!isJsonObject(value)) return value
  const pruned: JsonObject = {}
  for (const [key, entryValue] of Object.entries(value)) {
    const nextValue = pruneEmptyFields(entryValue, depth + 1, counter)
    if (isEmptyJsonFieldValue(nextValue)) {
      counter.stripped += 1
      continue
    }
    pruned[key] = nextValue
  }
  return pruned
}

function stripEmptyJsonFields(rawText: string): EmptyFieldStripResult {
  const structured = parseStructuredJson(rawText)
  if (structured === null) return { text: rawText, strippedEmptyFields: 0 }
  const counter = { stripped: 0 }
  const pruned = pruneEmptyFields(structured, 0, counter)
  if (counter.stripped === 0) return { text: rawText, strippedEmptyFields: 0 }
  const compacted = JSON.stringify(pruned)
  if (Buffer.byteLength(compacted) >= Buffer.byteLength(rawText)) {
    return { text: rawText, strippedEmptyFields: 0 }
  }
  return { text: compacted, strippedEmptyFields: counter.stripped }
}

function findMaxArrayLength(value: JsonValue, depth: number): number {
  if (depth >= MAX_JSON_TRAVERSAL_DEPTH) return 0
  if (Array.isArray(value)) {
    let maxLen = value.length
    for (const item of value) {
      const nested = findMaxArrayLength(item, depth + 1)
      if (nested > maxLen) maxLen = nested
    }
    return maxLen
  }
  if (!isJsonObject(value)) return 0
  let maxLen = 0
  for (const child of Object.values(value)) {
    const nested = findMaxArrayLength(child, depth + 1)
    if (nested > maxLen) maxLen = nested
  }
  return maxLen
}

function capArraysInJson(value: JsonValue, maxKept: number, depth: number): JsonValue {
  if (depth >= MAX_JSON_TRAVERSAL_DEPTH) return value
  if (Array.isArray(value)) {
    // Both size candidates share the same compacted children. Rewalking the
    // retained ends at each level multiplies work for deeply nested arrays.
    const compacted = value.map((item) => capArraysInJson(item, maxKept, depth + 1))
    if (value.length > maxKept && value.length > 1) {
      const headCount = Math.ceil(maxKept / 2)
      const tailCount = Math.floor(maxKept / 2)
      const omittedItems = value.length - headCount - tailCount
      const marker: JsonObject = {
        _truncated: true,
        omittedItems,
        totalItems: value.length
      }
      const truncated: JsonValue[] = [
        ...compacted.slice(0, headCount),
        marker,
        ...compacted.slice(compacted.length - tailCount)
      ]
      if (
        Buffer.byteLength(JSON.stringify(truncated)) < Buffer.byteLength(JSON.stringify(compacted))
      ) {
        return truncated
      }
    }
    return compacted
  }
  if (!isJsonObject(value)) return value
  const next: JsonObject = {}
  for (const [key, child] of Object.entries(value)) {
    next[key] = capArraysInJson(child, maxKept, depth + 1)
  }
  return next
}

function truncateStructuredJsonArrays(
  structured: JsonObject | JsonValue[],
  maxInlineBytes: number
): string | null {
  const maxLen = findMaxArrayLength(structured, 0)
  if (maxLen <= 1) return null
  const minCandidate = JSON.stringify(capArraysInJson(structured, 1, 0))
  if (Buffer.byteLength(minCandidate) > maxInlineBytes) return null
  let low = 1
  let high = maxLen
  let best = minCandidate
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = JSON.stringify(capArraysInJson(structured, mid, 0))
    if (Buffer.byteLength(candidate) <= maxInlineBytes) {
      low = mid
      best = candidate
    } else {
      high = mid
    }
  }
  return best
}

/** Remove empty metadata and redact secrets before fitting the inline preview to its UTF-8 budget. */
function presentMcpCallOutput(rawText: string, options?: McpPresenterOptions): McpPresentedOutput {
  const maxInlineBytes = Math.max(1, Math.trunc(options?.maxInlineBytes ?? MAX_MCP_INLINE_BYTES))
  const stripped = stripEmptyJsonFields(rawText)
  const redacted = redactSecrets(stripped.text)
  const safeText = redacted.text.toWellFormed()
  const counts = {
    redactedSecrets: redacted.redactedCount,
    strippedEmptyFields: stripped.strippedEmptyFields
  }
  if (Buffer.byteLength(safeText) <= maxInlineBytes) {
    return { text: safeText, isTruncated: false, ...counts }
  }

  const structured = parseStructuredJson(safeText)
  const compacted = structured && truncateStructuredJsonArrays(structured, maxInlineBytes)
  return {
    text: compacted?.toWellFormed() ?? sliceUtf8Start(safeText, maxInlineBytes),
    isTruncated: true,
    ...counts
  }
}

type McpStructuredCallResult = {
  readonly output: string
  readonly structuredContent: JsonObject
}

function readMcpData(
  result: McpToolCallResult,
  projectedText: string,
  extract?: readonly string[]
): JsonValue | undefined {
  const { structuredJson } = result
  // Text-only tools historically expose objects and arrays. Never infer data from a
  // compacted preview or promote a plain text response like "123" to a number.
  if (structuredJson === undefined) {
    if (Buffer.byteLength(projectedText) > MAX_MCP_STRUCTURED_DATA_BYTES) return undefined
    return parseStructuredJson(projectedText) ?? undefined
  }
  if (Buffer.byteLength(structuredJson) > MAX_MCP_STRUCTURED_DATA_BYTES) return undefined
  let json = projectedText
  if (structuredJson !== result.text) {
    const safeJson = redactSecrets(structuredJson).text
    json = extract?.length ? applyJsonFieldProjection(safeJson, extract).text : safeJson
  }
  if (Buffer.byteLength(json) > MAX_MCP_STRUCTURED_DATA_BYTES) return undefined
  try {
    // Explicit MCP structured output can be any JSON value, including null.
    const parsed = JsonValueSchema.safeParse(JSON.parse(json))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function presentMcpToolResult(
  serverName: string,
  toolName: string,
  result: McpToolCallResult,
  maxInlineBytes: number,
  extract?: readonly string[],
  onSpillObservation?: McpSpillObservationHook
): McpStructuredCallResult {
  // Always redact secrets BEFORE field projection or spilling so leaked tokens never leave the firewall.
  const preRedacted = redactSecrets(result.text)
  const projected =
    extract && extract.length > 0
      ? applyJsonFieldProjection(preRedacted.text, extract)
      : { text: preRedacted.text, extractedPaths: [] }
  const presented = presentMcpCallOutput(projected.text, { maxInlineBytes })
  const totalRedactedSecrets = preRedacted.redactedCount + presented.redactedSecrets
  const { text } = presented

  function spillRedactedText(): string | undefined {
    const handle = onSpillObservation?.(preRedacted.text.toWellFormed(), { toolName, serverName })
    return handle && OBSERVATION_HANDLE_HEX_RE.test(handle) ? handle : undefined
  }

  let spillHandle = presented.isTruncated ? spillRedactedText() : undefined
  const data = readMcpData(result, projected.text, extract)

  const buildEnvelope = (end: number): McpCallResult => {
    const isTruncated = presented.isTruncated || end < text.length
    const envelope: McpCallResult = {
      serverName,
      text: sliceUtf16Safe(text, end),
      isTruncated
    }
    if (totalRedactedSecrets > 0) envelope.redactedSecrets = totalRedactedSecrets
    if (projected.extractedPaths.length > 0) envelope.extractedPaths = projected.extractedPaths
    if (isTruncated && spillHandle) {
      envelope.handle = spillHandle
      envelope.spillHint = MCP_SPILL_HINT
    }
    return envelope
  }

  // Limit the serialized envelope including JSON escaping. Keep the full data separate.
  let low = 0
  let high = Math.min(text.length, MAX_MCP_OUTPUT_BYTES)
  let envelope = buildEnvelope(high)
  let output = JSON.stringify(envelope)
  if (Buffer.byteLength(output) > MAX_MCP_OUTPUT_BYTES) {
    if (!spillHandle) spillHandle = spillRedactedText()
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2)
      if (Buffer.byteLength(JSON.stringify(buildEnvelope(mid))) <= MAX_MCP_OUTPUT_BYTES) low = mid
      else high = mid
    }
    envelope = buildEnvelope(low)
    output = JSON.stringify(envelope)
  }
  return { output, structuredContent: data === undefined ? envelope : { ...envelope, data } }
}

export {
  MAX_MCP_INLINE_BYTES,
  MAX_MCP_OUTPUT_BYTES,
  presentMcpCallOutput,
  presentMcpToolResult,
  type McpPresentedOutput,
  type McpPresenterOptions,
  type McpSpillObservationHook
}
