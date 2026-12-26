import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

/**
 * Deterministic structured JSON observation crusher inspired by Headroom's SmartCrusher.
 *
 * Why this exists: plain head/tail byte slicing breaks JSON syntax (unclosed strings,
 * broken braces, dropped keys/tail summaries), forcing the model either to guess schema
 * fields or spend another round-trip calling `ReadToolResult`. By crushing valid JSON
 * objects and arrays structurally — preserving object keys, scalar flags/numbers,
 * high-entropy short identifiers (UUIDs, hashes, paths, error codes), and array
 * boundary samples (first 3 + last 1) — the model keeps full structural visibility in
 * sub-millisecond pure CPU time with zero LLM overhead.
 */

const SMART_CRUSHER_MIN_BUDGET_BYTES = 64
const SMART_CRUSHER_HIGH_ENTROPY_THRESHOLD = 3.2
const SMART_CRUSHER_MAX_IDENTIFIER_CHARS = 96
const SMART_CRUSHER_ARRAY_HEAD_ITEMS = 3
const SMART_CRUSHER_ARRAY_TAIL_ITEMS = 1

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_HASH_RE = /^(?:0x)?[0-9a-f]{8,64}$/i
const PATH_OR_URL_RE = /^(?:[./~@]|[a-zA-Z]:[\\/]|https?:\/\/)[^\s]{2,95}$/
const RELATIVE_PATH_RE = /^[\w.-]+(?:\/[\w.@+-]+)+$/
const ERROR_CODE_RE = /^(?:[A-Z][A-Z0-9_]{2,47}|[A-Z]{2,8}-\d+)$/

const JsonContainerSchema: z.ZodType<JsonObject | JsonValue[]> = z.union([
  z.array(z.json()),
  z.record(z.string(), z.json())
])

interface CrushProfile {
  readonly headItems: number
  readonly tailItems: number
  readonly maxStringChars: number
  readonly maxDepth: number
  readonly preserveIdentifiers: boolean
  readonly maxObjectKeys?: number
}

/**
 * Progressive deterministic compression schedule.
 * Starts by keeping full boundary array samples (first 3 + last 1) and all high-entropy
 * identifiers, then progressively narrows samples and string caps only if needed to fit
 * within `byteBudget`.
 */
const CRUSH_PROFILES: readonly CrushProfile[] = [
  {
    headItems: SMART_CRUSHER_ARRAY_HEAD_ITEMS,
    tailItems: SMART_CRUSHER_ARRAY_TAIL_ITEMS,
    maxStringChars: 256,
    maxDepth: 8,
    preserveIdentifiers: true
  },
  {
    headItems: SMART_CRUSHER_ARRAY_HEAD_ITEMS,
    tailItems: SMART_CRUSHER_ARRAY_TAIL_ITEMS,
    maxStringChars: 128,
    maxDepth: 6,
    preserveIdentifiers: true
  },
  {
    headItems: 2,
    tailItems: 1,
    maxStringChars: 80,
    maxDepth: 5,
    preserveIdentifiers: true
  },
  {
    headItems: 1,
    tailItems: 1,
    maxStringChars: 48,
    maxDepth: 4,
    preserveIdentifiers: true
  },
  {
    headItems: 1,
    tailItems: 0,
    maxStringChars: 32,
    maxDepth: 3,
    preserveIdentifiers: true
  },
  {
    headItems: 1,
    tailItems: 0,
    maxStringChars: 20,
    maxDepth: 2,
    preserveIdentifiers: false
  }
]

interface CrushState {
  wasLossy: boolean
  handleEmitted: boolean
  readonly handle?: string
}

function isJsonNumber(value: JsonValue): value is number {
  return Number.isFinite(value)
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && !Array.isArray(value) && Object(value) === value
}

function safeSliceUtf16(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  let end = maxChars
  const before = text.charCodeAt(end - 1)
  const after = text.charCodeAt(end)
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
    end -= 1
  }
  return text.slice(0, end)
}

/** Computes character-level Shannon entropy in bits per Unicode code point. */
function shannonEntropyBitsPerChar(text: string): number {
  if (text.length === 0) return 0
  const counts = new Map<string, number>()
  let total = 0
  for (const char of text) {
    counts.set(char, (counts.get(char) ?? 0) + 1)
    total += 1
  }
  let entropy = 0
  for (const count of counts.values()) {
    const probability = count / total
    entropy -= probability * Math.log2(probability)
  }
  return entropy
}

/**
 * Identifies short high-information identifiers (UUIDs, hex hashes, file paths,
 * error codes, or high-Shannon-entropy strings <= 96 chars) that should stay intact
 * while low-entropy prose/padding strings are trimmed.
 */
