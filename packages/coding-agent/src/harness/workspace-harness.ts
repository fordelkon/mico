import { TextGeneration, TextGenerationRejected } from '@mico/agent-core'
import { type ChatProviderMessage, ProviderError } from '@mico/ai-providers'
import { estimatePreparedContextTokens } from '../context/context-estimator'
import {
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  extractFileOperations,
  findSafeCutPoint,
  formatFileOperationsSection,
  shouldTriggerCompaction,
  type SerializedFileOperations,
  type ShouldTriggerCompactionInput
} from '../context/cut-point'
import { ProviderInputLimitExceeded } from '../context/provider-input'
import { SummaryInputPlan } from '../context/summary-input'
import { toProviderCheckpointContext } from '../conversation/provider-messages'
import { createExtensionRunner } from '../extensions/runner'
import { skillDiscovery } from '../prompt/agent-instructions'
import { createSessionSummaryInstructions } from '../prompt/summary-instructions'
import { JsonlSessionStore } from '../session/jsonl-session-store'
import { SessionTree } from '../session/session-tree'
import type { CompactionTreeEntry, SessionTreeEntry } from '../session/types'
import { createSkillSnapshot, type SkillSnapshot } from '../skills/snapshot'
import { loadProjectInstructions } from '../workspace/project-guidance'
import { createHarnessRuntime } from './minimal-harness'
import type {
  HarnessAutoCompactionOptions,
  HarnessCompactOptions,
  HarnessCompactionResult,
  WorkspaceHarness,
  WorkspaceHarnessOptions
} from './types'

const DEFAULT_MAX_SUMMARY_CHARS = 20_000
const DEFAULT_AUTO_KEEP_RECENT_TOKENS = 8_000
const SUMMARY_INPUT_BUDGET_TOKENS = 32_000
const MAX_SUMMARY_REQUESTS = 64
const MAX_OVERFLOW_RETRIES = 4

interface ReplayBinding {
  entryId: string
  entryType: 'message' | 'branch_summary' | 'compaction'
  message: ChatProviderMessage
}

interface ReplayBindingSnapshot {
  items: ReplayBinding[]
  priorFileOps?: SerializedFileOperations
}

/** Mirrors SessionTree.buildReplayMessages while retaining entry IDs and prior file ops. */
function collectReplayBindings(tree: SessionTree): ReplayBindingSnapshot {
  const path = tree.getBranch()
  if (path.length === 0) return { items: [] }

  const contextEdits = new Map<string, ChatProviderMessage | null>()
  for (const entry of path) {
    if (entry.type === 'context_edit') {
      contextEdits.set(entry.targetId, entry.replacement)
    }
  }

  const items: ReplayBinding[] = []
  const emitWithEdit = (
    entryId: string,
    entryType: ReplayBinding['entryType'],
    fallback: ChatProviderMessage
  ): void => {
    if (contextEdits.has(entryId)) {
      const replacement = contextEdits.get(entryId)
      if (replacement !== null && replacement !== undefined) {
        items.push({ entryId, entryType, message: structuredClone(replacement) })
      }
      return
    }
    items.push({ entryId, entryType, message: structuredClone(fallback) })
  }

  const emitContentEntry = (entry: SessionTreeEntry): void => {
    if (entry.type === 'message') {
      emitWithEdit(entry.id, 'message', entry.message)
    } else if (entry.type === 'branch_summary') {
      emitWithEdit(entry.id, 'branch_summary', {
        role: 'user',
        parts: [{ type: 'text', text: `[Branch summary]\n${entry.summary}` }]
      })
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
    for (const entry of path) emitContentEntry(entry)
    return { items }
  }

  let priorFileOps: SerializedFileOperations | undefined
  const compaction = path[latestCompactionIndex]
  if (compaction.type === 'compaction') {
    if (compaction.readFiles !== undefined || compaction.modifiedFiles !== undefined) {
      priorFileOps = {
        readFiles: [...(compaction.readFiles ?? [])],
        modifiedFiles: [...(compaction.modifiedFiles ?? [])]
      }
    }
    emitWithEdit(compaction.id, 'compaction', toProviderCheckpointContext(compaction.summary))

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
          emitContentEntry(path[index])
        }
      }
    }
  }

  for (let index = latestCompactionIndex + 1; index < path.length; index += 1) {
    emitContentEntry(path[index])
  }

  return priorFileOps ? { items, priorFileOps } : { items }
}

