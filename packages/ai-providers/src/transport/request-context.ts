import type { JsonObject } from '@mico/protocol'
import { fnv1a32Hex } from '../contracts/json'

const MAX_PROMPT_CACHE_KEY_CODE_POINTS = 64
const HASH_LENGTH = 8

/** Merges header maps case-insensitively so later overrides replace earlier entries cleanly. */
function mergeHeaderRecords(
  base: Record<string, string> | undefined,
  override: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (!base && !override) return undefined
  if (!override || Object.keys(override).length === 0) return base
  if (!base || Object.keys(base).length === 0) return { ...override }
  const result: Record<string, string> = {}
  const keyByLower = new Map<string, string>()
  for (const [key, value] of Object.entries(base)) {
    const lower = key.toLowerCase()
    keyByLower.set(lower, key)
    result[key] = value
  }
  for (const [key, value] of Object.entries(override)) {
    const lower = key.toLowerCase()
    const existing = keyByLower.get(lower)
    if (existing && existing !== key) delete result[existing]
    keyByLower.set(lower, key)
    result[key] = value
  }
  return result
}

/** Builds request headers with optional bearer auth overridden by custom headers. */
function createBearerHeaders(
  apiKey?: string,
  customHeaders?: Readonly<Record<string, string>>
): Headers {
  const headers = new Headers()
  if (apiKey) headers.set('authorization', `Bearer ${apiKey}`)
  if (customHeaders) {
    for (const [name, value] of Object.entries(customHeaders)) headers.set(name, value)
  }
  return headers
}

/**
 * Shallow-merges extra JSON request body fields while protecting protocol
 * invariants (`model` and `stream: true`).
 */
function applyExtraBody<T extends { model: string; stream: true }>(
  body: T,
  extraBody: JsonObject | undefined
): T & Partial<JsonObject> {
  if (!extraBody || Object.keys(extraBody).length === 0) return body
  return {
    ...body,
    ...extraBody,
    model: body.model,
    stream: true as const
  }
}

/** Clamps a session identifier to at most 64 Unicode code points using a deterministic FNV-1a hex suffix. */
function clampPromptCacheKey(sessionId: string): string {
  const codePoints = Array.from(sessionId)
  if (codePoints.length <= MAX_PROMPT_CACHE_KEY_CODE_POINTS) return sessionId
  const prefixLength = Math.max(0, MAX_PROMPT_CACHE_KEY_CODE_POINTS - HASH_LENGTH - 1)
  return `${codePoints.slice(0, prefixLength).join('')}_${fnv1a32Hex(sessionId)}`
}

export { applyExtraBody, clampPromptCacheKey, createBearerHeaders, mergeHeaderRecords }
