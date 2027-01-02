import type { JsonObject, JsonValue } from '../primitives/json'

type SingleEditHunk = {
  old_string: string
  new_string: string
  replace_all?: boolean
}

const MAX_EDITS_PER_FILE = 20

function isString(value: JsonValue): value is string {
  return Object.prototype.toString.call(value) === '[object String]' && !(value instanceof String)
}

function isPlainObject(value: JsonValue): value is JsonObject {
  if (Object.prototype.toString.call(value) !== '[object Object]') return false
  const proto: null | Record<string, JsonValue> = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function promoteAlias(target: JsonObject, canonicalKey: string, aliases: readonly string[]): void {
  if (target[canonicalKey] !== undefined) return
  for (const alias of aliases) {
    if (Object.hasOwn(target, alias) && target[alias] !== undefined) {
      target[canonicalKey] = target[alias]
      delete target[alias]
      return
    }
  }
}

function normalizeEditHunkEntry(entry: JsonValue): JsonValue {
  if (!isPlainObject(entry)) return entry
  const copy: JsonObject = { ...entry }
  promoteAlias(copy, 'old_string', ['oldText', 'old_text'])
  promoteAlias(copy, 'new_string', ['newText', 'new_text'])
  return copy
}

function parseAdditionalEditsJson(raw: string): JsonValue[] | JsonObject | undefined {
  try {
    // SAFETY: JSON.parse produces only valid JSON primitives, arrays, or plain objects.
    const parsed = JSON.parse(raw) as JsonValue
    if (Array.isArray(parsed) || isPlainObject(parsed)) return parsed
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Repairs common LLM argument formatting mistakes on a shallow copy without mutating caller input:
 * - Parses JSON-stringified `additional_edits`.
 * - Wraps a single plain-object `additional_edits` into a 1-element array.
 * - Maps alias keys (`path`, `oldText`/`old_text`, `newText`/`new_text`) only when the canonical
 *   key is omitted, both at top level and inside `additional_edits` entries.
 */
function prepareEditArguments(raw: JsonObject): JsonObject {
  if (!isPlainObject(raw)) return raw
  const copy: JsonObject = { ...raw }

  promoteAlias(copy, 'file_path', ['path'])
  promoteAlias(copy, 'old_string', ['oldText', 'old_text'])
  promoteAlias(copy, 'new_string', ['newText', 'new_text'])

  if (Object.hasOwn(copy, 'additional_edits')) {
    let additional: JsonValue = copy.additional_edits
    if (isString(additional)) {
      const parsed = parseAdditionalEditsJson(additional)
      if (parsed !== undefined) additional = parsed
    }
    if (isPlainObject(additional)) {
      additional = [additional]
    }
    if (Array.isArray(additional)) {
      copy.additional_edits = additional.map(normalizeEditHunkEntry)
    }
  }

  return copy
}

export type { SingleEditHunk }
export { MAX_EDITS_PER_FILE, prepareEditArguments }
