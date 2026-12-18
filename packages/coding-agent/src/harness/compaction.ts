import { TextGeneration } from '@mico/agent-core'
import type { ChatProviderMessage, ProviderUsage, ThinkingSelection } from '@mico/ai-providers'
import {
  type CompactionSummaryInput,
  type HotCacheCompactionContext,
  DEFAULT_MAX_SUMMARY_CHARS,
  generateCompactionSummary
} from '../context/compaction/summarizer'
import { estimatePreparedContextTokens } from '../context/context-estimator'
import {
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  findSafeCutPoint,
  parseFileOperationsSection,
  parsePinnedConstraintsSection,
  shouldTriggerCompaction,
  type SerializedFileOperations,
  type ShouldTriggerCompactionInput
} from '../context/compaction/cut-point'
import type { ExtensionRunner } from '../extensions/runner'
import type { JsonlSessionStore } from '../session/jsonl-session-store'
import type { SessionTree } from '../session/session-tree'
import type { CompactionTreeEntry } from '../session/types'
import type {
  HarnessAutoCompactionOptions,
  HarnessCompactOptions,
  HarnessCompactionResult,
  WorkspaceHarnessOptions
} from './types'

const DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS = 48_000
const DEFAULT_AUTO_KEEP_RECENT_TOKENS = 8_000
const MIN_HOT_CACHE_MAX_INPUT_TOKENS = 32_000

function priorFileOperations(entry?: CompactionTreeEntry): SerializedFileOperations | undefined {
  if (!entry) return undefined
  if (entry.readFiles !== undefined || entry.modifiedFiles !== undefined) {
    return {
      readFiles: [...(entry.readFiles ?? [])],
      modifiedFiles: [...(entry.modifiedFiles ?? [])]
    }
  }
  const parsed = parseFileOperationsSection(entry.summary)
  return parsed.readFiles.length || parsed.modifiedFiles.length ? parsed : undefined
}

function priorConstraints(entry?: CompactionTreeEntry): string[] | undefined {
  if (!entry) return undefined
  if (entry.pinnedConstraints?.length) return [...entry.pinnedConstraints]
  const parsed = parsePinnedConstraintsSection(entry.summary)
  return parsed.length ? parsed : undefined
}

