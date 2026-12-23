import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

import { MAX_SELECT_REGEX_CHARS, type ToolProgramSelect } from '../contracts/tool-program'

const MAX_JSON_TRAVERSAL_DEPTH = 32
const MAX_REGEX_LINE_CHARS = 4_096

const JsonValueSchema = z.json()

const SEARCH_HEADER_PATTERN =
  /^(?:Found \d+ (?:file|result)\(s\)\.|No matches found\.|No entries at this offset\.)$/
const SEARCH_FOOTER_PATTERN =
  /^(?:Results truncated\.|More results available\.|Total matching lines:\s*\d+\.?)/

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

/**
 * Detects nested unbounded quantifiers such as `(a+)+` or `((a+)b)*` in linear time
 * to reject catastrophic backtracking patterns before compiling `RegExp`.
 */
function hasNestedQuantifier(pattern: string): boolean {
  const frames: Array<{ hasQuantifier: boolean }> = []
  let inCharClass = false
  let prevWasQuantifier = false

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '\\') {
      i += 1
      prevWasQuantifier = false
      continue
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false
      prevWasQuantifier = false
      continue
    }
    if (ch === '[') {
      inCharClass = true
      prevWasQuantifier = false
      continue
    }
    if (ch === '(') {
      frames.push({ hasQuantifier: false })
      prevWasQuantifier = false
      continue
    }
    if (ch === ')') {
      const closed = frames.pop()
      const next = pattern[i + 1]
      const repeated = next === '+' || next === '*' || next === '{'
      if (closed?.hasQuantifier && repeated) return true
      const parent = frames.at(-1)
      if (parent && (closed?.hasQuantifier || repeated || next === '?')) {
        parent.hasQuantifier = true
      }
      prevWasQuantifier = false
      continue
    }
    if (ch === '+' || ch === '*' || ch === '{') {
      if (!prevWasQuantifier) {
        const current = frames.at(-1)
        if (current) current.hasQuantifier = true
      }
      prevWasQuantifier = true
      continue
    }
    if (ch === '?') {
      // Lazy modifiers (e.g. `+?`) and group prefixes (e.g. `(?:`, `(?=`) are not new quantifiers,
      // while standalone `?` (e.g. `(a?)+`) is an optional quantifier.
      if (!prevWasQuantifier && pattern[i - 1] !== '(') {
        const current = frames.at(-1)
        if (current) current.hasQuantifier = true
        prevWasQuantifier = true
      } else {
        prevWasQuantifier = false
      }
      continue
    }
    prevWasQuantifier = false
  }
  return false
}

/** Returns an actionable validation error string if the regex is invalid or unsafe, else null. */
function validateProgramRegex(pattern: string): string | null {
  if (pattern.length === 0 || pattern.length > MAX_SELECT_REGEX_CHARS) {
    return `regex must be between 1 and ${MAX_SELECT_REGEX_CHARS} characters.`
  }
  if (hasNestedQuantifier(pattern)) {
    return 'nested quantifiers are disallowed to prevent catastrophic backtracking.'
  }
  try {
    new RegExp(pattern)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : 'invalid regular expression syntax.'
  }
}

function compileProgramRegex(pattern: string): RegExp {
  const reason = validateProgramRegex(pattern)
  if (reason !== null) throw new Error(`Invalid select regex: ${reason}`)
  return new RegExp(pattern)
}

function stripSearchMetadata(lines: string[]): string[] {
  let start = 0
  let end = lines.length
  if (start < end && SEARCH_HEADER_PATTERN.test(lines[start])) {
    start += 1
  }
  while (end > start && SEARCH_FOOTER_PATTERN.test(lines[end - 1])) {
    end -= 1
  }
  return start === 0 && end === lines.length ? lines : lines.slice(start, end)
}

function truncateLineChars(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line
  let end = maxChars
  // Never bisect a UTF-16 surrogate pair at the character boundary.
  if (
    end > 0 &&
    end < line.length &&
    line.charCodeAt(end - 1) >= 0xd800 &&
    line.charCodeAt(end - 1) <= 0xdbff
  ) {
    end -= 1
  }
  return line.slice(0, end)
}

