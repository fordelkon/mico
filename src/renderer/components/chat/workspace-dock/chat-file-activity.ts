import {
  type ChatToolTracePresentation,
  getToolTracePresentation,
  type ToolTraceInput
} from '@mico/protocol'
import type { DynamicToolUIPart } from 'ai'

import type { MicoUIMessage } from '../../../types/chat'
import { editPreview } from '../conversation/tools/edit-preview'
import {
  decodeJsonObject,
  decodeToolOutputText,
  isJsonArray,
  isJsonObject,
  readString
} from '../conversation/tools/json-decode'
import { getToolCodeLanguage } from '../conversation/tools/tool-code-preview'
import { parseToolTraceInput } from '../conversation/tools/tool-trace-input'

type ChatFileTouchKind = 'created' | 'edited' | 'read'

type ChatEditHunk = {
  readonly oldText: string
  readonly newText: string
}

type ChatEditedFile = {
  readonly path: string
  readonly language: string
  readonly kind: 'created' | 'edited'
  readonly editCount: number
  readonly addedLines: number
  readonly removedLines: number
  readonly edits: readonly ChatEditHunk[]
  readonly latestWriteContent: string | null
  readonly isTruncated: boolean
  readonly hasFailure: boolean
}

type ChatFileActivity = {
  readonly editedFiles: readonly ChatEditedFile[]
  readonly readPaths: readonly string[]
  readonly touchedPaths: ReadonlyMap<string, ChatFileTouchKind>
  readonly totalAdded: number
  readonly totalRemoved: number
}

type SplitDisplayPath = {
  readonly fileName: string
  readonly directory: string
}

type MutableEditedFileEntry = {
  readonly path: string
  readonly language: string
  readonly kind: 'created' | 'edited'
  editCount: number
  addedLines: number
  removedLines: number
  readonly edits: ChatEditHunk[]
  latestWriteContent: string | null
  isTruncated: boolean
  hasFailure: boolean
}

type ParsedToolActivityInput = {
  readonly path: string | null
  readonly edits: readonly ChatEditHunk[] | null
  readonly content: string | null
  readonly presentation: ChatToolTracePresentation | undefined
}

type MessageFileActivityOp =
  | {
      readonly kind: 'write'
      readonly rawPath: string
      readonly created: boolean
      readonly content: string | null
      readonly addedLines: number
      readonly isTruncated: boolean
    }
  | {
      readonly kind: 'edit'
      readonly rawPath: string
      readonly edits: readonly ChatEditHunk[] | null
      readonly addedLines: number
      readonly removedLines: number
      readonly isTruncated: boolean
    }
  | {
      readonly kind: 'failed-mutation'
      readonly rawPath: string
    }
  | {
      readonly kind: 'read'
      readonly rawPath: string
    }

type CachedPartActivity = {
  readonly state: DynamicToolUIPart['state']
  readonly input: DynamicToolUIPart['input']
  readonly output: unknown
  readonly op: MessageFileActivityOp | null
}

type CachedPartEditedPath = {
  readonly state: DynamicToolUIPart['state']
  readonly input: DynamicToolUIPart['input']
  readonly output: unknown
  readonly rawPath: string | null
}

type CachedMessageOps = {
  readonly parts: MicoUIMessage['parts']
  readonly partsLength: number
  readonly lastPart: MicoUIMessage['parts'][number] | undefined
  readonly ops: readonly MessageFileActivityOp[]
}

type CachedMessageEditedPaths = {
  readonly parts: MicoUIMessage['parts']
  readonly partsLength: number
  readonly lastPart: MicoUIMessage['parts'][number] | undefined
  readonly paths: readonly string[]
}

type RecentActivityCacheEntry = {
  readonly projectRootPath: string
  readonly opChunks: readonly (readonly MessageFileActivityOp[])[]
  readonly result: ChatFileActivity
}

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:\//
const EMPTY_OPS: readonly MessageFileActivityOp[] = Object.freeze([])
const EMPTY_STRING_ARRAY: readonly string[] = Object.freeze([])
const EMPTY_CHAT_FILE_ACTIVITY: ChatFileActivity = Object.freeze({
  editedFiles: Object.freeze([]),
  readPaths: Object.freeze([]),
  touchedPaths: new Map<string, ChatFileTouchKind>(),
  totalAdded: 0,
  totalRemoved: 0
})
const MAX_RECENT_ACTIVITY_CACHE = 4