function isHighEntropyIdentifier(text: string): boolean {
  if (text.length === 0 || text.length > SMART_CRUSHER_MAX_IDENTIFIER_CHARS) {
    return false
  }
  if (
    UUID_RE.test(text) ||
    PATH_OR_URL_RE.test(text) ||
    RELATIVE_PATH_RE.test(text) ||
    ERROR_CODE_RE.test(text)
  ) {
    return true
  }
  const entropy = shannonEntropyBitsPerChar(text)
  if (HEX_HASH_RE.test(text) && entropy >= 2.0) {
    return true
  }
  return text.length >= 6 && entropy >= SMART_CRUSHER_HIGH_ENTROPY_THRESHOLD
}

function formatOmissionMarker(omittedCount: number, state: CrushState): string {
  const noun = omittedCount === 1 ? 'item' : 'items'
  if (state.handle && !state.handleEmitted) {
    state.handleEmitted = true
    return `... (${omittedCount} ${noun} omitted, ReadToolResult handle=${state.handle})`
  }
  return `... (${omittedCount} ${noun} omitted)`
}

function crushStringValue(value: string, profile: CrushProfile, state: CrushState): string {
  if (value.length <= profile.maxStringChars) return value
  if (profile.preserveIdentifiers && isHighEntropyIdentifier(value)) return value
  state.wasLossy = true
  const keepChars = Math.max(1, profile.maxStringChars - 1)
  return `${safeSliceUtf16(value, keepChars)}…`
}

function crushJsonValue(
  value: JsonValue,
  profile: CrushProfile,
  depth: number,
  state: CrushState
): JsonValue {
  if (value === null || value === true || value === false || isJsonNumber(value)) {
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= profile.maxDepth) {
      state.wasLossy = true
      if (state.handle && !state.handleEmitted) {
        state.handleEmitted = true
        return `[nested array (${value.length} items, ReadToolResult handle=${state.handle})]`
      }
      return `[nested array (${value.length} items)]`
    }
    const maxUncollapsed = profile.headItems + profile.tailItems
    if (value.length > maxUncollapsed) {
      state.wasLossy = true
      const head = value
        .slice(0, profile.headItems)
        .map((item) => crushJsonValue(item, profile, depth + 1, state))
      const tail =
        profile.tailItems > 0
          ? value
              .slice(value.length - profile.tailItems)
              .map((item) => crushJsonValue(item, profile, depth + 1, state))
          : []
      const omitted = value.length - profile.headItems - profile.tailItems
      return [...head, formatOmissionMarker(omitted, state), ...tail]
    }
    return value.map((item) => crushJsonValue(item, profile, depth + 1, state))
  }
  if (isJsonObject(value)) {
    const keys = Object.keys(value)
    if (depth >= profile.maxDepth) {
      state.wasLossy = true
      if (state.handle && !state.handleEmitted) {
        state.handleEmitted = true
        return `[nested object (${keys.length} keys, ReadToolResult handle=${state.handle})]`
      }
      return `[nested object (${keys.length} keys)]`
    }
    let selected = keys
    if (profile.maxObjectKeys !== undefined) {
      if (keys.length > profile.maxObjectKeys) {
        selected = [...keys.slice(0, profile.maxObjectKeys - 1), keys[keys.length - 1]]
      }
      // Skip oversized names instead of clipping different keys to the same prefix.
      selected = selected.filter((key) => key.length <= profile.maxStringChars)
      if (selected.length < keys.length) {
        state.wasLossy = true
        if (!selected.length) return `[object (${keys.length} keys omitted)]`
      }
    }
    const crushed: JsonObject = {}
    for (const key of selected) {
      crushed[key] = crushJsonValue(value[key], profile, depth + 1, state)
    }
    return crushed
  }
  return crushStringValue(value, profile, state)
}

/** Sample an already decoded result without parsing or serializing the original tree again. */
function previewStructuredJson(value: JsonObject | JsonValue[], byteBudget: number): JsonValue {
  const profiles: CrushProfile[] = [
    { ...CRUSH_PROFILES[0], maxObjectKeys: 8, maxDepth: 3 },
    { ...CRUSH_PROFILES[3], maxObjectKeys: 4, maxDepth: 2, preserveIdentifiers: false }
  ]
  for (const profile of profiles) {
    const sample = crushJsonValue(value, profile, 0, { wasLossy: false, handleEmitted: false })
    if (Buffer.byteLength(JSON.stringify(sample)) <= byteBudget) return sample
  }
  return null
}

function attachHandleMarker(
  crushed: JsonObject | JsonValue[],
  handle: string
): JsonObject | JsonValue[] {
  const notice = `ReadToolResult handle=${handle}`
  if (Array.isArray(crushed)) {
    return [...crushed, `... (truncated, ${notice})`]
  }
  const key = Object.hasOwn(crushed, '_truncated') ? '_readToolResultHandle' : '_truncated'
  return { ...crushed, [key]: notice }
}

