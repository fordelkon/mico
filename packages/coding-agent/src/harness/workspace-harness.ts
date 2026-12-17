import { randomUUID } from 'node:crypto'
import { TextGeneration } from '@mico/agent-core'
import type { ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import {
  type CompactionSummaryInput,
  DEFAULT_MAX_SUMMARY_CHARS,
  generateCompactionSummary
} from '../context/compaction-summarizer'
import { estimatePreparedContextTokens } from '../context/context-estimator'
import {
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  findSafeCutPoint,
  parseFileOperationsSection,
  parsePinnedConstraintsSection,
  shouldTriggerCompaction,
  type SerializedFileOperations,
  type ShouldTriggerCompactionInput
} from '../context/cut-point'
import { createExtensionRunner } from '../extensions/runner'
import { skillDiscovery } from '../prompt/agent-instructions'
import { buildAttributedContextMessages } from '../prompt/system-prompt'
import { JsonlSessionStore } from '../session/jsonl-session-store'
import { SessionTree } from '../session/session-tree'
import type { CompactionTreeEntry } from '../session/types'
import { createSkillSnapshot, type SkillSnapshot } from '../skills/snapshot'
import { loadProjectInstructions } from '../workspace/project-guidance'
import { createHarnessRuntime } from './minimal-harness'
import type {
  HarnessAutoCompactionOptions,
  HarnessBranchOptions,
  HarnessCompactOptions,
  HarnessCompactionResult,
  HarnessRewindOptions,
  WorkspaceCheckpoint,
  WorkspaceHarness,
  WorkspaceHarnessOptions
} from './types'
import { WorkspaceSnapshotStore, type WorkspaceSnapshotRecord } from './workspace-snapshot'

const DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS = 48_000
const DEFAULT_AUTO_KEEP_RECENT_TOKENS = 8_000
const MIN_HOT_CACHE_MAX_INPUT_TOKENS = 32_000
const MAX_WORKSPACE_CHECKPOINTS = 16

interface StoredWorkspaceCheckpoint {
  readonly meta: WorkspaceCheckpoint
  readonly snapshot: WorkspaceSnapshotRecord | null
}

function getPriorCompactionFileOps(tree: SessionTree): SerializedFileOperations | undefined {
  const path = tree.getBranch()
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const entry = path[index]
    if (entry.type !== 'compaction') continue
    if (entry.readFiles !== undefined || entry.modifiedFiles !== undefined) {
      return {
        readFiles: [...(entry.readFiles ?? [])],
        modifiedFiles: [...(entry.modifiedFiles ?? [])]
      }
    }
    const parsed = parseFileOperationsSection(entry.summary)
    if (parsed.readFiles.length > 0 || parsed.modifiedFiles.length > 0) {
      return parsed
    }
    return undefined
  }
  return undefined
}