const settledPartActivityCache = new WeakMap<DynamicToolUIPart, CachedPartActivity>()
const settledPartEditedPathCache = new WeakMap<DynamicToolUIPart, CachedPartEditedPath>()
const settledMessageOpsCache = new WeakMap<MicoUIMessage, CachedMessageOps>()
const settledMessageEditedPathsCache = new WeakMap<MicoUIMessage, CachedMessageEditedPaths>()
const recentActivityCache: RecentActivityCacheEntry[] = []

type FallbackToolInput = {
  readonly file_path?: string
  readonly path?: string
  readonly content?: string
  readonly old_string?: string
  readonly new_string?: string
  readonly edits?: readonly ChatEditHunk[]
}

function decodeFallbackToolInput<T>(raw: T): FallbackToolInput | undefined {
  const record = decodeJsonObject(raw)
  if (!record) return undefined

  const filePath = readString(record.file_path)
  const path = readString(record.path)
  const content = readString(record.content)
  const oldString = readString(record.old_string)
  const newString = readString(record.new_string)

  let edits: ChatEditHunk[] | undefined
  if (isJsonArray(record.edits)) {
    const parsedEdits: ChatEditHunk[] = []
    let valid = true
    for (const entry of record.edits) {
      if (!isJsonObject(entry)) {
        valid = false
        break
      }
      const oldText = readString(entry.oldText) ?? readString(entry.old_string)
      const newText = readString(entry.newText) ?? readString(entry.new_string)
      if (oldText === undefined || newText === undefined) {
        valid = false
        break
      }
      parsedEdits.push({ oldText, newText })
    }
    if (valid) edits = parsedEdits
  }

  return {
    file_path: filePath,
    path,
    content,
    old_string: oldString,
    new_string: newString,
    edits
  }
}

function stripLeadingDotSlash(value: string): string {
  let result = value
  while (result.startsWith('./')) {
    result = result.slice(2)
  }
  return result
}

function stripTrailingSlashes(value: string): string {
  let result = value
  while (result.length > 1 && result.endsWith('/')) {
    result = result.slice(0, -1)
  }
  return result
}

function normalizePathSeparators(rawPath: string): string {
  return rawPath.replaceAll('\\', '/').trim()
}

/**
 * Normalizes a path by converting backslashes to forward slashes, trimming whitespace,
 * stripping a matching workspace root prefix when provided, and removing leading `./`.
 */
function normalizeWorkspaceRelativePath(rawPath: string, projectRootPath?: string | null): string {
  let normalized = normalizePathSeparators(rawPath)
  if (!normalized) return ''

  if (projectRootPath) {
    const normalizedRoot = stripTrailingSlashes(normalizePathSeparators(projectRootPath))
    if (normalizedRoot && normalizedRoot !== '/') {
      const caseInsensitive =
        WINDOWS_DRIVE_PREFIX_RE.test(normalizedRoot) && WINDOWS_DRIVE_PREFIX_RE.test(normalized)
      const pathForCompare = caseInsensitive ? normalized.toLowerCase() : normalized
      const rootForCompare = caseInsensitive ? normalizedRoot.toLowerCase() : normalizedRoot

      if (pathForCompare === rootForCompare) {
        return ''
      }
      const rootPrefix = `${rootForCompare}/`
      if (pathForCompare.startsWith(rootPrefix)) {
        normalized = normalized.slice(rootPrefix.length)
      }
    }
  }

  return stripLeadingDotSlash(normalized)
}

function countContentLines(text: string): number {
  if (!text) return 0
  return text.replace(/\r?\n$/, '').split('\n').length
}

function parseToolOutput(part: DynamicToolUIPart): string | undefined {
  if (part.state !== 'output-available') return undefined
  return decodeToolOutputText(part.output)
}

