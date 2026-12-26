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

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:\//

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
  const fallbackData = decodeFallbackToolInput(part.input)
  const output = parseToolOutput(part)
  const presentation = getToolTracePresentation(part.toolName, primaryData, output)

  const rawPath = primaryData?.path ?? fallbackData?.file_path ?? fallbackData?.path ?? null

  let edits: readonly ChatEditHunk[] | null = null
  if (presentation?.type === 'edit') {
    edits = presentation.edits
  } else if (primaryData?.edits) {
    edits = primaryData.edits
  } else if (fallbackData?.edits) {
    edits = fallbackData.edits
  } else if (fallbackData?.old_string !== undefined || fallbackData?.new_string !== undefined) {
    edits = [
      {
        oldText: fallbackData.old_string ?? '',
        newText: fallbackData.new_string ?? ''
      }
    ]
  }

  let content: string | null = null
  if (presentation?.type === 'write') {
    content = presentation.content
  } else if (primaryData?.content !== undefined) {
    content = primaryData.content
  } else if (fallbackData?.content !== undefined) {
    content = fallbackData.content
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

function isReadToolName(toolName: string): boolean {
  return toolName === 'Read' || toolName === 'ReadFile'
}

/**
 * Extracts file write, edit, and read activity from conversation tool trace parts.
 */
function extractChatFileActivity(
  messages: readonly MicoUIMessage[],
  projectRootPath?: string | null
): ChatFileActivity {
  const editedByPath = new Map<string, MutableEditedFileEntry>()
  const readSet = new Set<string>()
  const readPaths: string[] = []
  const touchedPaths = new Map<string, ChatFileTouchKind>()

  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== 'dynamic-tool') continue

      const parsed = parseToolActivityInput(part)
      if (!parsed.path) continue
      const normalizedPath = normalizeWorkspaceRelativePath(parsed.path, projectRootPath)
      if (!normalizedPath) continue

      const isWrite = part.toolName === 'Write' || parsed.presentation?.type === 'write'
      const isEdit = part.toolName === 'Edit' || parsed.presentation?.type === 'edit'

      if (part.state !== 'output-available') {
        const existing = editedByPath.get(normalizedPath)
        if ((isWrite || isEdit) && existing && isFailedToolPart(part)) existing.hasFailure = true
        continue
      }

      if (isWrite || isEdit) {
        const created =
          parsed.presentation?.type === 'write' && parsed.presentation.operation === 'created'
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
        if (parsed.presentation?.isTruncated) {
          entry.isTruncated = true
        }

        if (isWrite) {
          if (parsed.content !== null) {
            entry.latestWriteContent = parsed.content
            // Replacements contain the new text only, so their net diff is unknown.
            if (created && !parsed.presentation?.isTruncated)
              entry.addedLines += countContentLines(parsed.content)
          }
        } else if (parsed.edits) {
          for (const hunk of parsed.edits) {
            entry.edits.push({ oldText: hunk.oldText, newText: hunk.newText })
            const preview = editPreview(hunk)
            entry.addedLines += preview.addedCount
            entry.removedLines += preview.removedCount
          }
        }

        touchedPaths.set(normalizedPath, entry.kind)
        continue
      }

      if (isReadToolName(part.toolName)) {
        if (!readSet.has(normalizedPath)) {
          readSet.add(normalizedPath)
          readPaths.push(normalizedPath)
        }
        if (!touchedPaths.has(normalizedPath)) {
          touchedPaths.set(normalizedPath, 'read')
        }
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

  return {
    editedFiles,
    readPaths,
    touchedPaths,
    totalAdded,
    totalRemoved
  }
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
export { extractChatFileActivity, formatByteSize, normalizeWorkspaceRelativePath, splitDisplayPath }
