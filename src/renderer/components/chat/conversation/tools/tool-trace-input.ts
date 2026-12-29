import {
  type ChatToolTracePresentation,
  type JsonObject,
  type JsonValue,
  MAX_CODE_PROGRAM_CHARS,
  type SingleEditHunk,
  TOOL_TRACE_PRESENTATION_MAX_BYTES,
  type ToolTraceEditEntry,
  type ToolTraceInput
} from '@mico/protocol'
import {
  decodeJsonObject,
  hasOnlyKeys,
  isJsonArray,
  isJsonObject,
  isJsonString,
  parseJsonText,
  readBoolean,
  readEnum,
  readString
} from './json-decode'

const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/
const MAX_COMMAND_CHARS = 64 * 1024
const MAX_PATH_CHARS = 4_096
const MAX_ADDITIONAL_EDITS = 19
const MAX_PRESENTATION_EDITS = 100

const parsedToolTraceInputCache = new WeakMap<
  object,
  { readonly result: ToolTraceInput | undefined }
>()

function isObjectWeakKey<T>(value: T): value is T & object {
  if (!value) return false
  return Array.isArray(value) || Object.prototype.toString.call(value) === '[object Object]'
}

function isBoundedUtf8ByteLength(text: string, maxBytes: number): boolean {
  if (text.length * 3 <= maxBytes) return true
  if (text.length > maxBytes) return false

  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
    if (bytes > maxBytes) return false
  }
  return true
}

const TRACE_MODES = [
  'files',
  'content',
  'isolated',
  'fork',
  'fresh',
  'all',
  'any',
  'wrap_up',
  'abort'
] as const
const SIMPLE_PRESENTATION_TYPES = ['bash', 'read', 'search', 'code-program'] as const
const WRITE_OPERATIONS = ['created', 'replaced', 'unknown'] as const
const SINGLE_EDIT_HUNK_KEYS = new Set(['old_string', 'new_string', 'replace_all'])

const isBoundedToolPresentationText = (text: string): boolean =>
  isBoundedUtf8ByteLength(text, TOOL_TRACE_PRESENTATION_MAX_BYTES)

function decodeSingleEditHunk(value: JsonValue | undefined): SingleEditHunk | undefined {
  if (!isJsonObject(value) || !hasOnlyKeys(value, SINGLE_EDIT_HUNK_KEYS)) return undefined
  const oldString = readString(value.old_string, { min: 1 })
  const newString = readString(value.new_string)
  if (oldString === undefined || newString === undefined) return undefined
  const hunk: SingleEditHunk = { old_string: oldString, new_string: newString }
  if (value.replace_all !== undefined) {
    const replaceAll = readBoolean(value.replace_all)
    if (replaceAll === undefined) return undefined
    hunk.replace_all = replaceAll
  }
  return hunk
}

function decodeToolTracePresentation(
  value: JsonValue | undefined
): ChatToolTracePresentation | undefined {
  if (!isJsonObject(value)) return undefined
  const type = readString(value.type)
  const isTruncated = readBoolean(value.isTruncated)
  if (type === undefined || isTruncated === undefined) return undefined

  const simpleType = readEnum(type, SIMPLE_PRESENTATION_TYPES)
  if (simpleType !== undefined) {
    const content = readString(value.content)
    if (content === undefined || !isBoundedToolPresentationText(content)) return undefined
    return { type: simpleType, content, isTruncated }
  }

  if (type === 'write') {
    const content = readString(value.content)
    const operation = readEnum(value.operation, WRITE_OPERATIONS)
    if (content === undefined || !isBoundedToolPresentationText(content) || !operation) {
      return undefined
    }
    return { type: 'write', content, isTruncated, operation }
  }

  if (type === 'edit') {
    if (!isJsonArray(value.edits) || value.edits.length > MAX_PRESENTATION_EDITS) return undefined
    const edits: ToolTraceEditEntry[] = []
    for (const entry of value.edits) {
      if (!isJsonObject(entry)) return undefined
      const oldText = readString(entry.oldText)
      const newText = readString(entry.newText)
      if (oldText === undefined || newText === undefined) return undefined
      const item: ToolTraceEditEntry = { oldText, newText }
      if (entry.replaceAll !== undefined) {
        const replaceAll = readBoolean(entry.replaceAll)
        if (replaceAll === undefined) return undefined
        item.replaceAll = replaceAll
      }
      edits.push(item)
    }
    return { type: 'edit', edits, isTruncated }
  }

  return undefined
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
  if (!isJsonObject(entry)) return entry
  const copy: JsonObject = { ...entry }
  promoteAlias(copy, 'old_string', ['oldText', 'old_text'])
  promoteAlias(copy, 'new_string', ['newText', 'new_text'])
  return copy
}

function parseAdditionalEditsJson(raw: string): JsonValue[] | JsonObject | undefined {
  const parsed = parseJsonText(raw)
  if (isJsonArray(parsed) || isJsonObject(parsed)) return parsed
  return undefined
}

function prepareEditArguments(raw: JsonObject): JsonObject {
  const copy: JsonObject = { ...raw }

  promoteAlias(copy, 'file_path', ['path'])
  promoteAlias(copy, 'old_string', ['oldText', 'old_text'])
  promoteAlias(copy, 'new_string', ['newText', 'new_text'])

  if (Object.hasOwn(copy, 'additional_edits')) {
    let additional: JsonValue = copy.additional_edits
    if (isJsonString(additional)) {
      const parsed = parseAdditionalEditsJson(additional)
      if (parsed !== undefined) additional = parsed
    }
    if (isJsonObject(additional)) {
      additional = [additional]
    }
    if (isJsonArray(additional)) {
      copy.additional_edits = additional.map(normalizeEditHunkEntry)
    }
  }

  return copy
}