function resolveCompactionThreshold(config: HarnessAutoCompactionOptions): number | undefined {
  const reserveTokens =
    config.reserveTokens !== undefined &&
    Number.isFinite(config.reserveTokens) &&
    config.reserveTokens >= 0
      ? config.reserveTokens
      : DEFAULT_COMPACTION_RESERVE_TOKENS
  const windowLimit =
    config.contextWindow !== undefined &&
    Number.isSafeInteger(config.contextWindow) &&
    config.contextWindow > 0
      ? Math.max(1, config.contextWindow - reserveTokens)
      : undefined
  const budgetLimit =
    config.budgetTokens !== undefined &&
    Number.isFinite(config.budgetTokens) &&
    config.budgetTokens > 0
      ? config.budgetTokens
      : undefined
  if (windowLimit !== undefined && budgetLimit !== undefined) {
    return Math.min(windowLimit, budgetLimit)
  }
  return windowLimit ?? budgetLimit
}

function resolveAutoKeepRecentTokens(config: HarnessAutoCompactionOptions): number {
  if (
    config.keepRecentTokens !== undefined &&
    Number.isFinite(config.keepRecentTokens) &&
    config.keepRecentTokens >= 0
  ) {
    return config.keepRecentTokens
  }
  const threshold = resolveCompactionThreshold(config)
  if (threshold === undefined) return DEFAULT_AUTO_KEEP_RECENT_TOKENS
  return Math.min(DEFAULT_AUTO_KEEP_RECENT_TOKENS, Math.floor(threshold * 0.25))
}