function parseToolActivityInput(part: DynamicToolUIPart): ParsedToolActivityInput {
  const primaryData: ToolTraceInput | undefined = parseToolTraceInput(part.input)
  const output = parseToolOutput(part)
  const presentation = getToolTracePresentation(part.toolName, primaryData, output)

  let fallbackLoaded = false
  let fallbackData: FallbackToolInput | undefined
  const getFallback = (): FallbackToolInput | undefined => {
    if (!fallbackLoaded) {
      fallbackLoaded = true
      fallbackData = decodeFallbackToolInput(part.input)
    }
    return fallbackData
  }

  let rawPath: string | null = primaryData?.path ?? null
  if (rawPath === null) {
    const fallback = getFallback()
    rawPath = fallback?.file_path ?? fallback?.path ?? null
  }

  const isWrite = part.toolName === 'Write' || presentation?.type === 'write'
  const isEdit = part.toolName === 'Edit' || presentation?.type === 'edit'

  let edits: readonly ChatEditHunk[] | null = null
  if (isEdit) {
    if (presentation?.type === 'edit') {
      edits = presentation.edits
    } else if (primaryData?.edits) {
      edits = primaryData.edits
    } else {
      const fallback = getFallback()
      if (fallback?.edits) {
        edits = fallback.edits
      } else if (fallback?.old_string !== undefined || fallback?.new_string !== undefined) {
        edits = [
          {
            oldText: fallback.old_string ?? '',
            newText: fallback.new_string ?? ''
          }
        ]
      }
    }
  }

  let content: string | null = null
  if (isWrite) {
    if (presentation?.type === 'write') {
      content = presentation.content
    } else if (primaryData?.content !== undefined) {
      content = primaryData.content
    } else {
      const fallback = getFallback()
      if (fallback?.content !== undefined) {
        content = fallback.content
      }
    }
  }

  return {
    path: rawPath,
    edits,
    content,
    presentation
  }
}

function isFailedToolPart(part: DynamicToolUIPart): boolean {
  return part.state === 'output-error' || part.state === 'output-denied'
}

function isSettledToolPart(part: DynamicToolUIPart): boolean {
  return (
    part.state === 'output-available' ||
    part.state === 'output-error' ||
    part.state === 'output-denied'
  )
}

function isReadToolName(toolName: string): boolean {
  return toolName === 'Read' || toolName === 'ReadFile'
}

function extractPartFileActivityOp(part: DynamicToolUIPart): MessageFileActivityOp | null {
  const partOutput = part.state === 'output-available' ? part.output : undefined
  const cached = settledPartActivityCache.get(part)
  if (
    cached &&
    cached.state === part.state &&
    cached.input === part.input &&
    cached.output === partOutput
  ) {
    return cached.op
  }

  let op: MessageFileActivityOp | null = null
  const parsed = parseToolActivityInput(part)
  if (parsed.path) {
    const isWrite = part.toolName === 'Write' || parsed.presentation?.type === 'write'
    const isEdit = part.toolName === 'Edit' || parsed.presentation?.type === 'edit'

    if (part.state !== 'output-available') {
      if ((isWrite || isEdit) && isFailedToolPart(part)) {
        op = Object.freeze({
          kind: 'failed-mutation',
          rawPath: parsed.path
        })
      }
    } else if (isWrite) {
      const created =
        parsed.presentation?.type === 'write' && parsed.presentation.operation === 'created'
      const isTruncated = Boolean(parsed.presentation?.isTruncated)
      const addedLines =
        parsed.content !== null && created && !isTruncated ? countContentLines(parsed.content) : 0
      op = Object.freeze({
        kind: 'write',
        rawPath: parsed.path,
        created,
        content: parsed.content,
        addedLines,
        isTruncated
      })
    } else if (isEdit) {
      let addedLines = 0
      let removedLines = 0
      const edits = parsed.edits
        ? parsed.edits.map((hunk) => {
            const preview = editPreview(hunk)
            addedLines += preview.addedCount
            removedLines += preview.removedCount
            return { oldText: hunk.oldText, newText: hunk.newText }
          })
        : null
      op = Object.freeze({
        kind: 'edit',
        rawPath: parsed.path,
        edits,
        addedLines,
        removedLines,
        isTruncated: Boolean(parsed.presentation?.isTruncated)
      })
    } else if (isReadToolName(part.toolName)) {
      op = Object.freeze({
        kind: 'read',
        rawPath: parsed.path
      })
    }
  }

  if (isSettledToolPart(part)) {
    settledPartActivityCache.set(part, {
      state: part.state,
      input: part.input,
      output: partOutput,
      op
    })
  }
  return op
}

function extractPartEditedRawPath(part: DynamicToolUIPart): string | null {
  if (part.state !== 'output-available') return null
  const cached = settledPartEditedPathCache.get(part)
  if (
    cached &&
    cached.state === part.state &&
    cached.input === part.input &&
    cached.output === part.output
  ) {
    return cached.rawPath
  }

  let rawPath: string | null = null
  const primaryData = parseToolTraceInput(part.input)
  const output = decodeToolOutputText(part.output)
  const presentation = getToolTracePresentation(part.toolName, primaryData, output)
  const isWrite = part.toolName === 'Write' || presentation?.type === 'write'
  const isEdit = part.toolName === 'Edit' || presentation?.type === 'edit'
  if (isWrite || isEdit) {
    if (primaryData?.path) {
      rawPath = primaryData.path
    } else {
      const fallback = decodeFallbackToolInput(part.input)
      rawPath = fallback?.file_path ?? fallback?.path ?? null
    }
  }

  settledPartEditedPathCache.set(part, {
    state: part.state,
    input: part.input,
    output: part.output,
    rawPath
  })
  return rawPath
}