function prepareTraceInput(raw: JsonObject): JsonObject {
  if (
    ['old_string', 'oldText', 'old_text', 'additional_edits'].some((key) => Object.hasOwn(raw, key))
  ) {
    return prepareEditArguments(raw)
  }
  return raw
}

function readOptionalString(
  record: JsonObject,
  key: string,
  constraints?: { max?: number; pattern?: RegExp }
): { ok: true; value: string | undefined } | { ok: false } {
  if (record[key] === undefined) return { ok: true, value: undefined }
  const value = readString(record[key], constraints)
  return value === undefined ? { ok: false } : { ok: true, value }
}

function parseToolTraceInputUncached<T>(raw: T): ToolTraceInput | undefined {
  const decoded = decodeJsonObject(raw)
  if (!decoded) return undefined
  const record = prepareTraceInput(decoded)

  const query = readOptionalString(record, 'query')
  const glob = readOptionalString(record, 'glob')
  const command = readOptionalString(record, 'command', { max: MAX_COMMAND_CHARS })
  const code = readOptionalString(record, 'code', { max: MAX_CODE_PROGRAM_CHARS })
  const content = readOptionalString(record, 'content')
  const expectedHash = readOptionalString(record, 'expected_hash')
  const filePath = readOptionalString(record, 'file_path')
  const pattern = readOptionalString(record, 'pattern')
  const oldString = readOptionalString(record, 'old_string')
  const newString = readOptionalString(record, 'new_string')
  const path = readOptionalString(record, 'path', { max: MAX_PATH_CHARS })
  const skillId = readOptionalString(record, 'skill_id')
  const relativePath = readOptionalString(record, 'relative_path')
  const tool = readOptionalString(record, 'tool', { pattern: TOOL_NAME_RE })

  if (
    !query.ok ||
    !glob.ok ||
    !command.ok ||
    !code.ok ||
    !content.ok ||
    !expectedHash.ok ||
    !filePath.ok ||
    !pattern.ok ||
    !oldString.ok ||
    !newString.ok ||
    !path.ok ||
    !skillId.ok ||
    !relativePath.ok ||
    !tool.ok
  ) {
    return undefined
  }

  let rawMode: (typeof TRACE_MODES)[number] | undefined
  if (record.mode !== undefined) {
    rawMode = readEnum(record.mode, TRACE_MODES)
    if (rawMode === undefined) return undefined
  }

  let replaceAll: boolean | undefined
  if (record.replace_all !== undefined) {
    replaceAll = readBoolean(record.replace_all)
    if (replaceAll === undefined) return undefined
  }

  let additionalEdits: SingleEditHunk[] | undefined
  if (record.additional_edits !== undefined) {
    if (
      !isJsonArray(record.additional_edits) ||
      record.additional_edits.length > MAX_ADDITIONAL_EDITS
    ) {
      return undefined
    }
    additionalEdits = []
    for (const entry of record.additional_edits) {
      const hunk = decodeSingleEditHunk(entry)
      if (!hunk) return undefined
      additionalEdits.push(hunk)
    }
  }

  let presentation: ChatToolTracePresentation | undefined
  if (record.__micoPresentation !== undefined) {
    presentation = decodeToolTracePresentation(record.__micoPresentation)
    if (!presentation) return undefined
  }

  const mode: 'files' | 'content' | undefined =
    rawMode === 'files' || rawMode === 'content' ? rawMode : undefined

  const edits: ToolTraceEditEntry[] | undefined =
    oldString.value !== undefined || newString.value !== undefined
      ? [
          {
            old_string: oldString.value,
            new_string: newString.value,
            replace_all: replaceAll
          },
          ...(additionalEdits ?? [])
        ].map((edit) => {
          const change: ToolTraceEditEntry = {
            oldText: edit.old_string ?? '',
            newText: edit.new_string ?? ''
          }
          if (edit.replace_all) change.replaceAll = true
          return change
        })
      : undefined

  return Object.freeze({
    query: pattern.value ?? query.value,
    mode,
    glob: glob.value,
    command: command.value,
    code: code.value,
    content: content.value,
    expected_hash: expectedHash.value,
    file_path: filePath.value,
    pattern: pattern.value,
    old_string: oldString.value,
    new_string: newString.value,
    replace_all: replaceAll,
    additional_edits: additionalEdits,
    path:
      filePath.value ??
      path.value ??
      (skillId.value ? `${skillId.value}/${relativePath.value ?? 'SKILL.md'}` : undefined),
    skill_id: skillId.value,
    relative_path: relativePath.value,
    tool: tool.value,
    __micoPresentation: presentation,
    edits
  })
}

/** Local zero-Zod renderer decoder for untyped AI SDK tool part inputs, typed against `@mico/protocol`. */
function parseToolTraceInput<T>(raw: T): ToolTraceInput | undefined {
  if (isObjectWeakKey(raw)) {
    const cached = parsedToolTraceInputCache.get(raw)
    if (cached) return cached.result
    const result = parseToolTraceInputUncached(raw)
    parsedToolTraceInputCache.set(raw, { result })
    return result
  }
  return parseToolTraceInputUncached(raw)
}

export { parseToolTraceInput }