function getPriorCompactionPinnedConstraints(tree: SessionTree): string[] | undefined {
  const path = tree.getBranch()
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const entry = path[index]
    if (entry.type !== 'compaction') continue
    if (entry.pinnedConstraints && entry.pinnedConstraints.length > 0) {
      return [...entry.pinnedConstraints]
    }
    const parsed = parsePinnedConstraintsSection(entry.summary)
    return parsed.length > 0 ? parsed : undefined
  }
  return undefined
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

  const attributedContextMessages = buildAttributedContextMessages({
    projectGuidance,
    skillsSummary
  })

  const textGeneration = new TextGeneration()
  let disposed = false
  let lastReportedInputTokens: number | undefined
  let lastAutoCompactedLeafId: string | null | undefined

  let persistenceQueue: Promise<void> = Promise.resolve()
  let pendingPersistenceError: Error | null = null

  const trackWrite = <T>(operation: Promise<T>): void => {
    // Attach a rejection handler synchronously so a chained failure never triggers
    // an UnhandledPromiseRejection before persistenceQueue advances to await it.
    void operation.catch(() => {})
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
    const bindings = currentTree.buildReplayBindings()
    const messages = bindings.map((binding) => binding.message)
    const priorFileOps = getPriorCompactionFileOps(currentTree)
    const priorPinnedConstraints = getPriorCompactionPinnedConstraints(currentTree)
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

    const cacheRetention = options.cacheRetention ?? 'short'
    // Preserve system-role authority for operator/extension custom instructions;
    // otherwise share the live session prefix (including LocalContextSnapshot / extension
    // prefix messages) for byte-for-byte prompt-cached compaction.
    const livePrefixMessages = runtimeRef
      ? runtimeRef.getLivePrefixMessages()
      : attributedContextMessages
    const hotCacheContext =
      runtimeRef && !combinedCustomInstructions && cacheRetention !== 'none'
        ? {
            systemPrompt: runtimeRef.getSystemPrompt(),
            attributedContextMessages: livePrefixMessages,
            tools: runtimeRef.getActiveRegistry().definitions,
            cacheRetention,
            sessionId
          }
        : undefined

    const hotCacheMaxInputTokens = resolveHotCacheMaxInputTokens(options.autoCompaction)
    const summaryInput: CompactionSummaryInput = {
      textGeneration,
      provider: options.provider,
      messages: messagesToSummarize,
      signal,
      maxSummaryChars,
      priorFileOps,
      priorPinnedConstraints,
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
    extraMessages: readonly ChatProviderMessage[] = []
  ): number => {
    const currentTree = runtimeRef ? runtimeRef.harness.getTree() : tree
    const systemPrompt = runtimeRef ? runtimeRef.getSystemPrompt() : ''
    const definitions = runtimeRef ? runtimeRef.getActiveRegistry().definitions : []
    const livePrefixMessages = runtimeRef
      ? runtimeRef.getLivePrefixMessages()
      : attributedContextMessages
    const replay = currentTree.buildReplayMessages()
    const allMessages: ChatProviderMessage[] =
      systemPrompt.length > 0
        ? [
            { role: 'system', parts: [{ type: 'text', text: systemPrompt }] },
            ...livePrefixMessages,
            ...replay,
            ...extraMessages
          ]
        : [...livePrefixMessages, ...replay, ...extraMessages]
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

  const applicationInputBudgetTokens = resolveApplicationInputBudgetTokens(
    options,
    enableObservations
  )
  const useTurnInputProjection = Boolean(
    enableObservations ||
      options.autoCompaction ||
      options.applicationInputBudgetTokens !== undefined
  )

  const runtime = createHarnessRuntime({
    options,
    tree,
    initialExtensionRunner: extensionRunner,
    skills,
    skillsSummary,
    projectGuidance,
    enableObservations,
    useTurnInputProjection,
    applicationInputBudgetTokens,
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
        ? async ({ history, signal }) => {
            const treeReplayBefore = runtime.harness.getTree().buildReplayMessages()
            // Preserve uncommitted trailing messages (such as snapshotted steering) across compaction.
            const uncommittedTrailing =
              history.length > treeReplayBefore.length ? history.slice(treeReplayBefore.length) : []
            const compacted = await maybeAutoCompact(signal, uncommittedTrailing)
            if (compacted) {
              const compactedReplay = runtime.harness.getTree().buildReplayMessages()
              return uncommittedTrailing.length > 0
                ? [...compactedReplay, ...uncommittedTrailing]
                : compactedReplay
            }
            return undefined
          }
        : undefined,
    onStepUsage: (usage) => {
      if (!usage) return
      const hasInputUsage =
        usage.inputTokens !== undefined ||
        usage.cachedInputTokens !== undefined ||
        usage.cacheWriteTokens !== undefined
      if (!hasInputUsage) return
      const uncached =
        usage.inputTokens !== undefined &&
        Number.isFinite(usage.inputTokens) &&
        usage.inputTokens >= 0
          ? usage.inputTokens
          : 0
      const cached =
        usage.cachedInputTokens !== undefined &&
        Number.isFinite(usage.cachedInputTokens) &&
        usage.cachedInputTokens >= 0
          ? usage.cachedInputTokens
          : 0
      const cacheWrite =
        usage.cacheWriteTokens !== undefined &&
        Number.isFinite(usage.cacheWriteTokens) &&
        usage.cacheWriteTokens >= 0
          ? usage.cacheWriteTokens
          : 0
      lastReportedInputTokens = uncached + cached + cacheWrite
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
  const snapshotStore = cwd
    ? new WorkspaceSnapshotStore(
        cwd,
        jsonlStore ? { excludedPaths: [jsonlStore.filePath] } : undefined
      )
    : null
  const checkpoints = new Map<string, StoredWorkspaceCheckpoint>()

  const workspaceHarness: WorkspaceHarness = {
    ...runtime.harness,

    async compact(compactOptions?: HarnessCompactOptions): Promise<HarnessCompactionResult> {
      if (runtime.isRunning()) {
        throw new Error('Cannot compact while the harness is running.')
      }
      return compactInternal('manual', compactOptions)
    },

    branch(entryId: string | null, branchOptions?: HarnessBranchOptions): void {
      assertNotDisposed()
      if (runtime.isRunning()) {
        throw new Error('Cannot branch while the harness is running.')
      }
      lastReportedInputTokens = undefined
      lastAutoCompactedLeafId = undefined
      const wantsSummary = Boolean(
        branchOptions?.lesson?.trim() || branchOptions?.summarizeAbandonedBranch
      )
      if (jsonlStore) {
        if (wantsSummary) {
          trackWrite(jsonlStore.branchWithSummary(entryId, branchOptions))
        } else {
          jsonlStore.branch(entryId)
        }
      } else {
        runtime.harness.getTree().branch(entryId, branchOptions)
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

    async checkpointWorkspace(label?: string): Promise<WorkspaceCheckpoint> {
      assertNotDisposed()
      if (runtime.isRunning()) {
        throw new Error('Cannot checkpoint workspace while the harness is running.')
      }
      await flushStore()
      const currentTree = runtime.harness.getTree()
      const snapshot = snapshotStore ? await snapshotStore.capture() : null
      const baseMeta: WorkspaceCheckpoint = {
        id: `ckpt-${randomUUID().slice(0, 12)}`,
        leafId: currentTree.leafId,
        createdAt: Date.now(),
        fileCount: snapshot?.fileCount ?? 0
      }
      const withLabel: WorkspaceCheckpoint = label !== undefined ? { ...baseMeta, label } : baseMeta
      const meta: WorkspaceCheckpoint =
        snapshot !== null ? { ...withLabel, backend: snapshot.backend } : withLabel
      if (checkpoints.size >= MAX_WORKSPACE_CHECKPOINTS) {
        const oldest = checkpoints.keys().next().value
        if (oldest !== undefined) checkpoints.delete(oldest)
      }
      checkpoints.set(meta.id, { meta, snapshot })
      return meta
    },

    async rewindWorkspace(
      checkpointId: string,
      rewindOptions?: HarnessRewindOptions
    ): Promise<void> {
      assertNotDisposed()
      if (runtime.isRunning()) {
        throw new Error('Cannot rewind workspace while the harness is running.')
      }
      const stored = checkpoints.get(checkpointId)
      if (!stored) {
        throw new Error(`Workspace checkpoint does not exist: ${checkpointId}`)
      }
      await flushStore()
      lastReportedInputTokens = undefined
      lastAutoCompactedLeafId = undefined
      const wantsSummary = Boolean(
        rewindOptions?.lesson?.trim() || rewindOptions?.summarizeAbandonedBranch
      )
      if (jsonlStore) {
        if (wantsSummary) {
          await jsonlStore.branchWithSummary(stored.meta.leafId, rewindOptions)
        } else {
          jsonlStore.branch(stored.meta.leafId)
        }
      } else {
        runtime.harness.getTree().branch(stored.meta.leafId, rewindOptions)
      }
      if (snapshotStore && stored.snapshot) {
        await snapshotStore.restore(stored.snapshot)
      }
      runtime.invalidateWorkspaceState()
    },

    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      checkpoints.clear()
      runtime.harness.abort()
      textGeneration.dispose()
      try {
        await runtime.harness.waitForIdle()
        await textGeneration.drain()
        await flushStore()
      } finally {
        await snapshotStore?.dispose()
      }
    }
  }

  return workspaceHarness
}

export { createWorkspaceHarness }