function resolveCompactionThinkingEffort(
  sessionEffort: ThinkingSelection | undefined
): ThinkingSelection {
  if (
    !sessionEffort ||
    sessionEffort === 'none' ||
    sessionEffort === 'default' ||
    sessionEffort === 'auto'
  ) {
    return 'none'
  }
  return sessionEffort === 'minimal' ? 'minimal' : 'low'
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

function resolveHotCacheMaxInputTokens(
  autoConfig: HarnessAutoCompactionOptions | undefined
): number | undefined {
  if (
    autoConfig?.contextWindow === undefined ||
    !Number.isSafeInteger(autoConfig.contextWindow) ||
    autoConfig.contextWindow <= 0
  ) {
    return undefined
  }
  const reserveTokens =
    autoConfig.reserveTokens !== undefined &&
    Number.isFinite(autoConfig.reserveTokens) &&
    autoConfig.reserveTokens >= 0
      ? autoConfig.reserveTokens
      : DEFAULT_COMPACTION_RESERVE_TOKENS
  return Math.max(MIN_HOT_CACHE_MAX_INPUT_TOKENS, autoConfig.contextWindow - reserveTokens)
}

function resolveApplicationInputBudgetTokens(
  options: WorkspaceHarnessOptions,
  enableObservations: boolean
): number | false | undefined {
  if (options.applicationInputBudgetTokens !== undefined) {
    return options.applicationInputBudgetTokens
  }
  if (options.autoCompaction) {
    const threshold = resolveCompactionThreshold(options.autoCompaction)
    if (threshold !== undefined) return threshold
  }
  if (enableObservations) {
    return DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS
  }
  return undefined
}

interface CompactionSession {
  extensionRunner: ExtensionRunner
  jsonlStore?: JsonlSessionStore
  flushStore: () => Promise<void>
  getTree: () => SessionTree
  getPrefix: () => Required<HotCacheCompactionContext>
  assertNotDisposed: () => void
}

function createHarnessCompaction(options: WorkspaceHarnessOptions, session: CompactionSession) {
  const { extensionRunner, jsonlStore, flushStore, getTree, getPrefix } = session
  const maxSummaryChars =
    options.autoCompaction?.maxSummaryChars ?? options.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS

  const textGeneration = new TextGeneration()
  let lastReportedInputTokens: number | undefined
  let lastAutoCompactedLeafId: string | null | undefined

  const reset = () => {
    lastReportedInputTokens = undefined
    lastAutoCompactedLeafId = undefined
  }

  const compactInternal = async (
    trigger: 'manual' | 'auto',
    compactOptions?: HarnessCompactOptions
  ): Promise<HarnessCompactionResult> => {
    session.assertNotDisposed()
    await flushStore()

    const signal = compactOptions?.signal ?? new AbortController().signal
    signal.throwIfAborted()

    const currentTree = getTree()
    const prefix = getPrefix()
    const { sessionId } = prefix
    const bindings = currentTree.buildReplayBindings()
    const messages = bindings.map((binding) => binding.message)
    const prior = currentTree.getBranch().findLast((entry) => entry.type === 'compaction')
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

    const firstKeptEntryId = cut.cutIndex < bindings.length ? bindings[cut.cutIndex].entryId : null

    const combinedCustomInstructions = [
      compactOptions?.customInstructions?.trim(),
      beforeCompact.customInstructions?.trim()
    ]
      .filter((entry): entry is string => Boolean(entry))
      .join('\n\n')

    // Custom instructions require system authority and cannot reuse the live prefix.
    const hotCacheContext =
      !combinedCustomInstructions && prefix.cacheRetention !== 'none' ? prefix : undefined

    const hotCacheMaxInputTokens = resolveHotCacheMaxInputTokens(options.autoCompaction)
    const summaryInput: CompactionSummaryInput = {
      textGeneration,
      provider: options.provider,
      messages: messagesToSummarize,
      signal,
      maxSummaryChars,
      priorFileOps: priorFileOperations(prior),
      priorPinnedConstraints: priorConstraints(prior),
      customInstructions: combinedCustomInstructions || undefined,
      isSplitTurn: cut.isSplitTurn,
      thinkingEffort: resolveCompactionThinkingEffort(options.thinkingEffort),
      hotCacheContext
    }
    if (hotCacheMaxInputTokens !== undefined) {
      summaryInput.hotCacheMaxInputTokens = hotCacheMaxInputTokens
    }
    if (options.telemetry !== undefined) {
      summaryInput.telemetry = options.telemetry
    }

    const {
      summary: finalSummary,
      fileOps,
      pinnedConstraints
    } = await generateCompactionSummary(summaryInput)
    signal.throwIfAborted()

    const compactionEntry: Omit<CompactionTreeEntry, 'type' | 'id' | 'parentId' | 'timestamp'> = {
      summary: finalSummary,
      firstKeptEntryId,
      tokensBefore,
      trigger
    }
    if (fileOps.readFiles.length > 0) compactionEntry.readFiles = fileOps.readFiles
    if (fileOps.modifiedFiles.length > 0) compactionEntry.modifiedFiles = fileOps.modifiedFiles
    if (pinnedConstraints.length > 0) compactionEntry.pinnedConstraints = pinnedConstraints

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
      modifiedFiles: fileOps.modifiedFiles,
      pinnedConstraints
    }
  }

  const estimateCurrentRequestTokens = (
    replay: readonly ChatProviderMessage[],
    extraMessages: readonly ChatProviderMessage[]
  ): number => {
    const { systemPrompt, tools, attributedContextMessages } = getPrefix()
    const allMessages: ChatProviderMessage[] =
      systemPrompt.length > 0
        ? [
            { role: 'system', parts: [{ type: 'text', text: systemPrompt }] },
            ...attributedContextMessages,
            ...replay,
            ...extraMessages
          ]
        : [...attributedContextMessages, ...replay, ...extraMessages]
    return estimatePreparedContextTokens(allMessages, tools).estimatedInputTokens
  }

  const maybeAutoCompact = async (
    signal: AbortSignal,
    extraMessages: readonly ChatProviderMessage[],
    replay?: readonly ChatProviderMessage[]
  ): Promise<boolean> => {
    const autoConfig = options.autoCompaction
    if (!autoConfig?.enabled) return false
    const currentTree = getTree()
    if (currentTree.leafId !== null && currentTree.leafId === lastAutoCompactedLeafId) return false

    const messages = replay ?? currentTree.buildReplayMessages()
    if (!messages.length) return false
    const estimatedTokens = estimateCurrentRequestTokens(messages, extraMessages)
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

  return {
    reset,
    compact: (input?: HarnessCompactOptions) => compactInternal('manual', input),
    dispose: () => textGeneration.dispose(),
    drain: () => textGeneration.drain(),
    onBeforePrompt: async (promptText: string, signal: AbortSignal) => {
      await maybeAutoCompact(signal, [
        { role: 'user', parts: [{ type: 'text', text: promptText }] }
      ])
    },
    onPrepareNextStep:
      options.autoCompaction?.enabled && options.autoCompaction.midTurn !== false
        ? async (history: readonly ChatProviderMessage[], signal: AbortSignal) => {
            const treeReplayBefore = getTree().buildReplayMessages()
            // Preserve uncommitted trailing messages (such as snapshotted steering) across compaction.
            const uncommittedTrailing =
              history.length > treeReplayBefore.length ? history.slice(treeReplayBefore.length) : []
            const compacted = await maybeAutoCompact(signal, uncommittedTrailing, treeReplayBefore)
            if (compacted) {
              const compactedReplay = getTree().buildReplayMessages()
              return uncommittedTrailing.length > 0
                ? [...compactedReplay, ...uncommittedTrailing]
                : compactedReplay
            }
            return undefined
          }
        : undefined,
    onStepUsage: (usage: ProviderUsage | undefined) => {
      if (!usage) return
      const hasInputUsage =
        usage.inputTokens !== undefined ||
        usage.cachedInputTokens !== undefined ||
        usage.cacheWriteTokens !== undefined
      if (!hasInputUsage) return
      const tokens = (value?: number) =>
        value !== undefined && Number.isFinite(value) && value >= 0 ? value : 0
      lastReportedInputTokens =
        tokens(usage.inputTokens) + tokens(usage.cachedInputTokens) + tokens(usage.cacheWriteTokens)
    }
  }
}

export { createHarnessCompaction, resolveApplicationInputBudgetTokens }