function buildCompactEnvelopeFallback(
  minified: string,
  originalBytes: number,
  byteBudget: number,
  handle?: string
): string | null {
  const handleField = handle ? `ReadToolResult handle=${handle}` : undefined
  const serializeEnvelope = (preview: string): string => {
    const envelope: JsonObject = { truncated: true }
    if (handleField !== undefined) envelope.handle = handleField
    envelope.preview = preview
    envelope.originalBytes = originalBytes
    return JSON.stringify(envelope)
  }

  const emptyEnvelope = serializeEnvelope('')
  if (Buffer.byteLength(emptyEnvelope, 'utf8') <= byteBudget) {
    let low = 0
    let high = Math.min(minified.length, byteBudget)
    let best = emptyEnvelope
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      const snippet = `${safeSliceUtf16(minified, mid)}…`
      const candidate = serializeEnvelope(snippet)
      if (Buffer.byteLength(candidate, 'utf8') <= byteBudget) {
        best = candidate
        low = mid
      } else {
        high = mid - 1
      }
    }
    return best
  }

  // Tight budget fallback (< ~110 bytes): keep valid JSON envelope and handle reference.
  if (handleField !== undefined) {
    const medium = JSON.stringify({ truncated: true, handle: handleField })
    if (Buffer.byteLength(medium, 'utf8') <= byteBudget) return medium
    if (handle !== undefined) {
      const minimal = JSON.stringify({ truncated: true, handle })
      if (Buffer.byteLength(minimal, 'utf8') <= byteBudget) return minimal
    }
  } else {
    const minimal = JSON.stringify({ truncated: true, originalBytes })
    if (Buffer.byteLength(minimal, 'utf8') <= byteBudget) return minimal
  }

  return null
}

/**
 * Pure, deterministic structured JSON observation crusher.
 *
 * Returns `null` when `output` is not a valid JSON object/array or `byteBudget < 64`
 * so non-JSON outputs fall through to existing head/tail text shortening.
 * Whenever a string is returned:
 * - `JSON.parse(result)` is guaranteed to succeed
 * - `Buffer.byteLength(result, 'utf8') <= byteBudget`
 * - When `handle` is provided and lossy crushing occurred, `result` includes the handle reference.
 */
function crushStructuredJsonObservation(
  output: string,
  byteBudget: number,
  handle?: string
): string | null {
  if (!Number.isFinite(byteBudget) || byteBudget < SMART_CRUSHER_MIN_BUDGET_BYTES) {
    return null
  }
  const trimmed = output.trim()
  if (trimmed.length < 2) return null
  const first = trimmed[0]
  if (first !== '{' && first !== '[') return null

  let parsedRaw: JsonValue
  try {
    const parsed = JsonContainerSchema.safeParse(JSON.parse(trimmed))
    if (!parsed.success) return null
    parsedRaw = parsed.data
  } catch {
    return null
  }

  const root: JsonObject | JsonValue[] | null = Array.isArray(parsedRaw)
    ? parsedRaw
    : isJsonObject(parsedRaw)
      ? parsedRaw
      : null
  if (root === null) return null

  const originalBytes = Buffer.byteLength(output, 'utf8')
  const minified = JSON.stringify(root)
  if (Buffer.byteLength(minified, 'utf8') <= byteBudget) {
    return minified
  }

  for (const profile of CRUSH_PROFILES) {
    const state: CrushState = { wasLossy: false, handleEmitted: false, handle }
    const crushedValue = crushJsonValue(root, profile, 0, state)
    const crushedContainer: JsonObject | JsonValue[] | null = Array.isArray(crushedValue)
      ? crushedValue
      : isJsonObject(crushedValue)
        ? crushedValue
        : null
    if (crushedContainer === null) continue

    const finalized =
      state.wasLossy && handle && !state.handleEmitted
        ? attachHandleMarker(crushedContainer, handle)
        : crushedContainer
    const serialized = JSON.stringify(finalized)
    if (Buffer.byteLength(serialized, 'utf8') <= byteBudget) {
      return serialized
    }
  }

  return buildCompactEnvelopeFallback(minified, originalBytes, byteBudget, handle)
}

export {
  SMART_CRUSHER_ARRAY_HEAD_ITEMS,
  SMART_CRUSHER_ARRAY_TAIL_ITEMS,
  SMART_CRUSHER_HIGH_ENTROPY_THRESHOLD,
  SMART_CRUSHER_MAX_IDENTIFIER_CHARS,
  SMART_CRUSHER_MIN_BUDGET_BYTES,
  crushStructuredJsonObservation,
  previewStructuredJson
}
