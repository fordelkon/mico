import { randomUUID } from 'node:crypto'
import type { ChatProviderMessage } from '@mico/ai-providers'
import { JsonlSessionStore, type JsonlSessionStoreOptions } from '../session/jsonl-session-store'
import { type BranchOptions, SessionTree } from '../session/session-tree'
import type { SessionTreeEntry, SessionTreeOptions } from '../session/types'
import type {
  BeginCompactionInput,
  BeginTurnInput,
  CompactionHandle,
  KernelSessionEntry,
  KernelSessionStore,
  SessionSnapshot,
  SessionTreeView,
  TurnHandle
} from './types'

function createReadOnlyTreeView(tree: SessionTree): SessionTreeView {
  return {
    get header() {
      return tree.header
    },
    get leafId() {
      return tree.leafId
    },
    get size() {
      return tree.size
    },
    getEntry: (id) => structuredClone(tree.getEntry(id)),
    getBranch: (leafId) => structuredClone(tree.getBranch(leafId)),
    getChildren: (parentId) => structuredClone(tree.getChildren(parentId)),
    getLeaves: () => structuredClone(tree.getLeaves()),
    getLabel: (id) => tree.getLabel(id)
  }
}

function appendToTree(tree: SessionTree, entry: KernelSessionEntry): SessionTreeEntry {
  switch (entry.type) {
    case 'message':
      return tree.appendMessage(
        entry.message,
        entry.requestId !== undefined ? { requestId: entry.requestId } : undefined
      )
    case 'compaction': {
      const compactionInput: Parameters<SessionTree['appendCompaction']>[0] = {
        summary: entry.summary,
        firstKeptEntryId: entry.firstKeptEntryId,
        tokensBefore: entry.tokensBefore,
        trigger: entry.trigger
      }
      if (entry.readFiles !== undefined) compactionInput.readFiles = [...entry.readFiles]
      if (entry.modifiedFiles !== undefined)
        compactionInput.modifiedFiles = [...entry.modifiedFiles]
      if (entry.pinnedConstraints !== undefined) {
        compactionInput.pinnedConstraints = [...entry.pinnedConstraints]
      }
      return tree.appendCompaction(compactionInput)
    }
    case 'context_edit':
      return tree.appendContextEdit(entry.targetEntryId, entry.replacement)
    case 'branch_summary': {
      const summaryInput: Parameters<SessionTree['appendBranchSummary']>[0] = {
        fromId: entry.fromEntryId,
        summary: entry.summary
      }
      if (entry.readFiles !== undefined) summaryInput.readFiles = [...entry.readFiles]
      if (entry.modifiedFiles !== undefined) summaryInput.modifiedFiles = [...entry.modifiedFiles]
      return tree.appendBranchSummary(summaryInput)
    }
    case 'custom':
      return tree.appendMetadata(entry.namespace, entry.data)
    case 'label':
      return tree.appendLabel(entry.targetEntryId, entry.label)
  }
}

function createTurnHandleFromAppend(
  appendMessage: (message: ChatProviderMessage) => Promise<void> | void,
  input: BeginTurnInput
): TurnHandle {
  const turnId = randomUUID()
  let userPersisted = false
  const persistedSteps = new Set<number>()
  const pendingToolsByStep = new Map<number, ChatProviderMessage>()

  const ensureUserMessage = async (): Promise<void> => {
    if (userPersisted) return
    userPersisted = true
    await appendMessage(input.userMessage)
  }

  return {
    turnId,
    async commit(result): Promise<void> {
      await ensureUserMessage()
      for (const step of result.steps) {
        if (persistedSteps.has(step.index)) continue
        persistedSteps.add(step.index)
        await appendMessage(step.assistant)
        if (step.toolResults.length > 0) {
          await appendMessage({ role: 'tool', parts: step.toolResults })
        }
      }
      pendingToolsByStep.clear()
    },
    async abort(partial): Promise<void> {
      if (!partial?.steps?.length) return
      await ensureUserMessage()
      for (const step of partial.steps) {
        if (persistedSteps.has(step.index)) continue
        persistedSteps.add(step.index)
        await appendMessage(step.assistant)
        if (step.toolResults.length > 0) {
          await appendMessage({ role: 'tool', parts: step.toolResults })
        }
      }
    },
    fail(): void {
      pendingToolsByStep.clear()
    }
  }
}

interface MemorySessionStoreOptions extends SessionTreeOptions {
  readonly initialMessages?: readonly ChatProviderMessage[]
}

