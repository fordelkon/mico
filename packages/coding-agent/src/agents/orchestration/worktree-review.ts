import type { SubagentRunRecord } from '@mico/protocol'
import type {
  DiscardWorktreeResult,
  MergeWorktreeRequest,
  MergeWorktreeResult
} from '../../ports/subagent-orchestrator'
import type {
  SubagentRunStorePort,
  SubagentWorktreeStateUpdate
} from '../../ports/subagent-run-store'
import { ToolValidationError } from '../../tools/core/contract'
import { getPathProtectionTier } from '../../workspace/fs/path-policy'
import { inspectWorktreeDiff, type WorktreePool } from '../isolation/worktree-pool'
import { isSettledSubagentState, type SubagentCoordinatorOptions } from './types'

interface ReviewContext {
  run: SubagentRunRecord
  store: SubagentRunStorePort
  pool: WorktreePool
  now: () => number
  releaseLeases?: () => void
}

interface MergeContext extends ReviewContext {
  request?: MergeWorktreeRequest
  patchTransaction?: SubagentCoordinatorOptions['patchTransaction']
  authorization?: {
    check: NonNullable<SubagentCoordinatorOptions['authorizeTier1Manifests']>
    signal: AbortSignal
  }
  redact?: (message: string) => string
}

// A resumed worker can reuse both IDs. Only the retained worktree path names this generation.
function requireReview(run: SubagentRunRecord, path: string) {
  const info = run.worktree
  if (
    !isSettledSubagentState(run.state) ||
    run.state === 'merged' ||
    run.state === 'discarded' ||
    (info?.state !== 'ready_for_merge' && info?.state !== 'conflict') ||
    info.worktreePath !== path
  ) {
    throw new ToolValidationError(
      'This worktree is not available for review. Refresh the worker list.'
    )
  }
  return info
}

async function saveDecision(context: ReviewContext, update: SubagentWorktreeStateUpdate) {
  const saved = await context.store.updateWorktreeState(context.run.runId, update)
  if (!saved) throw new Error('The worker was removed before its worktree decision could be saved.')
  return saved
}

/** Manual merges share a decision boundary across live coordinators and saved desktop workers. */
async function mergeRetainedWorktree(context: MergeContext): Promise<MergeWorktreeResult> {
  const { run, store, pool, request, authorization } = context
  if (run.state === 'needs_decision') {
    throw new ToolValidationError(
      'Resolve the pending decision and resume the worker before merging.'
    )
  }
  const { workerId, runId } = run
  return pool.withDecision(workerId, async ({ lease, merge }) => {
    const info = requireReview(run, lease.worktreePath)
    const history = await store.loadWorkerHistory(runId)
    const ownedPaths = info.ownedPaths ?? lease.ownedPaths ?? history?.ownedPaths

    async function reject(
      stage: string,
      message: string,
      rolledBack = false,
      conflicts?: readonly string[]
    ): Promise<MergeWorktreeResult> {
      const reason = context.redact?.(message) ?? message
      const saved = await saveDecision(context, {
        state: 'waiting_merge',
        worktree: {
          ...info,
          state: stage === 'base_currency_check' ? 'conflict' : 'ready_for_merge',
          conflictFiles: conflicts ? [...conflicts] : undefined
        },
        error: reason,
        updatedAt: context.now()
      })
      return {
        runId,
        workerId,
        committed: false,
        rolledBack,
        stage,
        reason,
        appliedFiles: [],
        conflicts,
        run: saved
      }
    }

    if (authorization) {
      const diff = await inspectWorktreeDiff(lease)
      const tier1Paths = diff.files
        .map((file) => file.path)
        .filter((path) => getPathProtectionTier(path) === 1)
      if (tier1Paths.length) {
        const decision = await authorization.check({
          runId,
          workerId,
          role: run.role,
          tier1Paths,
          ownedPaths: ownedPaths ?? [],
          signal: authorization.signal
        })
        if (!decision.allowed) {
          return reject(
            'extract_security_gate',
            decision.reason ??
              `Tier-1 manifest merge authorization denied for: ${tier1Paths.join(', ')}.`
          )
        }
      }
      authorization.signal.throwIfAborted()
    }

    let saved: SubagentRunRecord | undefined
    const result = await merge({
      ...context.patchTransaction,
      ownedPaths,
      verifyCommand: request?.verifyCommand ?? history?.verifyCommand,
      requiredChecks: request?.requiredChecks,
      scenarioId: `subagent-merge:${run.role}:${workerId}`,
      releaseLeases: context.releaseLeases,
      persistMerge: async () => {
        const ts = context.now()
        saved = await saveDecision(context, {
          state: 'merged',
          worktree: { ...info, state: 'merged', conflictFiles: undefined },
          error: null,
          finishedAt: ts,
          updatedAt: ts
        })
      }
    })
    if (!result.committed)
      return reject(result.stage, result.reason, result.rolledBack, result.conflicts)
    if (!saved) throw new Error('Missing saved worktree decision.')
    return {
      runId,
      workerId,
      committed: true,
      rolledBack: false,
      stage: result.stage,
      appliedFiles: result.appliedFiles,
      run: saved
    }
  })
}

/** Record the decision before relinquishing the only live copy of the patch. */
async function discardRetainedWorktree(
  context: ReviewContext,
  reason?: string
): Promise<DiscardWorktreeResult> {
  const { run, pool } = context
  const { workerId, runId } = run
  return pool.withDecision(workerId, async ({ lease, discard }) => {
    const info = requireReview(run, lease.worktreePath)
    let saved: SubagentRunRecord | undefined
    const discarded = await discard(context.releaseLeases, async () => {
      const ts = context.now()
      saved = await saveDecision(context, {
        state: 'discarded',
        worktree: { ...info, state: 'discarded', conflictFiles: undefined },
        error: null,
        summary: reason ? `Worktree discarded: ${reason}` : 'Worktree discarded.',
        finishedAt: ts,
        updatedAt: ts
      })
    })
    if (!saved) throw new Error('Missing saved worktree decision.')
    return { runId, workerId, discarded, run: saved }
  })
}

export { discardRetainedWorktree, mergeRetainedWorktree }
