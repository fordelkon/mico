import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { ChatProviderMessage, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'
import type { ChatMessage } from '@mico/protocol'
import { type BranchOptions, ROLLBACK_ENTRY, SessionTree } from './session-tree'
import type {
  BranchSummaryTreeEntry,
  CompactionTreeEntry,
  ContextEditTreeEntry,
  LabelTreeEntry,
  MessageTreeEntry,
  MetadataTreeEntry,
  SessionTreeEntry,
  SessionTreeOptions
} from './types'

const NodeErrorSchema = z.object({ code: z.string() })

type JsonlSessionStoreOptions = Pick<
  SessionTreeOptions,
  'id' | 'cwd' | 'title' | 'createId' | 'now'
>

/** Append-only Pi-style JSONL persistence wrapper around SessionTree with lazy disk creation. */
class JsonlSessionStore {
  private readonly _filePath: string
  private readonly _tree: SessionTree
  private persisted: boolean
  private needsLeadingNewline: boolean
  private readonly deferredEntries: SessionTreeEntry[] = []
  private writeQueue: Promise<void> = Promise.resolve()

  private constructor(
    filePath: string,
    tree: SessionTree,
    persisted: boolean,
    needsLeadingNewline: boolean
  ) {
    this._filePath = filePath
    this._tree = tree
    this.persisted = persisted
    this.needsLeadingNewline = needsLeadingNewline
  }

  static async open(
    filePath: string,
    options: JsonlSessionStoreOptions = {}
  ): Promise<JsonlSessionStore> {
    try {
      const content = await readFile(filePath, 'utf8')
      const tree = SessionTree.fromJsonl(content, {
        createId: options.createId,
        now: options.now
      })
      const needsLeadingNewline = content.length > 0 && !content.endsWith('\n')
      return new JsonlSessionStore(filePath, tree, true, needsLeadingNewline)
    } catch (error) {
      const parsed = NodeErrorSchema.safeParse(error)
      if (parsed.success && parsed.data.code === 'ENOENT') {
        const tree = new SessionTree(options)
        return new JsonlSessionStore(filePath, tree, false, false)
      }
      throw error
    }
  }

  get tree(): SessionTree {
    return this._tree
  }

  get filePath(): string {
    return this._filePath
  }

  flush(): Promise<void> {
    return this.enqueue(async () => {
      if (this.persisted) return
      await this.writeInitialFile()
    })
  }

  async appendMessage(
    message: ChatProviderMessage,
    extra?: { displayMessage?: ChatMessage; requestId?: string }
  ): Promise<MessageTreeEntry> {
    return this.enqueueEntry(this._tree.appendMessage(message, extra))
  }

  async appendCompaction(
    input: Omit<CompactionTreeEntry, 'type' | 'id' | 'parentId' | 'timestamp'>
  ): Promise<CompactionTreeEntry> {
    return this.enqueueEntry(this._tree.appendCompaction(input))
  }

  async appendBranchSummary(
    input: Omit<BranchSummaryTreeEntry, 'type' | 'id' | 'parentId' | 'timestamp'>
  ): Promise<BranchSummaryTreeEntry> {
    return this.enqueueEntry(this._tree.appendBranchSummary(input))
  }

  async appendContextEdit(
    targetId: string,
    replacement: ChatProviderMessage | null
  ): Promise<ContextEditTreeEntry> {
    return this.enqueueEntry(this._tree.appendContextEdit(targetId, replacement))
  }

  async appendLabel(targetId: string, label: string): Promise<LabelTreeEntry> {
    return this.enqueueEntry(this._tree.appendLabel(targetId, label))
  }

  async appendMetadata(key: string, value: JsonValue): Promise<MetadataTreeEntry> {
    return this.enqueueEntry(this._tree.appendMetadata(key, value))
  }

  /** Switch the leaf synchronously. Only a new summary requires a queued write. */
  branch(
    entryId: string | null,
    options?: BranchOptions
  ): Promise<BranchSummaryTreeEntry> | undefined {
    const summary = this._tree.branch(entryId, options)
    return summary && this.enqueueEntry(summary)
  }

  buildReplayMessages(leafId?: string | null): ChatProviderMessage[] {
    return this._tree.buildReplayMessages(leafId)
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(operation, operation)
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async writeInitialFile(trailingEntry?: SessionTreeEntry): Promise<void> {
    const lines = [JSON.stringify(this._tree.header)]
    for (const entry of this.deferredEntries) {
      if (this._tree.getEntry(entry.id) !== undefined) {
        lines.push(JSON.stringify(entry))
      }
    }
    if (trailingEntry !== undefined) {
      lines.push(JSON.stringify(trailingEntry))
    }
    await mkdir(dirname(this._filePath), { recursive: true })
    await writeFile(this._filePath, `${lines.join('\n')}\n`, 'utf8')
    this.deferredEntries.length = 0
    this.persisted = true
    this.needsLeadingNewline = false
  }

  private enqueueEntry<T extends SessionTreeEntry>(entry: T): Promise<T> {
    return this.enqueue(() => this.persistAppendedEntry(entry))
  }

  private async persistAppendedEntry<T extends SessionTreeEntry>(entry: T): Promise<T> {
    if (this._tree.getEntry(entry.id) === undefined) {
      throw new Error(`Session entry was rolled back before persistence: ${entry.id}`)
    }
    try {
      if (!this.persisted) {
        if (entry.type !== 'message') {
          this.deferredEntries.push(entry)
          return entry
        }
        await this.writeInitialFile(entry)
        return entry
      }
      const prefix = this.needsLeadingNewline ? '\n' : ''
      await appendFile(this._filePath, `${prefix}${JSON.stringify(entry)}\n`, 'utf8')
      this.needsLeadingNewline = false
      return entry
    } catch (error) {
      this._tree[ROLLBACK_ENTRY](entry.id)
      throw error
    }
  }
}

export { JsonlSessionStore }