/** Minimal in-memory `KernelSessionStore` (~100 LoC over `SessionTree`). */
function createMemorySessionStore(options: MemorySessionStoreOptions = {}): KernelSessionStore {
  const createTree = (): SessionTree => {
    const next = new SessionTree(options)
    if (options.initialMessages) {
      for (const message of options.initialMessages) next.appendMessage(message)
    }
    return next
  }

  let tree = createTree()

  return {
    get id(): string {
      return tree.header.id
    },
    loadSnapshot(): SessionSnapshot {
      return {
        messages: tree.buildReplayMessages(),
        leafId: tree.leafId,
        tree: createReadOnlyTreeView(tree)
      }
    },
    append(entry): SessionTreeEntry {
      return appendToTree(tree, entry)
    },
    setLeaf(entryId, branchOptions?: BranchOptions): void {
      tree.branch(entryId, branchOptions)
    },
    beginTurn(input): TurnHandle {
      return createTurnHandleFromAppend((message) => {
        tree.appendMessage(message)
      }, input)
    },
    beginCompaction(_input: BeginCompactionInput): CompactionHandle {
      return {
        compactionId: randomUUID(),
        accept: (entry) => {
          appendToTree(tree, entry)
        },
        cancel: () => {}
      }
    },
    hasUnsettledToolOutcomes(): boolean {
      return false
    },
    reset(): void {
      tree = new SessionTree({ id: tree.header.id, cwd: tree.header.cwd })
    }
  }
}

/** Append-only Pi-style JSONL `KernelSessionStore` wrapping `JsonlSessionStore`. */
async function createJsonlSessionStore(
  filePath: string,
  options: JsonlSessionStoreOptions = {}
): Promise<KernelSessionStore & { readonly filePath: string }> {
  const jsonl = await JsonlSessionStore.open(filePath, options)

  const appendAsync = async (entry: KernelSessionEntry): Promise<SessionTreeEntry> => {
    switch (entry.type) {
      case 'message':
        return jsonl.appendMessage(
          entry.message,
          entry.requestId !== undefined ? { requestId: entry.requestId } : undefined
        )
      case 'compaction': {
        const compactionInput: Parameters<JsonlSessionStore['appendCompaction']>[0] = {
          summary: entry.summary,
          firstKeptEntryId: entry.firstKeptEntryId,
          tokensBefore: entry.tokensBefore,
          trigger: entry.trigger
        }
        if (entry.readFiles !== undefined) compactionInput.readFiles = [...entry.readFiles]
        if (entry.modifiedFiles !== undefined)
          compactionInput.modifiedFiles = [...entry.modifiedFiles]
        if (entry.pinnedConstraints !== undefined) {
          compactionInput.pinnedConstraints = [...entry.pinnedConstraints]
        }
        return jsonl.appendCompaction(compactionInput)
      }
      case 'context_edit':
        return jsonl.appendContextEdit(entry.targetEntryId, entry.replacement)
      case 'branch_summary': {
        const summaryInput: Parameters<JsonlSessionStore['appendBranchSummary']>[0] = {
          fromId: entry.fromEntryId,
          summary: entry.summary
        }
        if (entry.readFiles !== undefined) summaryInput.readFiles = [...entry.readFiles]
        if (entry.modifiedFiles !== undefined) summaryInput.modifiedFiles = [...entry.modifiedFiles]
        return jsonl.appendBranchSummary(summaryInput)
      }
      case 'custom':
        return jsonl.appendMetadata(entry.namespace, entry.data)
      case 'label':
        return jsonl.appendLabel(entry.targetEntryId, entry.label)
    }
  }

  return {
    get id(): string {
      return jsonl.tree.header.id
    },
    get filePath(): string {
      return jsonl.filePath
    },
    loadSnapshot(): SessionSnapshot {
      return {
        messages: jsonl.buildReplayMessages(),
        leafId: jsonl.tree.leafId,
        tree: createReadOnlyTreeView(jsonl.tree)
      }
    },
    append(entry): Promise<SessionTreeEntry> {
      return appendAsync(entry)
    },
    async setLeaf(entryId, branchOptions?: BranchOptions): Promise<void> {
      await jsonl.branchWithSummary(entryId, branchOptions)
    },
    beginTurn(input): TurnHandle {
      return createTurnHandleFromAppend(async (message) => {
        await jsonl.appendMessage(message)
      }, input)
    },
    beginCompaction(_input: BeginCompactionInput): CompactionHandle {
      return {
        compactionId: randomUUID(),
        accept: async (entry) => {
          await appendAsync(entry)
        },
        cancel: () => {}
      }
    },
    hasUnsettledToolOutcomes(): boolean {
      return false
    },
    flush(): Promise<void> {
      return jsonl.flush()
    }
  }
}

export { createJsonlSessionStore, createMemorySessionStore }
export type { MemorySessionStoreOptions }
