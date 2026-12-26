import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

const MAX_JSON_TRAVERSAL_DEPTH = 32

const JsonValueSchema = z.json()

type FieldProjectionResult = {
  readonly text: string
  readonly extractedPaths: string[]
}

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

function parseExtractPathSegments(rawPath: string): string[] {
  return rawPath
    .trim()
    .replaceAll('[]', '')
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .map((segment) => segment.trim())
    .filter(Boolean)
}

function projectSinglePath(
  source: JsonValue,
  segments: readonly string[],
  index: number,
  depth: number
): JsonValue | undefined {
  if (depth >= MAX_JSON_TRAVERSAL_DEPTH) return undefined
  if (index >= segments.length) return source
  const segment = segments[index]
  if (Array.isArray(source)) {
    if (/^\d+$/.test(segment)) {
      const idx = Number.parseInt(segment, 10)
      if (idx < 0 || idx >= source.length) return undefined
      return projectSinglePath(source[idx], segments, index + 1, depth + 1)
    }
    const projectedItems: JsonValue[] = []
    for (const item of source) {
      const projected = projectSinglePath(item, segments, index, depth + 1)
      if (projected !== undefined) projectedItems.push(projected)
    }
    return projectedItems.length > 0 ? projectedItems : undefined
  }
  if (!isJsonObject(source) || !Object.hasOwn(source, segment)) return undefined
  const child = projectSinglePath(source[segment], segments, index + 1, depth + 1)
  if (child === undefined) return undefined
  return { [segment]: child }
}

function mergeProjectedJson(target: JsonValue, addition: JsonValue, depth: number): JsonValue {
  if (depth >= MAX_JSON_TRAVERSAL_DEPTH) return addition
  if (Array.isArray(target) && Array.isArray(addition) && target.length === addition.length) {
    return target.map((item, idx) => mergeProjectedJson(item, addition[idx], depth + 1))
  }
  if (isJsonObject(target) && isJsonObject(addition)) {
    const merged: JsonObject = { ...target }
    for (const [key, val] of Object.entries(addition)) {
      merged[key] = Object.hasOwn(merged, key)
        ? mergeProjectedJson(merged[key], val, depth + 1)
        : val
    }
    return merged
  }
  return addition
}

/**
 * Field projection (`vurb.ts` pattern) extracting selected JSON paths before inline truncation.
 * Supports dotted paths (`user.name`), array traversal (`items.id` / `items[].id`), and indices (`items[0].id`).
 */
function applyJsonFieldProjection(
  redactedText: string,
  paths: readonly string[]
): FieldProjectionResult {
  const structured = parseStructuredJson(redactedText)
  if (structured === null) return { text: redactedText, extractedPaths: [] }
  let combined: JsonValue | undefined
  const extractedPaths: string[] = []
  for (const path of paths) {
    const segments = parseExtractPathSegments(path)
    if (segments.length === 0) continue
    const projected = projectSinglePath(structured, segments, 0, 0)
    if (projected === undefined) continue
    extractedPaths.push(path)
    combined = combined === undefined ? projected : mergeProjectedJson(combined, projected, 0)
  }
  if (combined === undefined) {
    return { text: redactedText, extractedPaths: [] }
  }
  return { text: JSON.stringify(combined), extractedPaths }
}

export {
  applyJsonFieldProjection,
  isJsonObject,
  MAX_JSON_TRAVERSAL_DEPTH,
  parseStructuredJson,
  type FieldProjectionResult
}
