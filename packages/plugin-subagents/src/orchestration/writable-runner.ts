import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import {
  createBashTool,
  getPathProtectionTier,
  redactSecrets,
  type RegisteredAgentTool,
  registerTool,
  type SubagentEventSink,
  type SubagentRunStorePort,
  type ToolInterceptors
} from '@mico/coding-agent/primitives'
import type { JsonObject } from '@mico/ai-providers'
import type {
  SubagentEventRecord,
  SubagentMergeMode,
  SubagentProfile,
  SubagentRunRecord,
  SubagentRunState,
  SubagentWorktreeInfo
} from '@mico/protocol'
import { createFileLeaseInterceptor, FileLeaseRegistry } from '../isolation/file-leases'
import {
  type PatchTransactionResult,
  runExtractAndSecurityGate
} from '../isolation/patch-transaction'
import {
  createBulkheadGuardInterceptor,
  createWorktreeWorkerBashOperations,
  inspectWorktreeDiff,
  type WorktreeLease,
  type WorktreePool,
  type WorktreeWorkerBashOperationsOptions
} from '../isolation/worktree-pool'
import { composeRegistryInterceptors, type SubagentShellAnalyzer } from './ports'
import type {
  SubagentPatchOptions,
  SubagentRunOutcome,
  Tier1AuthorizationContext,
  Tier1AuthorizationDecision
} from './types'

