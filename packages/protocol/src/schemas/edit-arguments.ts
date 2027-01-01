import * as z from 'zod'
import type { SingleEditHunk } from '../types/edit-arguments'
import type { JsonObject, JsonValue } from '../types/json'

const MAX_EDITS_PER_FILE = 20
const editHunkFields = {
  old_string: z
    .string()
    .min(1)
    .describe(
      'Exact text to replace, including whitespace. Must match uniquely unless replace_all is true.'
    ),
  new_string: z
    .string()
    .describe(
      'Replacement text, different from old_string. Use an empty string to delete the matched text.'
    ),
  replace_all: z
    .boolean()
    .optional()
    .describe('Replace every occurrence of old_string. Defaults to false.')
}
const SingleEditHunkSchema = z.strictObject(editHunkFields) satisfies z.ZodType<SingleEditHunk>

const JsonObjectSchema = z.record(z.string(), z.json())
const JsonStringSchema = z.string()
const JsonArrayOrObjectSchema = z.union([z.array(z.json()), JsonObjectSchema])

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
  const parsed = JsonObjectSchema.safeParse(entry)
  if (!parsed.success) return entry
  const copy = { ...parsed.data }
  promoteAlias(copy, 'old_string', ['oldText', 'old_text'])
  promoteAlias(copy, 'new_string', ['newText', 'new_text'])
  return copy
}

function parseAdditionalEditsJson(raw: string): JsonValue[] | JsonObject | undefined {
  try {
    const parsed = JsonArrayOrObjectSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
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
  const parsedRaw = JsonObjectSchema.safeParse(raw)
  if (!parsedRaw.success) return raw
  const copy = { ...parsedRaw.data }

  promoteAlias(copy, 'file_path', ['path'])
  promoteAlias(copy, 'old_string', ['oldText', 'old_text'])
  promoteAlias(copy, 'new_string', ['newText', 'new_text'])

  if (Object.hasOwn(copy, 'additional_edits')) {
    let additional: JsonValue = copy.additional_edits
    const asString = JsonStringSchema.safeParse(additional)
    if (asString.success) {
      const parsed = parseAdditionalEditsJson(asString.data)
      if (parsed !== undefined) additional = parsed
    }
    const asObject = JsonObjectSchema.safeParse(additional)
    if (asObject.success) {
      additional = [asObject.data]
    }
    if (Array.isArray(additional)) {
      copy.additional_edits = additional.map(normalizeEditHunkEntry)
    }
  }

  return copy
}

export { editHunkFields, MAX_EDITS_PER_FILE, prepareEditArguments, SingleEditHunkSchema }
