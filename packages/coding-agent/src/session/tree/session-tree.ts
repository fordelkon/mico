import type { ChatProviderMessage, JsonValue } from '@mico/ai-providers'
import type { ChatMessage } from '@mico/protocol'
import { toProviderCheckpointContext } from '../../context/assembly/provider-messages'
import { summarizeAbandonedBranch } from './branch-summary'
import {
  type BranchSummaryTreeEntry,
  type CompactionTreeEntry,
  type LabelTreeEntry,
  type MessageTreeEntry,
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

/** Options controlling optional dead-end lesson injection when switching branches. */
type BranchOptions = {
  lesson?: string
  summarizeAbandonedBranch?: boolean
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

function findLatestLabel(
  entries: readonly SessionTreeEntry[],
  targetId: string
): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry.type === 'label' && entry.targetId === targetId) {
      return entry.label
    }
  }
  return undefined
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
    let targetCursor: string | null = targetEntryId
    while (targetCursor !== null && !targetAncestors.has(targetCursor)) {
      const entry = this.entriesById.get(targetCursor)
      if (!entry) break
      targetAncestors.add(targetCursor)
      targetCursor = entry.parentId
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
    this.currentLeafId = entryId

    const wantsSummary = Boolean(options?.lesson?.trim() || options?.summarizeAbandonedBranch)
    if (!wantsSummary) return undefined

    const abandoned = this.collectAbandonedBranch(previousLeafId, entryId)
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
    return (
      findLatestLabel(this.getBranch(), targetId) ?? findLatestLabel(this.orderedEntries, targetId)
    )
  }

  buildReplayBindings(leafId?: string | null): SessionReplayBinding[] {
    const path = this.getBranch(leafId)
    if (path.length === 0) return []

    const bindings: SessionReplayBinding[] = []
    const emitMessage = (
      entryId: string,
      source: ChatProviderMessage,
      stripOpenAiContinuation: boolean
    ): void => {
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
        emitMessage(entry.id, entry.message, stripOpenAiContinuation)
      } else if (entry.type === 'branch_summary') {
        emitMessage(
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
      emitMessage(compaction.id, toProviderCheckpointContext(compaction.summary), false)

      if (compaction.firstKeptEntryId !== null) {
        const keptStartIndex = path.findIndex(
          (entry, index) =>
            index < latestCompactionIndex && entry.id === compaction.firstKeptEntryId
        )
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
      if (parsed.type === 'label') {
        if (!tree.entriesById.has(parsed.targetId)) {
          throw new Error(
            `Invalid label entry at line ${lineNumber}: missing targetId ${parsed.targetId}`
          )
        }
      }
      tree.insertEntry(parsed)
    }

    return tree
  }

  [ROLLBACK_ENTRY](entryId: string): void {
    const failed = this.entriesById.get(entryId)
    if (!failed) return

    const removedIds = new Set<string>([entryId])
    for (const candidate of this.orderedEntries) {
      if (removedIds.has(candidate.id)) continue
      const dependsOnRemoved =
        (candidate.parentId !== null && removedIds.has(candidate.parentId)) ||
        (candidate.type === 'label' && removedIds.has(candidate.targetId)) ||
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
      this.currentLeafId = failed.parentId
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

export type { BranchOptions }
export { ROLLBACK_ENTRY, SessionTree }