interface RunWritableSubagentInput {
  readonly runId: string
  readonly sessionId: string
  readonly workerId: string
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
  readonly shellAnalyzer?: SubagentShellAnalyzer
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

function emitSink(
  sink: SubagentEventSink | undefined,
  event: Parameters<SubagentEventSink['emit']>[0]
): void {
  if (!sink) return
  try {
    sink.emit(event)
  } catch {
    // Best-effort live observer.
  }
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
  const { workerId, runId, sessionId, profile, mergeMode } = input
  const ownedPaths = input.ownedPaths && input.ownedPaths.length > 0 ? input.ownedPaths : undefined
  const useExclusiveSharedLeases = ownedPaths !== undefined && !input.allowOverlappingWorktree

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
      workerId,
      role: profile.id,
      kind,
      message,
      timestamp: now()
    }
    if (state !== undefined) event.state = state
    if (payload !== undefined) event.payload = payload
    void Promise.resolve(input.runStore.appendEvent(event)).catch(() => {})
    emitSink(input.eventSink, { type: 'event', event })
  }

  let acquiredLeases = false
  let leaseInterceptorRegistry: FileLeaseRegistry | undefined
  let worktreeLease: WorktreeLease | undefined
  let retainWorktreeAndLeases = false
  let preserveWorktreeOnFailure = false

  try {
    // Re-use an existing worktree/lease if resuming a waiting_merge worker, else acquire fresh.
    const existingLease = input.worktreePool.get(workerId)
    if (existingLease !== undefined) {
      if (
        input.worktreeBash?.deniedReadPaths?.some(
          (path) => !existingLease.deniedReadPaths?.includes(path)
        )
      ) {
        throw new Error(
          'Workspace read restrictions changed. Review the saved changes and start a new worker.'
        )
      }
      worktreeLease = existingLease
      if (useExclusiveSharedLeases) {
        if (input.fileLeases.getLeases(workerId).length === 0) {
          const leaseResult = input.fileLeases.tryAcquire(workerId, ownedPaths)
          if (!leaseResult.acquired) {
            throw new Error(leaseResult.reason)
          }
          acquiredLeases = true
        } else {
          acquiredLeases = true
        }
        leaseInterceptorRegistry = input.fileLeases
      } else if (ownedPaths !== undefined) {
        const scopedLeases = new FileLeaseRegistry()
        const leaseResult = scopedLeases.tryAcquire(workerId, ownedPaths)
        if (!leaseResult.acquired) {
          throw new Error(leaseResult.reason)
        }
        leaseInterceptorRegistry = scopedLeases
      }
    } else {
      if (useExclusiveSharedLeases) {
        const leaseResult = input.fileLeases.tryAcquire(workerId, ownedPaths)
        if (!leaseResult.acquired) {
          throw new Error(leaseResult.reason)
        }
        acquiredLeases = true
        leaseInterceptorRegistry = input.fileLeases
      } else if (ownedPaths !== undefined) {
        const scopedLeases = new FileLeaseRegistry()
        const leaseResult = scopedLeases.tryAcquire(workerId, ownedPaths)
        if (!leaseResult.acquired) {
          throw new Error(leaseResult.reason)
        }
        leaseInterceptorRegistry = scopedLeases
      }

      emitWorktreeEvent('progress', undefined, 'Preparing isolated worktree', {
        phase: 'preparing_worktree'
      })

      worktreeLease = await input.worktreePool.acquire(workerId, {
        keepAliveOnComplete: mergeMode === 'manual',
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
      emitSink(input.eventSink, { type: 'run_snapshot', run: progressRecord })
    }
    emitWorktreeEvent(
      'worktree_updated',
      'running',
      `Acquired isolated worktree at ${worktreeLease.worktreePath}.`
    )

    const writableInterceptors = leaseInterceptorRegistry
      ? composeRegistryInterceptors(
          createFileLeaseInterceptor(
            leaseInterceptorRegistry,
            workerId,
            worktreeLease.worktreePath
          ),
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
            analyzer: input.shellAnalyzer,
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

    // Non-mutating diff summary for worktree metadata and Tier-1 exit authorization.
    const diff = await inspectWorktreeDiff(worktreeLease)
    const tier1Touched = diff.files
      .map((entry) => entry.path)
      .filter((relPath) => getPathProtectionTier(relPath) === 1)

    let finalState: SubagentRunState = runnerOutcome.state
    let finalSummary = runnerOutcome.summary
    let finalError = runnerOutcome.error
    let finalWorktreeInfo: SubagentWorktreeInfo = {
      ...activeWorktreeInfo,
      diffStat: diff.diffStat
    }
    let appliedFiles: readonly string[] | undefined
    let patchCommitted: boolean | undefined
    let patchRolledBack: boolean | undefined

    const interrupted =
      runnerOutcome.state === 'partial_budget' ||
      runnerOutcome.state === 'timeout' ||
      runnerOutcome.state === 'needs_decision'
    let recoverable = false
    if (interrupted && diff.files.length > 0 && !input.signal.aborted) {
      // A shell command can write outside its assigned paths. Check the entire patch before
      // offering it for review. A later manual merge repeats the gate against the live tree.
      const gate = await runExtractAndSecurityGate(
        worktreeLease.mainCwd,
        worktreeLease.worktreePath,
        {
          baseFileHashes: worktreeLease.baseFileHashes,
          ownedPaths,
          antiCheatScanner:
            input.patchOptions?.antiCheatScanner ?? input.worktreePool.antiCheatScanner
        }
      )
      if (gate.ok) {
        recoverable = gate.touchedFiles.length > 0
      } else {
        finalError = [finalError, gate.rejection.reason].filter(Boolean).join(' ')
      }
    }

    if (runnerOutcome.state === 'completed' || recoverable) {
      // Optional Tier-1 manifest exit authorization gate before commit or ready_for_merge.
      if (tier1Touched.length > 0 && input.authorizeTier1Manifests) {
        const decision = await input.authorizeTier1Manifests({
          runId,
          workerId,
          role: profile.id,
          tier1Paths: tier1Touched,
          ownedPaths: ownedPaths ?? [],
          signal: input.signal
        })
        if (!decision.allowed) {
          finalState = 'failed'
          finalError =
            decision.reason ??
            `Tier-1 manifest authorization denied for: ${tier1Touched.join(', ')}.`
          finalSummary = finalError
          finalWorktreeInfo = {
            ...finalWorktreeInfo,
            state: 'discarded'
          }
          patchCommitted = false
          patchRolledBack = false
        }
      }

      if (
        finalState === 'completed' &&
        diff.diffStat.filesChanged === 0 &&
        !input.verifyCommand?.trim()
      ) {
        finalWorktreeInfo = {
          ...finalWorktreeInfo,
          state: 'none',
          worktreePath: undefined
        }
        emitWorktreeEvent(
          'worktree_updated',
          'completed',
          'No file changes detected; released isolated worktree.'
        )
      } else if (finalState !== 'failed' && (recoverable || mergeMode === 'manual')) {
        input.signal.throwIfAborted()
        if (!input.worktreePool.markReadyForMerge(workerId)) {
          throw new Error('The isolated worktree is no longer available for review.')
        }
        if (!recoverable) finalState = 'waiting_merge'
        finalWorktreeInfo = {
          ...finalWorktreeInfo,
          state: 'ready_for_merge',
          // A resumed worker must not auto-merge edits carried over from an unfinished run.
          mergePolicy: 'manual'
        }
      } else if (finalState === 'completed' && mergeMode === 'auto') {
        const patchResult: PatchTransactionResult = await input.worktreePool.merge(workerId, {
          ownedPaths,
          verifyCommand: input.verifyCommand,
          verifyTimeoutMs: input.patchOptions?.verifyTimeoutMs,
          verifySandboxMode: input.patchOptions?.verifySandboxMode,
          verifySandboxFailClosed: input.patchOptions?.verifySandboxFailClosed,
          verifyDenyNetwork: input.patchOptions?.verifyDenyNetwork,
          antiCheatScanner: input.patchOptions?.antiCheatScanner,
          receiptCodec: input.patchOptions?.receiptCodec,
          bashOperationsFactory: input.patchOptions?.bashOperationsFactory,
          gitExecutable: input.patchOptions?.gitExecutable,
          runVerifyCommand: input.patchOptions?.runVerifyCommand,
          scenarioId: `subagent:${profile.id}:${workerId}`,
          cleanupOnCommit: false
        })

        if (patchResult.committed) {
          appliedFiles = [...patchResult.appliedFiles]
          patchCommitted = true
          patchRolledBack = false
          finalWorktreeInfo = {
            ...finalWorktreeInfo,
            state: 'merged'
          }
          emitWorktreeEvent(
            'worktree_updated',
            'completed',
            `Committed ${patchResult.appliedFiles.length} file(s) into main workspace.`
          )
        } else {
          patchCommitted = false
          patchRolledBack = patchResult.rolledBack
          finalState = 'failed'
          finalError = patchResult.reason
          finalSummary = patchResult.reason
          finalWorktreeInfo = {
            ...finalWorktreeInfo,
            state: patchResult.stage === 'base_currency_check' ? 'conflict' : 'ready_for_merge',
            conflictFiles: patchResult.conflicts ? [...patchResult.conflicts] : undefined
          }
          if (input.patchOptions?.preserveWorktreeOnPatchFailure === true) {
            preserveWorktreeOnFailure = true
          }
          emitWorktreeEvent('worktree_updated', 'failed', patchResult.reason)
        }
      }
    } else {
      finalWorktreeInfo = {
        ...finalWorktreeInfo,
        state: 'discarded'
      }
    }

    // Keep the worktree leased until review and durable settlement have both succeeded.
    const finalOutcome = await input.settleOutcome({
      ...runnerOutcome,
      state: finalState,
      summary: finalSummary,
      error: finalError,
      worktree: finalWorktreeInfo,
      appliedFiles,
      patchCommitted,
      patchRolledBack
    })
    if (
      finalWorktreeInfo.state === 'ready_for_merge' &&
      finalWorktreeInfo.mergePolicy === 'manual'
    ) {
      retainWorktreeAndLeases = true
      emitWorktreeEvent(
        'worktree_updated',
        finalOutcome.state,
        recoverable
          ? 'Unfinished changes retained for manual review. Resume with SendAgent or review the diff.'
          : `Worktree ready for manual review (${diff.diffStat.filesChanged} file(s) changed).`
      )
    }
    return finalOutcome
  } finally {
    if (!retainWorktreeAndLeases) {
      if (acquiredLeases) {
        input.fileLeases.release(workerId)
      }
      if (worktreeLease && (!preserveWorktreeOnFailure || input.signal.aborted)) {
        await input.worktreePool.cleanup(workerId).catch(() => {})
      }
    }
  }
}

export { type RunWritableSubagentInput, runWritableSubagent }