/**
 * Deterministic ordered projection pipeline for `RunToolProgram` step outputs:
 * 1. `json_extract` — dotted/array JSON path extraction
 * 2. `strip_header` — remove Glob/Grep leading summary and trailing truncation/total lines
 * 3. `contains` / `exclude` — literal substring include/exclude
 * 4. `regex` / `regex_group` — ReDoS-bounded regex match and optional capture extraction
 * 5. `field` — delimiter split and 0-based field pick
 * 6. `trim`, `unique` (order-preserving), `sort` (`asc` | `desc`)
 * 7. `skip` / `take` OR `tail`
 * 8. `max_line_chars` — surrogate-safe per-line truncation
 * 9. `count` — return final non-empty line count as a string
 */
function applyProgramSelection(output: string, select?: ToolProgramSelect): string {
  if (!select) return output

  // 1. JSON field projection
  let current = output
  if (select.json_extract && select.json_extract.length > 0) {
    current = applyJsonFieldProjection(current, select.json_extract).text
  }

  let lines = current.length > 0 ? current.split(/\r?\n/) : []

  // 2. Strip Glob/Grep header & footer metadata lines
  if (select.strip_header) {
    lines = stripSearchMetadata(lines)
  }

  // 3. Literal contains and exclude filters
  if (select.contains !== undefined) {
    const { contains } = select
    lines = lines.filter((line) => line.includes(contains))
  }
  if (select.exclude !== undefined) {
    const { exclude } = select
    lines = lines.filter((line) => !line.includes(exclude))
  }

  // 4. Safe regex match + optional capture group extraction
  if (select.regex !== undefined) {
    const pattern = compileProgramRegex(select.regex)
    const groupIndex = select.regex_group
    const matched: string[] = []
    for (const line of lines) {
      const subject =
        line.length > MAX_REGEX_LINE_CHARS ? line.slice(0, MAX_REGEX_LINE_CHARS) : line
      const hit = pattern.exec(subject)
      if (hit === null) continue
      if (groupIndex !== undefined) {
        const captured = hit[groupIndex]
        if (captured !== undefined) matched.push(captured)
      } else {
        matched.push(line)
      }
    }
    lines = matched
  }

  // 5. Delimiter field extraction
  if (select.field !== undefined) {
    const { delimiter, index } = select.field
    const extracted: string[] = []
    for (const line of lines) {
      const parts = line.split(delimiter)
      if (index < parts.length) extracted.push(parts[index])
    }
    lines = extracted
  }

  // 6. trim -> unique (order-preserving) -> sort
  if (select.trim) {
    lines = lines.map((line) => line.trim()).filter((line) => line.length > 0)
  }
  if (select.unique) {
    const seen = new Set<string>()
    const deduped: string[] = []
    for (const line of lines) {
      if (!seen.has(line)) {
        seen.add(line)
        deduped.push(line)
      }
    }
    lines = deduped
  }
  if (select.sort !== undefined) {
    const direction = select.sort === 'desc' ? -1 : 1
    lines = [...lines].sort((left, right) =>
      left < right ? -direction : left > right ? direction : 0
    )
  }

  // 7. Pagination (skip/take or tail)
  if (select.tail !== undefined) {
    lines = lines.slice(-select.tail)
  } else {
    const start = select.skip ?? 0
    lines = lines.slice(start, select.take === undefined ? undefined : start + select.take)
  }

  // 8. Per-line character cap
  if (select.max_line_chars !== undefined) {
    const { max_line_chars } = select
    lines = lines.map((line) => truncateLineChars(line, max_line_chars))
  }

  // 9. Non-empty line count or newline join
  if (select.count) {
    return String(lines.filter((line) => line.length > 0).length)
  }
  return lines.join('\n')
}

export {
  applyJsonFieldProjection,
  applyProgramSelection,
  compileProgramRegex,
  isJsonObject,
  MAX_JSON_TRAVERSAL_DEPTH,
  MAX_REGEX_LINE_CHARS,
  parseStructuredJson,
  validateProgramRegex,
  type FieldProjectionResult
}
