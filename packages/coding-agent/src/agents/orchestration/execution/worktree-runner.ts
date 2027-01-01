import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { JsonObject } from '@mico/ai-providers'
import type {
  SubagentEventRecord,
  SubagentMergeMode,
  SubagentProfile,
  SubagentRunRecord,
  SubagentRunState,
  SubagentWorktreeInfo
} from '@mico/protocol'
import { defaultShellAnalyzer } from '../../../governance/shell'
import type { SubagentEventSink } from '../../../ports/subagent-events'
import { emitEventSafe, publishActivity } from '../state/worker-events'
import type { SubagentRunStorePort } from '../../../ports/subagent-run-store'
import type { ToolInterceptors } from '../../../ports/tool-contract'
import { redactSecrets } from '../../../governance/security/secret-redactor'
import { createBashTool } from '../../../tools/shell/bash-tool'
import { type RegisteredAgentTool, registerTool } from '../../../tools/core/contract'
import { composeRegistryInterceptors } from '../../../tools/core/registry'
import { getPathProtectionTier } from '../../../workspace/fs/path-policy'
import { createFileLeaseInterceptor, FileLeaseRegistry } from '../../isolation/file-leases'
import { runExtractAndSecurityGate } from '../../isolation/patch-transaction'
import {
  createBulkheadGuardInterceptor,
  createWorktreeWorkerBashOperations,
  inspectWorktreeDiff,
  type WorktreeLease,
  type WorktreePool,
  type WorktreeWorkerBashOperationsOptions
} from '../../isolation/worktree-pool'
import type {
  SubagentPatchOptions,
  SubagentRunOutcome,
  Tier1AuthorizationContext,
  Tier1AuthorizationDecision
} from '../types'

interface RunWritableSubagentInput {
  readonly runId: string
  readonly sessionId: string
  readonly profile: SubagentProfile
  readonly mainCwd: string
  readonly allowedTools: readonly string[]
  readonly ownedPaths?: readonly string[]
  readonly allowOverlappingWorktree?: boolean
  readonly mergeMode: SubagentMergeMode
  readonly verifyCommand?: string
  readonly worktreePool: WorktreePool
  readonly fileLeases: FileLeaseRegistry
  readonly worktreeBash?: WorktreeWorkerBashOperationsOptions
  readonly patchOptions?: SubagentPatchOptions
  readonly authorizeTier1Manifests?: (
    context: Tier1AuthorizationContext
  ) => Promise<Tier1AuthorizationDecision> | Tier1AuthorizationDecision
  readonly runStore: SubagentRunStorePort
  readonly eventSink?: SubagentEventSink
  readonly signal: AbortSignal
  readonly onRecordUpdated?: (record: SubagentRunRecord) => void
  readonly now?: () => number
  readonly runInsideWorktree: (context: {
    readonly worktreeLease: WorktreeLease
    readonly worktreeInfo: SubagentWorktreeInfo
    readonly writableInterceptors: ToolInterceptors
    readonly toolOverrides: readonly RegisteredAgentTool[]
  }) => Promise<SubagentRunOutcome>
  readonly settleOutcome: (outcome: SubagentRunOutcome) => Promise<SubagentRunOutcome>
}

/**
 * Isolated writable subagent execution wrapper:
 * 1. Acquires exclusive `FileLeaseRegistry` leases + `WorktreePool` sandbox + `worktreeBash`.
 * 2. Runs the unified `SubagentRunner` strictly inside the isolated worktree.
 * 3. Runs Tier-1 manifest exit authorization check when modified files touch Tier-1 paths.
 * 4. Auto-merges completed work when requested. Retains manual and recoverable interrupted
 *    changes with their leases for explicit review, resumption or discard.
 */