/** Level-3 extensible workspace harness with JSONL sessions, extensions, discovery, and compaction. */
async function createWorkspaceHarness(options: WorkspaceHarnessOptions): Promise<WorkspaceHarness> {
  const cwd = options.cwd
  const toolProfile = options.toolProfile ?? 'minimal'
  const enableObservations = options.enableObservations ?? toolProfile === 'full'
  const maxSummaryChars =
    options.autoCompaction?.maxSummaryChars ?? options.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS

  let jsonlStore: JsonlSessionStore | undefined = options.jsonlStore
  let tree: SessionTree
  if (jsonlStore) {
    tree = jsonlStore.tree
  } else if (options.sessionFile) {
    jsonlStore = await JsonlSessionStore.open(options.sessionFile, {
      cwd,
      id: options.sessionId
    })
    tree = jsonlStore.tree
  } else if (options.tree) {
    tree = options.tree
  } else {
    tree = new SessionTree({ cwd, id: options.sessionId })
  }

  const extensionRunner = await createExtensionRunner(options.extensions ?? [], {
    onError: options.onExtensionError,
    hookTimeoutMs: options.extensionHookTimeoutMs
  })

  let projectGuidance = options.projectGuidance
  if (projectGuidance === undefined && cwd && (options.discoverGuidance ?? true)) {
    const discovered = await loadProjectInstructions(cwd)
    if (discovered !== null) projectGuidance = discovered
  }

  let skills: SkillSnapshot | undefined
  let skillsSummary: string | undefined
  if (cwd && (options.discoverSkills ?? true)) {
    skills = await createSkillSnapshot(cwd, options.userHome)
    const rendered = skillDiscovery(skills)
    if (rendered) skillsSummary = rendered
  }

  const textGeneration = new TextGeneration()
  let disposed = false
  let lastReportedInputTokens: number | undefined
  let lastAutoCompactedLeafId: string | null | undefined

  let persistenceQueue: Promise<void> = Promise.resolve()
  let pendingPersistenceError: Error | null = null

  const trackWrite = <T>(operation: Promise<T>): void => {
    persistenceQueue = persistenceQueue.then(async () => {
      try {
        await operation
      } catch (error) {
        if (pendingPersistenceError === null) {
          pendingPersistenceError = error instanceof Error ? error : new Error(String(error))
        }
      }
    })
  }

  const flushStore = async (): Promise<void> => {
    await persistenceQueue
    if (pendingPersistenceError !== null) {
      const error = pendingPersistenceError
      pendingPersistenceError = null
      throw error
    }
  }

  const assertNotDisposed = (): void => {
    if (disposed) {
      throw new Error('Harness has been disposed.')
    }
  }

  const summarizeMessages = async (
    messagesToSummarize: readonly ChatProviderMessage[],
    instructions: string,
    signal: AbortSignal
  ): Promise<string> => {
    const plan = new SummaryInputPlan(messagesToSummarize, instructions)
    let cursor = { index: 0, offset: 0 }
    let summary: string | undefined
    let budget = SUMMARY_INPUT_BUDGET_TOKENS
    let overflowRetries = 0
    let lastOverflow: { inputTokens: number; error: ProviderError } | undefined
    let requests = 0

    while (plan.hasRemaining(cursor)) {
      signal.throwIfAborted()
      if (requests >= MAX_SUMMARY_REQUESTS) {
        throw new ProviderInputLimitExceeded(
          'The conversation could not be summarized within the 64-request safety limit.'
        )
      }
      const batch = plan.next(cursor, summary, budget, signal)
      const inputTokens = estimatePreparedContextTokens(batch.request.messages).estimatedInputTokens
      if (lastOverflow && inputTokens >= lastOverflow.inputTokens) throw lastOverflow.error
      requests += 1
      try {
        summary = await textGeneration.generate({
          provider: options.provider,
          request: batch.request,
          maxOutputChars: maxSummaryChars
        })
        cursor = batch.next
        lastOverflow = undefined
      } catch (error) {
        signal.throwIfAborted()
        if (
          !(error instanceof ProviderError) ||
          error.kind !== 'context_overflow' ||
          overflowRetries >= MAX_OVERFLOW_RETRIES
        ) {
          throw error
        }
        overflowRetries += 1
        lastOverflow = { inputTokens, error }
        const fixed = plan.fixedInputTokens(summary, signal)
        budget = fixed + Math.floor((inputTokens - fixed) / 2)
      }
    }

    if (!summary) {
      throw new TextGenerationRejected('The model returned empty text.', 'empty')
    }
    return summary
  }

  let runtimeRef: ReturnType<typeof createHarnessRuntime> | undefined

  const compactInternal = async (
    trigger: 'manual' | 'auto',
    compactOptions?: HarnessCompactOptions
  ): Promise<HarnessCompactionResult> => {
    assertNotDisposed()
    await flushStore()

    const signal = compactOptions?.signal ?? new AbortController().signal
    signal.throwIfAborted()

    const currentTree = runtimeRef ? runtimeRef.harness.getTree() : tree
    const sessionId = runtimeRef ? runtimeRef.getSessionId() : (options.sessionId ?? tree.header.id)
    const snapshot = collectReplayBindings(currentTree)
    const messages = snapshot.items.map((item) => item.message)
    const tokensBefore = estimatePreparedContextTokens(messages).estimatedInputTokens

    if (messages.length === 0) {
      return { compacted: false, tokensBefore: 0, readFiles: [], modifiedFiles: [] }
    }

    const beforeCompact = await extensionRunner.runBeforeCompact({
      sessionId,
      messageCount: messages.length,
      estimatedTokens: tokensBefore
    })
    if (beforeCompact.cancel) {
      return { compacted: false, tokensBefore, readFiles: [], modifiedFiles: [] }
    }

    const autoConfig = options.autoCompaction
    const keepRecentTokens =
      compactOptions?.keepRecentTokens !== undefined
        ? compactOptions.keepRecentTokens
        : trigger === 'auto' && autoConfig
          ? resolveAutoKeepRecentTokens(autoConfig)
          : 0

    let cut = findSafeCutPoint(messages, { keepRecentTokens })
    if (cut.cutIndex === 0 && trigger === 'auto' && keepRecentTokens > 0) {
      cut = findSafeCutPoint(messages, { keepRecentTokens: 0 })
    }

    const messagesToSummarize = [...cut.toSummarize, ...cut.turnPrefix]
    if (messagesToSummarize.length === 0) {
      return { compacted: false, tokensBefore, readFiles: [], modifiedFiles: [] }
    }

    const firstKeptEntryId =
      cut.cutIndex < snapshot.items.length ? snapshot.items[cut.cutIndex].entryId : null

    const fileOps = extractFileOperations(messagesToSummarize, snapshot.priorFileOps)
    const fileOpsSection = formatFileOperationsSection(fileOps)

    let instructions = createSessionSummaryInstructions(maxSummaryChars)
    const combinedCustomInstructions = [
      compactOptions?.customInstructions?.trim(),
      beforeCompact.customInstructions?.trim()
    ]
      .filter((entry): entry is string => Boolean(entry))
      .join('\n\n')
    if (combinedCustomInstructions) {
      instructions = `${instructions}\n\n# Additional instructions\n${combinedCustomInstructions}`
    }
    if (cut.isSplitTurn) {
      instructions = `${instructions}\n\n# Split turn context\nThe active turn continues in kept recent messages; preserve the user request and earlier steps cleanly without repeating kept tool results.`
    }

    const rawSummary = await summarizeMessages(messagesToSummarize, instructions, signal)
    signal.throwIfAborted()

    const candidateSummary = fileOpsSection ? `${rawSummary}\n\n${fileOpsSection}` : rawSummary
    const finalSummary =
      fileOpsSection && candidateSummary.length <= maxSummaryChars ? candidateSummary : rawSummary

    const compactionEntry: Omit<CompactionTreeEntry, 'type' | 'id' | 'parentId' | 'timestamp'> = {
      summary: finalSummary,
      firstKeptEntryId,
      tokensBefore,
      trigger
    }
    if (fileOps.readFiles.length > 0) compactionEntry.readFiles = fileOps.readFiles
    if (fileOps.modifiedFiles.length > 0) compactionEntry.modifiedFiles = fileOps.modifiedFiles

    if (jsonlStore) {
      await jsonlStore.appendCompaction(compactionEntry)
    } else {
      currentTree.appendCompaction(compactionEntry)
    }

    lastReportedInputTokens = undefined
    lastAutoCompactedLeafId = currentTree.leafId

    await extensionRunner.runAfterCompact({
      sessionId,
      summary: finalSummary,
      readFiles: fileOps.readFiles,
      modifiedFiles: fileOps.modifiedFiles
    })

    return {
      compacted: true,
      summary: finalSummary,
      tokensBefore,
      readFiles: fileOps.readFiles,
      modifiedFiles: fileOps.modifiedFiles
    }
  }

  const estimateCurrentRequestTokens = (
    extraMessages: readonly ChatProviderMessage[] = []
  ): number => {
    const currentTree = runtimeRef ? runtimeRef.harness.getTree() : tree
    const systemPrompt = runtimeRef ? runtimeRef.getSystemPrompt() : ''
    const definitions = runtimeRef ? runtimeRef.getActiveRegistry().definitions : []
    const replay = currentTree.buildReplayMessages()
    const allMessages: ChatProviderMessage[] =
      systemPrompt.length > 0
        ? [
            { role: 'system', parts: [{ type: 'text', text: systemPrompt }] },
            ...replay,
            ...extraMessages
          ]
        : [...replay, ...extraMessages]
    return estimatePreparedContextTokens(allMessages, definitions).estimatedInputTokens
  }

  const maybeAutoCompact = async (
    signal: AbortSignal,
    extraMessages: readonly ChatProviderMessage[] = []
  ): Promise<boolean> => {
    const autoConfig = options.autoCompaction
    if (!autoConfig?.enabled) return false
    const currentTree = runtimeRef ? runtimeRef.harness.getTree() : tree
    if (currentTree.buildReplayMessages().length === 0) return false
    if (currentTree.leafId !== null && currentTree.leafId === lastAutoCompactedLeafId) return false

    const estimatedTokens = estimateCurrentRequestTokens(extraMessages)
    const triggerInput: ShouldTriggerCompactionInput = {
      estimatedTokens,
      budgetTokens: autoConfig.budgetTokens ?? false
    }
    if (lastReportedInputTokens !== undefined) {
      triggerInput.lastReportedInputTokens = lastReportedInputTokens
    }
    if (autoConfig.contextWindow !== undefined) {
      triggerInput.contextWindow = autoConfig.contextWindow
    }
    if (autoConfig.reserveTokens !== undefined) {
      triggerInput.reserveTokens = autoConfig.reserveTokens
    }

    if (!shouldTriggerCompaction(triggerInput)) return false
    const result = await compactInternal('auto', { signal })
    return result.compacted
  }

  const runtime = createHarnessRuntime({
    options,
    tree,
    initialExtensionRunner: extensionRunner,
    skills,
    skillsSummary,
    projectGuidance,
    enableObservations,
    appendMessage: (message) => {
      if (jsonlStore) {
        trackWrite(jsonlStore.appendMessage(message))
      } else {
        runtime.harness.getTree().appendMessage(message)
      }
    },
    flushStore,
    onBeforePrompt: async (promptText, signal) => {
      await maybeAutoCompact(signal, [
        { role: 'user', parts: [{ type: 'text', text: promptText }] }
      ])
    },
    onPrepareNextStep:
      options.autoCompaction?.enabled && options.autoCompaction.midTurn !== false
        ? async ({ signal }) => {
            const compacted = await maybeAutoCompact(signal)
            if (compacted) {
              return runtime.harness.getTree().buildReplayMessages()
            }
            return undefined
          }
        : undefined,
    onStepUsage: (usage) => {
      if (usage?.inputTokens !== undefined && Number.isFinite(usage.inputTokens)) {
        lastReportedInputTokens = usage.inputTokens
      }
    },
    onReset: () => {
      lastReportedInputTokens = undefined
      lastAutoCompactedLeafId = undefined
      if (jsonlStore) {
        jsonlStore.branch(null)
        return jsonlStore.tree
      }
      tree = new SessionTree({ cwd, id: options.sessionId })
      return tree
    },
    assertNotDisposed
  })
  runtimeRef = runtime

  const workspaceHarness: WorkspaceHarness = {
    ...runtime.harness,

    async compact(compactOptions?: HarnessCompactOptions): Promise<HarnessCompactionResult> {
      if (runtime.isRunning()) {
        throw new Error('Cannot compact while the harness is running.')
      }
      return compactInternal('manual', compactOptions)
    },

    branch(entryId: string | null): void {
      assertNotDisposed()
      if (runtime.isRunning()) {
        throw new Error('Cannot branch while the harness is running.')
      }
      lastReportedInputTokens = undefined
      lastAutoCompactedLeafId = undefined
      if (jsonlStore) {
        jsonlStore.branch(entryId)
      } else {
        runtime.harness.getTree().branch(entryId)
      }
    },

    async label(entryId: string, label: string): Promise<void> {
      assertNotDisposed()
      if (jsonlStore) {
        await flushStore()
        await jsonlStore.appendLabel(entryId, label)
      } else {
        runtime.harness.getTree().appendLabel(entryId, label)
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      runtime.harness.abort()
      textGeneration.dispose()
      await runtime.harness.waitForIdle()
      await textGeneration.drain()
      await flushStore()
    }
  }

  return workspaceHarness
}

export { createWorkspaceHarness }