function extractMessageFileOps(
  message: MicoUIMessage,
  isTailMessage: boolean
): readonly MessageFileActivityOp[] {
  const parts = message.parts
  const partsLength = parts.length
  const lastPart = partsLength > 0 ? parts[partsLength - 1] : undefined
  const cached = settledMessageOpsCache.get(message)
  if (
    cached &&
    cached.parts === parts &&
    cached.partsLength === partsLength &&
    cached.lastPart === lastPart
  ) {
    return cached.ops
  }

  let ops: MessageFileActivityOp[] | null = null
  let hasPendingDynamicTool = false
  for (const part of parts) {
    if (part.type !== 'dynamic-tool') continue
    if (!isSettledToolPart(part)) hasPendingDynamicTool = true
    const op = extractPartFileActivityOp(part)
    if (op) {
      ops ??= []
      ops.push(op)
    }
  }

  const resolvedOps: readonly MessageFileActivityOp[] = ops ? Object.freeze(ops) : EMPTY_OPS
  if (!isTailMessage || message.role !== 'assistant' || !hasPendingDynamicTool) {
    settledMessageOpsCache.set(message, {
      parts,
      partsLength,
      lastPart,
      ops: resolvedOps
    })
  }
  return resolvedOps
}

function extractMessageEditedRawPaths(
  message: MicoUIMessage,
  isTailMessage: boolean
): readonly string[] {
  const parts = message.parts
  const partsLength = parts.length
  const lastPart = partsLength > 0 ? parts[partsLength - 1] : undefined
  const cached = settledMessageEditedPathsCache.get(message)
  if (
    cached &&
    cached.parts === parts &&
    cached.partsLength === partsLength &&
    cached.lastPart === lastPart
  ) {
    return cached.paths
  }

  let paths: string[] | null = null
  let hasPendingDynamicTool = false
  for (const part of parts) {
    if (part.type !== 'dynamic-tool') continue
    if (!isSettledToolPart(part)) {
      hasPendingDynamicTool = true
      continue
    }
    const rawPath = extractPartEditedRawPath(part)
    if (rawPath) {
      paths ??= []
      paths.push(rawPath)
    }
  }

  const resolvedPaths: readonly string[] = paths ? Object.freeze(paths) : EMPTY_STRING_ARRAY
  if (!isTailMessage || message.role !== 'assistant' || !hasPendingDynamicTool) {
    settledMessageEditedPathsCache.set(message, {
      parts,
      partsLength,
      lastPart,
      paths: resolvedPaths
    })
  }
  return resolvedPaths
}

function areOpChunkListsEqual(
  left: readonly (readonly MessageFileActivityOp[])[],
  right: readonly (readonly MessageFileActivityOp[])[]
): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const leftChunk = left[i]
    const rightChunk = right[i]
    if (leftChunk === rightChunk) continue
    if (leftChunk.length !== rightChunk.length) return false
    for (let j = 0; j < leftChunk.length; j += 1) {
      if (leftChunk[j] !== rightChunk[j]) return false
    }
  }
  return true
}

/**
 * Fast path counting distinct edited/created files in a conversation without
 * computing Myers line diffs (`editPreview`) or allocating activity records.
 */
function extractChatEditedFileCount(
  messages: readonly MicoUIMessage[],
  projectRootPath?: string | null
): number {
  const editedPaths = new Set<string>()
  const tailIndex = messages.length - 1
  for (let index = 0; index <= tailIndex; index += 1) {
    const rawPaths = extractMessageEditedRawPaths(messages[index], index === tailIndex)
    for (const rawPath of rawPaths) {
      const normalizedPath = normalizeWorkspaceRelativePath(rawPath, projectRootPath)
      if (normalizedPath) editedPaths.add(normalizedPath)
    }
  }
  return editedPaths.size
}

/**
 * Extracts file write, edit, and read activity from conversation tool trace parts.
 * Reuses per-message cached operations and preserves the previous result reference
 * when settled file tool parts have not changed across stream ticks.
 */