async function runWritableSubagent(input: RunWritableSubagentInput): Promise<SubagentRunOutcome> {
  const now = input.now ?? (() => Date.now())
  const { runId, sessionId, profile, mergeMode } = input
  const ownedPaths = input.ownedPaths && input.ownedPaths.length > 0 ? input.ownedPaths : undefined

  const emitWorktreeEvent = (
    kind: SubagentEventRecord['kind'],
    state: SubagentRunState | undefined,
    message: string,
    payload?: JsonObject
  ): void => {
    const event: SubagentEventRecord = {
      id: `evt_${randomUUID().slice(0, 12)}`,
      runId,
      sessionId,
      role: profile.id,
      kind,
      message,
      timestamp: now()
    }
    if (state !== undefined) event.state = state
    if (payload !== undefined) event.payload = payload
    publishActivity(input.runStore, input.eventSink, event)
  }

  let leaseInterceptorRegistry: FileLeaseRegistry | undefined
  let worktreeLease: WorktreeLease | undefined
  let retainWorktreeAndLeases = false
  let preserveWorktreeOnFailure = false

  try {
    const existingLease = input.worktreePool.get(runId)
    if (
      existingLease &&
      input.worktreeBash?.deniedReadPaths?.some(
        (path) => !existingLease.deniedReadPaths?.includes(path)
      )
    ) {
      throw new Error(
        'Workspace read restrictions changed. Review the saved changes and start a new worker.'
      )
    }

    // Isolated overlapping edits enforce their own scope without claiming shared paths.
    if (ownedPaths) {
      const registry = input.allowOverlappingWorktree ? new FileLeaseRegistry() : input.fileLeases
      if (!existingLease || registry.getLeases(runId).length === 0) {
        registry.acquire(runId, ownedPaths)
      }
      leaseInterceptorRegistry = registry
    }

    worktreeLease = existingLease
    if (!worktreeLease) {
      emitWorktreeEvent('progress', undefined, 'Preparing isolated worktree', {
        phase: 'preparing_worktree'
      })

      worktreeLease = await input.worktreePool.acquire(runId, {
        deniedReadPaths: input.worktreeBash?.deniedReadPaths,
        ownedPaths
      })
    }

    if (resolve(worktreeLease.worktreePath) === resolve(worktreeLease.mainCwd)) {
      throw new Error(
        `Refusing to execute writable subagent "${profile.id}" because acquired worktree path matches main workspace.`
      )
    }

    input.signal.throwIfAborted()

    const activeWorktreeInfo: SubagentWorktreeInfo = {
      state: 'active',
      worktreePath: worktreeLease.worktreePath,
      baseCommit: worktreeLease.headSha ?? undefined,
      ownedPaths: ownedPaths ? [...ownedPaths] : undefined,
      mergePolicy: mergeMode
    }
    const progressRecord = await input.runStore.updateWorktreeState(runId, {
      worktree: activeWorktreeInfo,
      updatedAt: now()
    })
    if (progressRecord) {
      input.onRecordUpdated?.(progressRecord)
      emitEventSafe(input.eventSink, { type: 'run_snapshot', run: progressRecord })
    }
    emitWorktreeEvent(
      'worktree_updated',
      'running',
      `Acquired isolated worktree at ${worktreeLease.worktreePath}.`
    )

    const writableInterceptors = leaseInterceptorRegistry
      ? composeRegistryInterceptors(
          createFileLeaseInterceptor(leaseInterceptorRegistry, runId, worktreeLease.worktreePath),
          createBulkheadGuardInterceptor()
        )
      : createBulkheadGuardInterceptor()
    if (!writableInterceptors) {
      throw new Error('Failed to compose writable worktree interceptors.')
    }

    const toolOverrides: RegisteredAgentTool[] = []
    if (input.allowedTools.includes('Bash')) {
      const { defaultTimeoutMs, ...bashOpsOptions } = input.worktreeBash ?? {}
      const workerBashOps = createWorktreeWorkerBashOperations(worktreeLease.worktreePath, {
        ...bashOpsOptions,
        deniedReadPaths: worktreeLease.deniedReadPaths
      })
      toolOverrides.push(
        registerTool(
          createBashTool({
            operations: workerBashOps,
            analyzer: defaultShellAnalyzer,
            defaultTimeoutMs
          })
        )
      )
    }

    const runnerOutcome = await input.runInsideWorktree({
      worktreeLease,
      worktreeInfo: activeWorktreeInfo,
      writableInterceptors,
      toolOverrides
    })

    if (
      !input.signal.aborted &&
      runnerOutcome.state !== 'aborted' &&
      runnerOutcome.state !== 'failed'
    ) {
      const redactedCommand =
        runnerOutcome.state === 'completed' && mergeMode === 'auto' && input.verifyCommand
          ? redactSecrets(input.verifyCommand).text.slice(0, 512)
          : undefined
      const verifyPayload: JsonObject = { phase: 'verifying_merge' }
      if (redactedCommand) verifyPayload.command = redactedCommand
      emitWorktreeEvent(
        'progress',
        undefined,
        redactedCommand ? 'Running verification' : 'Reviewing worktree changes',
        verifyPayload
      )
    }

    const diff = await inspectWorktreeDiff(worktreeLease)
    const worktree = { ...activeWorktreeInfo, diffStat: diff.diffStat }
    const interrupted =
      runnerOutcome.state === 'partial_budget' ||
      runnerOutcome.state === 'timeout' ||
      runnerOutcome.state === 'needs_decision'
    const completed = runnerOutcome.state === 'completed'
    if (!completed) {
      // A shell command can write outside its assigned paths. Check the whole patch
      // before retaining interrupted work. Manual merge repeats this check later.
      const gate =
        interrupted && diff.files.length > 0 && !input.signal.aborted
          ? await runExtractAndSecurityGate(worktreeLease.mainCwd, worktreeLease.worktreePath, {
              baseFileHashes: worktreeLease.baseFileHashes,
              ownedPaths
            })
          : undefined
      if (!gate?.ok || gate.touchedFiles.length === 0) {
        return await input.settleOutcome({
          ...runnerOutcome,
          worktree: { ...worktree, state: 'discarded' },
          error:
            gate && !gate.ok
              ? [runnerOutcome.error, gate.rejection.reason].filter(Boolean).join(' ')
              : runnerOutcome.error
        })
      }
    }

    if (input.authorizeTier1Manifests) {
      const tier1Paths = diff.files
        .map((entry) => entry.path)
        .filter((path) => getPathProtectionTier(path) === 1)
      if (tier1Paths.length > 0) {
        const decision = await input.authorizeTier1Manifests({
          runId,
          role: profile.id,
          tier1Paths,
          ownedPaths: ownedPaths ?? [],
          signal: input.signal
        })
        if (!decision.allowed) {
          const reason =
            decision.reason ?? `Tier-1 manifest authorization denied for: ${tier1Paths.join(', ')}.`
          return await input.settleOutcome({
            ...runnerOutcome,
            state: 'failed',
            summary: reason,
            error: reason,
            worktree: { ...worktree, state: 'discarded' },
            patchCommitted: false,
            patchRolledBack: false
          })
        }
      }
    }

    input.signal.throwIfAborted()
    if (completed && diff.diffStat.filesChanged === 0 && !input.verifyCommand?.trim()) {
      const saved = await input.settleOutcome({
        ...runnerOutcome,
        worktree: { ...worktree, state: 'none', worktreePath: undefined }
      })
      emitWorktreeEvent(
        'worktree_updated',
        saved.state,
        'No file changes detected; released isolated worktree.'
      )
      return saved
    }

    // A resumed worker must not auto-merge edits carried over from unfinished work.
    if (interrupted || mergeMode === 'manual') {
      if (!input.worktreePool.markReadyForMerge(runId)) {
        throw new Error('The isolated worktree is no longer available for review.')
      }
      const saved = await input.settleOutcome({
        ...runnerOutcome,
        state: interrupted ? runnerOutcome.state : 'waiting_merge',
        worktree: { ...worktree, state: 'ready_for_merge', mergePolicy: 'manual' }
      })
      retainWorktreeAndLeases = true
      emitWorktreeEvent(
        'worktree_updated',
        saved.state,
        interrupted
          ? 'Unfinished changes retained for manual review. Resume with SendAgent or review the diff.'
          : `Worktree ready for manual review (${diff.diffStat.filesChanged} file(s) changed).`
      )
      return saved
    }

    let merged: SubagentRunOutcome | undefined
    const patch = await input.worktreePool.merge(runId, {
      ...input.patchOptions,
      ownedPaths,
      verifyCommand: input.verifyCommand,
      scenarioId: `subagent:${profile.id}:${runId}`,
      cleanupOnCommit: false,
      // Review and save before releasing the merge lock and rollback snapshot.
      persistMerge: async (appliedFiles) => {
        input.signal.throwIfAborted()
        merged = await input.settleOutcome({
          ...runnerOutcome,
          worktree: { ...worktree, state: 'merged' },
          appliedFiles,
          patchCommitted: true,
          patchRolledBack: false
        })
        if (merged.state !== 'completed') throw new Error(merged.error ?? merged.summary)
      }
    })
    if (patch.committed) {
      if (!merged) throw new Error('Missing saved automatic worktree merge.')
      emitWorktreeEvent(
        'worktree_updated',
        'completed',
        `Committed ${patch.appliedFiles.length} file(s) into main workspace.`
      )
      return merged
    }

    preserveWorktreeOnFailure = input.patchOptions?.preserveWorktreeOnPatchFailure === true
    emitWorktreeEvent('worktree_updated', 'failed', patch.reason)
    return await input.settleOutcome({
      ...runnerOutcome,
      state: 'failed',
      error: patch.reason,
      summary: patch.reason,
      worktree: {
        ...worktree,
        state: patch.stage === 'base_currency_check' ? 'conflict' : 'ready_for_merge',
        conflictFiles: patch.conflicts ? [...patch.conflicts] : undefined
      },
      patchCommitted: false,
      patchRolledBack: patch.rolledBack
    })
  } finally {
    if (!retainWorktreeAndLeases) {
      leaseInterceptorRegistry?.release(runId)
      if (worktreeLease && (!preserveWorktreeOnFailure || input.signal.aborted)) {
        await input.worktreePool.cleanup(runId).catch(() => {})
      }
    }
  }
}

export { type RunWritableSubagentInput, runWritableSubagent }
