import type { ChatProviderMessage, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'
import type { ChatMessage } from '../contracts/chat'
import { extractFileOperations } from '../context/compaction/cut-point'
import { toProviderCheckpointContext } from '../context/provider-messages'
import {
  type BranchSummaryTreeEntry,
  type CompactionTreeEntry,
  type ContextEditTreeEntry,
  type LabelTreeEntry,
  type MessageTreeEntry,
  type MetadataTreeEntry,
  type SessionTreeEntry,
  SessionTreeEntrySchema,
  type SessionTreeHeader,
  SessionTreeHeaderSchema,
  type SessionTreeOptions
} from './types'

/** One projected replay message paired with its originating session tree entry ID. */
type SessionReplayBinding = {
  entryId: string
  message: ChatProviderMessage
}

/** Abandoned entries collected between an old leaf and its LCA with a target branch entry. */
type AbandonedBranchCollection = {
  commonAncestorId: string | null
  entries: SessionTreeEntry[]
}

/** Deterministic summary of an abandoned branch ready for `appendBranchSummary`. */
type AbandonedBranchSummary = {
  summary: string
  readFiles: string[]
  modifiedFiles: string[]
}

/** Options controlling optional dead-end lesson injection when switching branches. */
type BranchOptions = {
  lesson?: string
  summarizeAbandonedBranch?: boolean
}

const MAX_BRANCH_SUMMARY_CHARS = 2_000
const MAX_BRANCH_ACTIONS = 8
const MAX_BRANCH_FAILURES = 6
const MAX_BRANCH_FILES = 12

const ToolSummaryArgSchema = z.object({
  file_path: z.string().min(1).optional(),
  command: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  pattern: z.string().min(1).optional()
})

function truncateInline(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`
}

function formatToolCallAction(toolName: string, argumentsJson: string): string {
  try {
    const parsed = ToolSummaryArgSchema.safeParse(JSON.parse(argumentsJson))
    if (parsed.success) {
      const target =
        parsed.data.file_path ?? parsed.data.command ?? parsed.data.pattern ?? parsed.data.path
      if (target) {
        return `${toolName}(${truncateInline(target, 72)})`
      }
    }
  } catch {
    // Fall back to tool name alone if argumentsJson is malformed.
  }
  return `${toolName}()`
}

function summarizeAbandonedBranch(
  entries: readonly SessionTreeEntry[],
  options?: { lesson?: string; includeDetails?: boolean }
): AbandonedBranchSummary | null {
  const trimmedLesson = options?.lesson?.trim() ?? ''
  const includeDetails = options?.includeDetails ?? true
  if (!trimmedLesson && (!includeDetails || entries.length === 0)) {
    return null
  }

  const messages: ChatProviderMessage[] = []
  const readSet = new Set<string>()
  const modifiedSet = new Set<string>()
  for (const entry of entries) {
    if (entry.type === 'message') {
      messages.push(entry.message)
    } else if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      for (const file of entry.readFiles ?? []) readSet.add(file)
      for (const file of entry.modifiedFiles ?? []) modifiedSet.add(file)
    }
  }

  const extractedOps = extractFileOperations(messages)
  for (const file of extractedOps.readFiles) readSet.add(file)
  for (const file of extractedOps.modifiedFiles) modifiedSet.add(file)
  const modifiedFiles = [...modifiedSet].sort()
  const readFiles = [...readSet].filter((file) => !modifiedSet.has(file)).sort()

  const sections: string[] = []
  if (trimmedLesson) {
    sections.push(`Dead-end lesson: ${trimmedLesson}`)
  }

  if (includeDetails && entries.length > 0) {
    const actions: string[] = []
    const seenActions = new Set<string>()
    const failures: string[] = []
    const seenFailures = new Set<string>()
    let lastAssistantNote = ''

    for (const message of messages) {
      if (message.role === 'assistant') {
        const textParts: string[] = []
        for (const part of message.parts) {
          if (part.type === 'tool-call') {
            const label = formatToolCallAction(part.toolName, part.argumentsJson)
            if (!seenActions.has(label) && actions.length < MAX_BRANCH_ACTIONS) {
              seenActions.add(label)
              actions.push(label)
            }
          } else if (part.type === 'text' && part.text.trim()) {
            textParts.push(part.text)
          }
        }
        if (textParts.length > 0) {
          lastAssistantNote = truncateInline(textParts.join(' '), 180)
        }
      } else if (message.role === 'tool') {
        for (const part of message.parts) {
          if (!part.isError) continue
          const firstLine =
            part.output
              .split(/\r?\n/)
              .map((line) => line.trim())
              .find((line) => line.length > 0) ?? 'failed'
          const label = `${part.toolName}: ${truncateInline(firstLine, 140)}`
          if (!seenFailures.has(label) && failures.length < MAX_BRANCH_FAILURES) {
            seenFailures.add(label)
            failures.push(label)
          }
        }
      }
    }

    const detailLines: string[] = [
      `Abandoned branch (${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}):`
    ]
    if (modifiedFiles.length > 0) {
      detailLines.push(`- Modified files: ${modifiedFiles.slice(0, MAX_BRANCH_FILES).join(', ')}`)
    }
    if (readFiles.length > 0) {
      detailLines.push(`- Read files: ${readFiles.slice(0, MAX_BRANCH_FILES).join(', ')}`)
    }
    if (failures.length > 0) {
      detailLines.push('- Tool failures:')
      for (const failure of failures) {
        detailLines.push(`  - ${failure}`)
      }
    }
    if (actions.length > 0) {
      detailLines.push(`- Actions attempted: ${actions.join(', ')}`)
    }
    if (lastAssistantNote) {
      detailLines.push(`- Last assistant note: ${lastAssistantNote}`)
    }
    detailLines.push(
      'Avoid repeating this failed approach; adjust your strategy using these observations.'
    )
    sections.push(detailLines.join('\n'))
  }

  let summary = sections.join('\n\n')
  if (summary.length > MAX_BRANCH_SUMMARY_CHARS) {
    summary = `${summary.slice(0, MAX_BRANCH_SUMMARY_CHARS - 15).trimEnd()}\n[...truncated]`
  }

  return { summary, readFiles, modifiedFiles }
}

/** Internal rollback hook used by file-backed stores if an incremental disk write fails. */
const ROLLBACK_ENTRY = Symbol('SessionTree.rollbackEntry')

function parseJsonLine(line: string, lineNumber: number): JsonValue {
  try {
    return JSON.parse(line)
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Invalid JSON'
    throw new Error(`Invalid JSONL at line ${lineNumber}: ${detail}`, { cause: error })
  }
}

class SessionTree {
  private readonly _header: SessionTreeHeader
  private readonly createId: () => string
  private readonly now: () => number
  private readonly entriesById = new Map<string, SessionTreeEntry>()
  private readonly orderedEntries: SessionTreeEntry[] = []
  private readonly childrenByParentId = new Map<string | null, SessionTreeEntry[]>()
  private currentLeafId: string | null = null

  constructor(options: SessionTreeOptions = {}) {
    this.createId = options.createId ?? (() => crypto.randomUUID())
    this.now = options.now ?? (() => Date.now())
    const header: SessionTreeHeader = {
      type: 'session',
      version: 1,
      id: options.id ?? this.createId(),
      cwd: options.cwd ?? null,
      createdAt: options.createdAt ?? this.now()
    }
    if (options.title !== undefined) header.title = options.title
    this._header = header
  }

  get header(): SessionTreeHeader {
    return { ...this._header }
  }

  get leafId(): string | null {
    return this.currentLeafId
  }

  get size(): number {
    return this.orderedEntries.length
  }

  appendMessage(
    message: ChatProviderMessage,
    extra?: { displayMessage?: ChatMessage; requestId?: string }
  ): MessageTreeEntry {
    const entry: MessageTreeEntry = {
      type: 'message',
      id: this.createId(),
      parentId: this.currentLeafId,
      timestamp: this.now(),
      message: structuredClone(message)
    }
    if (extra?.displayMessage !== undefined) {
      entry.displayMessage = structuredClone(extra.displayMessage)
    }
    if (extra?.requestId !== undefined) {
      entry.requestId = extra.requestId
    }
    return this.insertEntry(entry)
  }

  appendCompaction(
    input: Omit<CompactionTreeEntry, 'type' | 'id' | 'parentId' | 'timestamp'>
  ): CompactionTreeEntry {
    if (input.firstKeptEntryId !== null && !this.entriesById.has(input.firstKeptEntryId)) {
      throw new Error(`First kept session entry does not exist: ${input.firstKeptEntryId}`)
    }
    const entry: CompactionTreeEntry = {
      type: 'compaction',
      id: this.createId(),
      parentId: this.currentLeafId,
      timestamp: this.now(),
      summary: input.summary,
      firstKeptEntryId: input.firstKeptEntryId,
      tokensBefore: input.tokensBefore,
      trigger: input.trigger
    }
    if (input.readFiles !== undefined) entry.readFiles = [...input.readFiles]
    if (input.modifiedFiles !== undefined) entry.modifiedFiles = [...input.modifiedFiles]
    if (input.pinnedConstraints !== undefined) {
      entry.pinnedConstraints = [...input.pinnedConstraints]
    }
    return this.insertEntry(entry)
  }

  appendBranchSummary(
    input: Omit<BranchSummaryTreeEntry, 'type' | 'id' | 'parentId' | 'timestamp'>
  ): BranchSummaryTreeEntry {
    const entry: BranchSummaryTreeEntry = {
      type: 'branch_summary',
      id: this.createId(),
      parentId: this.currentLeafId,
      timestamp: this.now(),
      fromId: input.fromId,
      summary: input.summary
    }
    if (input.readFiles !== undefined) entry.readFiles = [...input.readFiles]
    if (input.modifiedFiles !== undefined) entry.modifiedFiles = [...input.modifiedFiles]
    return this.insertEntry(entry)
  }

  appendContextEdit(
    targetId: string,
    replacement: ChatProviderMessage | null
  ): ContextEditTreeEntry {
    if (!this.entriesById.has(targetId)) {
      throw new Error(`Context edit target entry does not exist: ${targetId}`)
    }
    const entry: ContextEditTreeEntry = {
      type: 'context_edit',
      id: this.createId(),
      parentId: this.currentLeafId,
      timestamp: this.now(),
      targetId,
      replacement: replacement === null ? null : structuredClone(replacement)
    }
    return this.insertEntry(entry)
  }

  appendLabel(targetId: string, label: string): LabelTreeEntry {
    if (!this.entriesById.has(targetId)) {
      throw new Error(`Label target entry does not exist: ${targetId}`)
    }
    const entry: LabelTreeEntry = {
      type: 'label',
      id: this.createId(),
      parentId: this.currentLeafId,
      timestamp: this.now(),
      targetId,
      label
    }
    return this.insertEntry(entry)
  }

  appendMetadata(key: string, value: JsonValue): MetadataTreeEntry {
    const entry: MetadataTreeEntry = {
      type: 'metadata',
      id: this.createId(),
      parentId: this.currentLeafId,
      timestamp: this.now(),
      key,
      value: structuredClone(value)
    }
    return this.insertEntry(entry)
  }

  /**
   * Collects entries on the branch ending at `fromLeafId` back to the lowest common ancestor
   * shared with `targetEntryId`, returned in chronological order.
   */
  collectAbandonedBranch(
    fromLeafId: string | null,
    targetEntryId: string | null
  ): AbandonedBranchCollection {
    if (fromLeafId === null || fromLeafId === targetEntryId) {
      return {
        commonAncestorId: fromLeafId === targetEntryId ? targetEntryId : null,
        entries: []
      }
    }

    const targetAncestors = new Set<string>()
    if (targetEntryId !== null) {
      let cursor: string | null = targetEntryId
      while (cursor !== null && !targetAncestors.has(cursor)) {
        const entry = this.entriesById.get(cursor)
        if (!entry) break
        targetAncestors.add(cursor)
        cursor = entry.parentId
      }
    }

    const abandoned: SessionTreeEntry[] = []
    const visited = new Set<string>()
    let commonAncestorId: string | null = null
    let cursor: string | null = fromLeafId
    while (cursor !== null && !visited.has(cursor)) {
      if (targetAncestors.has(cursor)) {
        commonAncestorId = cursor
        break
      }
      const entry = this.entriesById.get(cursor)
      if (!entry) break
      visited.add(cursor)
      abandoned.push(entry)
      cursor = entry.parentId
    }

    abandoned.reverse()
    return { commonAncestorId, entries: abandoned }
  }

  branch(entryId: string | null, options?: BranchOptions): BranchSummaryTreeEntry | undefined {
    if (entryId !== null && !this.entriesById.has(entryId)) {
      throw new Error(`Session tree entry does not exist: ${entryId}`)
    }
    const previousLeafId = this.currentLeafId
    const wantsSummary = Boolean(options?.lesson?.trim() || options?.summarizeAbandonedBranch)
    const abandoned = wantsSummary
      ? this.collectAbandonedBranch(previousLeafId, entryId)
      : undefined
    this.currentLeafId = entryId

    if (!wantsSummary || !abandoned) return undefined
    const built = summarizeAbandonedBranch(abandoned.entries, {
      lesson: options?.lesson,
      includeDetails: options?.summarizeAbandonedBranch === true
    })
    if (!built) return undefined

    const summaryInput: Omit<BranchSummaryTreeEntry, 'type' | 'id' | 'parentId' | 'timestamp'> = {
      fromId: previousLeafId ?? entryId ?? 'root',
      summary: built.summary
    }
    if (built.readFiles.length > 0) summaryInput.readFiles = built.readFiles
    if (built.modifiedFiles.length > 0) summaryInput.modifiedFiles = built.modifiedFiles
    return this.appendBranchSummary(summaryInput)
  }

  getEntry(id: string): SessionTreeEntry | undefined {
    return this.entriesById.get(id)
  }

  getBranch(leafId?: string | null): SessionTreeEntry[] {
    const targetLeafId = leafId === undefined ? this.currentLeafId : leafId
    if (targetLeafId === null) return []
    const path: SessionTreeEntry[] = []
    const visited = new Set<string>()
    let cursor: string | null = targetLeafId
    while (cursor !== null) {
      if (visited.has(cursor)) break
      const entry = this.entriesById.get(cursor)
      if (!entry) break
      visited.add(cursor)
      path.push(entry)
      cursor = entry.parentId
    }
    path.reverse()
    return path
  }

  getChildren(parentId: string | null): SessionTreeEntry[] {
    return [...(this.childrenByParentId.get(parentId) ?? [])]
  }

  getLeaves(): SessionTreeEntry[] {
    return this.orderedEntries.filter(
      (entry) => (this.childrenByParentId.get(entry.id)?.length ?? 0) === 0
    )
  }

  getLabel(targetId: string): string | undefined {
    const branch = this.getBranch()
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index]
      if (entry.type === 'label' && entry.targetId === targetId) {
        return entry.label
      }
    }
    for (let index = this.orderedEntries.length - 1; index >= 0; index -= 1) {
      const entry = this.orderedEntries[index]
      if (entry.type === 'label' && entry.targetId === targetId) {
        return entry.label
      }
    }
    return undefined
  }

  buildReplayBindings(leafId?: string | null): SessionReplayBinding[] {
    const path = this.getBranch(leafId)
    if (path.length === 0) return []

    const contextEdits = new Map<string, ChatProviderMessage | null>()
    for (const entry of path) {
      if (entry.type === 'context_edit') {
        contextEdits.set(entry.targetId, entry.replacement)
      }
    }

    const bindings: SessionReplayBinding[] = []
    const emitWithEdit = (
      entryId: string,
      fallback: ChatProviderMessage,
      stripOpenAiContinuation: boolean
    ): void => {
      let source: ChatProviderMessage | null | undefined = fallback
      if (contextEdits.has(entryId)) {
        source = contextEdits.get(entryId)
      }
      if (source === null || source === undefined) return
      const message = structuredClone(source)
      if (
        stripOpenAiContinuation &&
        message.role === 'assistant' &&
        message.replay?.provider === 'openai-responses'
      ) {
        delete message.replay
      }
      bindings.push({ entryId, message })
    }

    const emitContentEntry = (entry: SessionTreeEntry, stripOpenAiContinuation: boolean): void => {
      if (entry.type === 'message') {
        emitWithEdit(entry.id, entry.message, stripOpenAiContinuation)
      } else if (entry.type === 'branch_summary') {
        emitWithEdit(
          entry.id,
          {
            role: 'user',
            parts: [{ type: 'text', text: `[Branch summary]\n${entry.summary}` }]
          },
          stripOpenAiContinuation
        )
      }
    }

    let latestCompactionIndex = -1
    for (let index = path.length - 1; index >= 0; index -= 1) {
      if (path[index].type === 'compaction') {
        latestCompactionIndex = index
        break
      }
    }

    if (latestCompactionIndex === -1) {
      for (const entry of path) {
        emitContentEntry(entry, false)
      }
      return bindings
    }

    const compaction = path[latestCompactionIndex]
    if (compaction.type === 'compaction') {
      emitWithEdit(compaction.id, toProviderCheckpointContext(compaction.summary), false)

      if (compaction.firstKeptEntryId !== null) {
        let keptStartIndex = -1
        for (let index = 0; index < latestCompactionIndex; index += 1) {
          if (path[index].id === compaction.firstKeptEntryId) {
            keptStartIndex = index
            break
          }
        }
        if (keptStartIndex !== -1) {
          for (let index = keptStartIndex; index < latestCompactionIndex; index += 1) {
            // Responses continuation IDs inherit the full provider chain, including covered history.
            // Strip pre-compaction IDs from the retained tail while preserving reasoning and metadata.
            emitContentEntry(path[index], true)
          }
        }
      }
    }

    for (let index = latestCompactionIndex + 1; index < path.length; index += 1) {
      emitContentEntry(path[index], false)
    }

    return bindings
  }

  buildReplayMessages(leafId?: string | null): ChatProviderMessage[] {
    return this.buildReplayBindings(leafId).map((binding) => binding.message)
  }

  serializeJsonl(): string {
    const lines = [JSON.stringify(this._header)]
    for (const entry of this.orderedEntries) {
      lines.push(JSON.stringify(entry))
    }
    return `${lines.join('\n')}\n`
  }

  static fromJsonl(
    jsonl: string,
    options: Pick<SessionTreeOptions, 'createId' | 'now'> = {}
  ): SessionTree {
    const rawLines = jsonl
      .split(/\r?\n/)
      .map((line, index) => ({ line: line.trim(), lineNumber: index + 1 }))
      .filter((item) => item.line.length > 0)

    if (rawLines.length === 0) {
      throw new Error('Cannot parse empty session JSONL: missing session header.')
    }

    const headerRaw = parseJsonLine(rawLines[0].line, rawLines[0].lineNumber)
    const header = SessionTreeHeaderSchema.parse(headerRaw)

    const treeOptions: SessionTreeOptions = {
      id: header.id,
      cwd: header.cwd,
      createdAt: header.createdAt
    }
    if (header.title !== undefined) treeOptions.title = header.title
    if (options.createId !== undefined) treeOptions.createId = options.createId
    if (options.now !== undefined) treeOptions.now = options.now

    const tree = new SessionTree(treeOptions)

    for (let index = 1; index < rawLines.length; index += 1) {
      const { line, lineNumber } = rawLines[index]
      const parsed = SessionTreeEntrySchema.parse(parseJsonLine(line, lineNumber))
      if (parsed.type === 'compaction' && parsed.firstKeptEntryId !== null) {
        if (!tree.entriesById.has(parsed.firstKeptEntryId)) {
          throw new Error(
            `Invalid compaction entry at line ${lineNumber}: missing firstKeptEntryId ${parsed.firstKeptEntryId}`
          )
        }
      }
      if (parsed.type === 'context_edit' || parsed.type === 'label') {
        if (!tree.entriesById.has(parsed.targetId)) {
          throw new Error(
            `Invalid ${parsed.type} entry at line ${lineNumber}: missing targetId ${parsed.targetId}`
          )
        }
      }
      tree.insertEntry(parsed)
    }

    return tree
  }

  [ROLLBACK_ENTRY](entryId: string, previousLeafId: string | null): void {
    if (!this.entriesById.has(entryId)) return

    const removedIds = new Set<string>([entryId])
    for (const candidate of this.orderedEntries) {
      if (removedIds.has(candidate.id)) continue
      const dependsOnRemoved =
        (candidate.parentId !== null && removedIds.has(candidate.parentId)) ||
        ((candidate.type === 'label' || candidate.type === 'context_edit') &&
          removedIds.has(candidate.targetId)) ||
        (candidate.type === 'compaction' &&
          candidate.firstKeptEntryId !== null &&
          removedIds.has(candidate.firstKeptEntryId))
      if (dependsOnRemoved) {
        removedIds.add(candidate.id)
      }
    }

    for (const id of removedIds) {
      const removed = this.entriesById.get(id)
      this.entriesById.delete(id)
      this.childrenByParentId.delete(id)
      if (removed && (removed.parentId === null || !removedIds.has(removed.parentId))) {
        const siblings = this.childrenByParentId.get(removed.parentId)
        if (siblings) {
          const remaining = siblings.filter((sibling) => !removedIds.has(sibling.id))
          if (remaining.length === 0) this.childrenByParentId.delete(removed.parentId)
          else this.childrenByParentId.set(removed.parentId, remaining)
        }
      }
    }

    let writeIndex = 0
    for (let readIndex = 0; readIndex < this.orderedEntries.length; readIndex += 1) {
      const entry = this.orderedEntries[readIndex]
      if (!removedIds.has(entry.id)) {
        this.orderedEntries[writeIndex] = entry
        writeIndex += 1
      }
    }
    this.orderedEntries.length = writeIndex

    if (this.currentLeafId !== null && removedIds.has(this.currentLeafId)) {
      this.currentLeafId =
        previousLeafId !== null && this.entriesById.has(previousLeafId) ? previousLeafId : null
    }
  }

  private insertEntry<T extends SessionTreeEntry>(entry: T): T {
    if (this.entriesById.has(entry.id)) {
      throw new Error(`Duplicate session tree entry id: ${entry.id}`)
    }
    if (entry.parentId !== null && !this.entriesById.has(entry.parentId)) {
      throw new Error(`Parent session tree entry does not exist: ${entry.parentId}`)
    }
    this.entriesById.set(entry.id, entry)
    this.orderedEntries.push(entry)
    const siblings = this.childrenByParentId.get(entry.parentId)
    if (siblings) siblings.push(entry)
    else this.childrenByParentId.set(entry.parentId, [entry])
    this.currentLeafId = entry.id
    return entry
  }
}

export type {
  AbandonedBranchCollection,
  AbandonedBranchSummary,
  BranchOptions,
  SessionReplayBinding
}
export { ROLLBACK_ENTRY, SessionTree, summarizeAbandonedBranch }