function extractChatFileActivity(
  messages: readonly MicoUIMessage[],
  projectRootPath?: string | null
): ChatFileActivity {
  const opChunks: (readonly MessageFileActivityOp[])[] = []
  const tailIndex = messages.length - 1
  for (let index = 0; index <= tailIndex; index += 1) {
    const ops = extractMessageFileOps(messages[index], index === tailIndex)
    if (ops.length > 0) opChunks.push(ops)
  }

  if (opChunks.length === 0) return EMPTY_CHAT_FILE_ACTIVITY

  const rootKey = projectRootPath ?? ''
  for (let index = recentActivityCache.length - 1; index >= 0; index -= 1) {
    const entry = recentActivityCache[index]
    if (entry.projectRootPath === rootKey && areOpChunkListsEqual(entry.opChunks, opChunks)) {
      return entry.result
    }
  }

  const editedByPath = new Map<string, MutableEditedFileEntry>()
  const readSet = new Set<string>()
  const readPaths: string[] = []
  const touchedPaths = new Map<string, ChatFileTouchKind>()

  for (const ops of opChunks) {
    for (const op of ops) {
      const normalizedPath = normalizeWorkspaceRelativePath(op.rawPath, projectRootPath)
      if (!normalizedPath) continue

      if (op.kind === 'failed-mutation') {
        const existing = editedByPath.get(normalizedPath)
        if (existing) existing.hasFailure = true
        continue
      }

      if (op.kind === 'write' || op.kind === 'edit') {
        const created = op.kind === 'write' && op.created
        let entry = editedByPath.get(normalizedPath)
        if (!entry) {
          entry = {
            path: normalizedPath,
            language: getToolCodeLanguage(normalizedPath),
            kind: created ? 'created' : 'edited',
            editCount: 0,
            addedLines: 0,
            removedLines: 0,
            edits: [],
            latestWriteContent: null,
            isTruncated: false,
            hasFailure: false
          }
          editedByPath.set(normalizedPath, entry)
        }

        entry.editCount += 1
        if (op.isTruncated) {
          entry.isTruncated = true
        }

        if (op.kind === 'write') {
          if (op.content !== null) {
            entry.latestWriteContent = op.content
            // Replacements contain the new text only, so their net diff is unknown.
            entry.addedLines += op.addedLines
          }
        } else if (op.edits) {
          for (const hunk of op.edits) {
            entry.edits.push({ oldText: hunk.oldText, newText: hunk.newText })
          }
          entry.addedLines += op.addedLines
          entry.removedLines += op.removedLines
        }

        touchedPaths.set(normalizedPath, entry.kind)
        continue
      }

      if (!readSet.has(normalizedPath)) {
        readSet.add(normalizedPath)
        readPaths.push(normalizedPath)
      }
      if (!touchedPaths.has(normalizedPath)) {
        touchedPaths.set(normalizedPath, 'read')
      }
    }
  }

  let totalAdded = 0
  let totalRemoved = 0
  const editedFiles: ChatEditedFile[] = []

  for (const entry of editedByPath.values()) {
    totalAdded += entry.addedLines
    totalRemoved += entry.removedLines
    editedFiles.push({
      path: entry.path,
      language: entry.language,
      kind: entry.kind,
      editCount: entry.editCount,
      addedLines: entry.addedLines,
      removedLines: entry.removedLines,
      edits: entry.edits,
      latestWriteContent: entry.latestWriteContent,
      isTruncated: entry.isTruncated,
      hasFailure: entry.hasFailure
    })
  }

  const result: ChatFileActivity = {
    editedFiles,
    readPaths,
    touchedPaths,
    totalAdded,
    totalRemoved
  }

  if (recentActivityCache.length >= MAX_RECENT_ACTIVITY_CACHE) {
    recentActivityCache.shift()
  }
  recentActivityCache.push({
    projectRootPath: rootKey,
    opChunks,
    result
  })
  return result
}

function splitDisplayPath(normalizedPath: string): SplitDisplayPath {
  const slashIndex = normalizedPath.lastIndexOf('/')
  if (slashIndex < 0) {
    return { fileName: normalizedPath, directory: '' }
  }
  return {
    fileName: normalizedPath.slice(slashIndex + 1),
    directory: normalizedPath.slice(0, slashIndex)
  }
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

export type { ChatEditedFile, ChatEditHunk, ChatFileActivity, ChatFileTouchKind, SplitDisplayPath }
export {
  extractChatEditedFileCount,
  extractChatFileActivity,
  formatByteSize,
  normalizeWorkspaceRelativePath,
  splitDisplayPath
}
