import { randomUUID } from 'node:crypto'
import { createExtensionRunner } from '../extensions/runner'
import { skillDiscovery } from '../prompt/agent-instructions'
import { JsonlSessionStore } from '../session/jsonl-session-store'
import { SessionTree } from '../session/session-tree'
import { prepareWorkspaceSources } from '../workspace/sources'
import { createHarnessRuntime } from './controller'
import { createHarnessCompaction, resolveApplicationInputBudgetTokens } from './compaction'
import type {
  HarnessBranchOptions,
  HarnessCompactOptions,
  HarnessCompactionResult,
  HarnessRewindOptions,
  WorkspaceCheckpoint,
  WorkspaceHarness,
  WorkspaceHarnessOptions
} from './types'
import { WorkspaceSnapshotStore, type WorkspaceSnapshotRecord } from '../workspace/snapshot'

const MAX_WORKSPACE_CHECKPOINTS = 16

interface StoredWorkspaceCheckpoint {
  readonly meta: WorkspaceCheckpoint
  readonly snapshot: WorkspaceSnapshotRecord | null
}

/** Level-3 extensible workspace harness with JSONL sessions, extensions, discovery, and compaction. */
async function createWorkspaceHarness(options: WorkspaceHarnessOptions): Promise<WorkspaceHarness> {
  const cwd = options.cwd
  const toolProfile = options.toolProfile ?? 'minimal'
  const enableObservations = options.enableObservations ?? toolProfile === 'full'

  const jsonlStore =
    options.jsonlStore ??
    (options.sessionFile
      ? await JsonlSessionStore.open(options.sessionFile, { cwd, id: options.sessionId })
      : undefined)
  let tree = jsonlStore?.tree ?? options.tree ?? new SessionTree({ cwd, id: options.sessionId })

  const extensionRunner = await createExtensionRunner(options.extensions ?? [], {
    onError: options.onExtensionError,
    hookTimeoutMs: options.extensionHookTimeoutMs
  })

  const { skills, projectInstructions } = await prepareWorkspaceSources(cwd || null, options)
  const projectGuidance = projectInstructions ?? undefined
  const discovery = skills ? skillDiscovery(skills) : undefined

  let disposed = false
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

  const compaction = createHarnessCompaction(options, {
    extensionRunner,
    jsonlStore,
    assertNotDisposed,
    flushStore,
    getTree: () => tree,
    getPrefix: () => runtime.getPrefix(),
    pruneObservations: (retainedHandles) => runtime.pruneObservations(retainedHandles),
    onCompacted: () => runtime.clearScopedGuidance()
  })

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
    skillsSummary: discovery?.summary,
    suggestSkills: discovery?.suggest,
    projectGuidance,
    enableObservations,
    enableScopedGuidance: Boolean(cwd && options.discoverGuidance !== false),
    useTurnInputProjection,
    applicationInputBudgetTokens,
    appendMessage: jsonlStore
      ? (message) => trackWrite(jsonlStore.appendMessage(message))
      : undefined,
    flushStore,
    onBeforePrompt: compaction.onBeforePrompt,
    onPrepareNextStep: compaction.onPrepareNextStep,
    onObservationTokensReclaimed: compaction.onObservationTokensReclaimed,
    onStepUsage: compaction.onStepUsage,
    onReset: () => {
      compaction.reset()
      if (jsonlStore) {
        jsonlStore.branch(null)
        return jsonlStore.tree
      }
      tree = new SessionTree({ cwd, id: options.sessionId })
      return tree
    },
    assertNotDisposed
  })
  const snapshotStore = cwd
    ? new WorkspaceSnapshotStore(
        cwd,
        jsonlStore ? { excludedPaths: [jsonlStore.filePath] } : undefined
      )
    : null
  const checkpoints = new Map<string, StoredWorkspaceCheckpoint>()

  const branch = (entryId: string | null, input?: HarnessBranchOptions) => {
    compaction.reset()
    // Clear observations and scoped guidance on branch/rewind so abandoned-branch handles
    // and subdirectory instructions cannot leak into the target branch.
    runtime.clearObservations()
    runtime.clearScopedGuidance()
    if (!jsonlStore) {
      tree.branch(entryId, input)
    } else if (input?.lesson?.trim() || input?.summarizeAbandonedBranch) {
      return jsonlStore.branchWithSummary(entryId, input)
    } else {
      jsonlStore.branch(entryId)
    }
    return undefined
  }

  const workspaceHarness: WorkspaceHarness = {
    ...runtime.harness,

    async compact(compactOptions?: HarnessCompactOptions): Promise<HarnessCompactionResult> {
      if (runtime.isRunning()) {
        throw new Error('Cannot compact while the harness is running.')
      }
      return compaction.compact(compactOptions)
    },

    branch(entryId: string | null, branchOptions?: HarnessBranchOptions): void {
      assertNotDisposed()
      if (runtime.isRunning()) {
        throw new Error('Cannot branch while the harness is running.')
      }
      const write = branch(entryId, branchOptions)
      if (write) trackWrite(write)
    },

    async label(entryId: string, label: string): Promise<void> {
      assertNotDisposed()
      if (jsonlStore) {
        await flushStore()
        await jsonlStore.appendLabel(entryId, label)
      } else {
        tree.appendLabel(entryId, label)
      }
    },

    async checkpointWorkspace(label?: string): Promise<WorkspaceCheckpoint> {
      assertNotDisposed()
      if (runtime.isRunning()) {
        throw new Error('Cannot checkpoint workspace while the harness is running.')
      }
      await flushStore()
      const currentTree = tree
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
      await branch(stored.meta.leafId, rewindOptions)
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
      compaction.dispose()
      try {
        await runtime.harness.waitForIdle()
        await compaction.drain()
        await flushStore()
      } finally {
        await snapshotStore?.dispose()
      }
    }
  }

  return workspaceHarness
}

export { createWorkspaceHarness }
