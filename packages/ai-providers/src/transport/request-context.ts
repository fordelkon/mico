import type { JsonObject } from '../provider/contracts'

type OpenAIRequestHeadersInput = {
  apiKey?: string
  headers?: Record<string, string>
  sessionId?: string
}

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

/** Builds the shared JSON, bearer-auth and session-affinity headers for OpenAI-style requests. */
function createOpenAIRequestHeaders({
  apiKey,
  headers: customHeaders,
  sessionId
}: OpenAIRequestHeadersInput): Headers {
  const headers = new Headers({ 'content-type': 'application/json', ...customHeaders })
  if (apiKey && !headers.has('authorization')) headers.set('authorization', `Bearer ${apiKey}`)
  if (sessionId && !headers.has('x-session-id')) headers.set('x-session-id', sessionId)
  return headers
}

export { applyExtraBody, createOpenAIRequestHeaders, mergeHeaderRecords }
export type { OpenAIRequestHeadersInput }
