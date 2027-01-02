import { randomUUID } from 'node:crypto'
import type { SubagentEventRecord, SubagentRunRecord } from '@mico/protocol'
import type { TurnObservations } from '../../../context/observations/projection-state'
import type { SubagentRunStorePort } from '../../../ports/subagent-store'
import { spillOversizedTextToCas } from '../policies/budget-guard'
import { snapshotWorkerHistory } from '../state/worker-state'
import type { SubagentCoordinatorOptions, SubagentRunOutcome } from '../types'
import type { WorkerRun } from './worker-executor'

interface SettlementContext {
  options: SubagentCoordinatorOptions
  runStore: SubagentRunStorePort
  signal: AbortSignal
  workerObservations: TurnObservations
  observationRunId?: string
  now: () => number
  onSaved: (record: SubagentRunRecord) => Promise<void>
  appendEvent: (event: SubagentEventRecord) => void
}

/** Publish the final report only after the run and its resumable history have been saved. */
function createWorkerSettlement(params: WorkerRun, context: SettlementContext) {
  const { options, workerObservations, observationRunId, signal } = context
  const persistOutcome = async (outcome: SubagentRunOutcome): Promise<SubagentRunOutcome> => {
    const finishedAt = context.now()
    const record = await context.runStore.settleRun(params.runId, {
      state: outcome.state,
      effectiveContextMode: outcome.effectiveContextMode,
      forkFallbackReason: outcome.forkFallbackReason,
      budget: outcome.budget,
      usage: outcome.usage,
      worktree: outcome.worktree,
      summary: outcome.summary,
      artifactHandle: outcome.artifactHandle,
      structuredOutput: outcome.structuredOutput,
      error: outcome.error,
      finishedAt,
      updatedAt: finishedAt,
      history: snapshotWorkerHistory(params, outcome.history, finishedAt)
    })
    if (record) {
      await context.onSaved(record)
    } else if (outcome.patchCommitted || outcome.worktree?.state === 'ready_for_merge') {
      throw new Error('The worker was removed before its changes could be saved.')
    }
    const { state } = outcome
    context.appendEvent({
      id: `evt_${randomUUID().slice(0, 12)}`,
      runId: params.runId,
      sessionId: options.sessionId,
      role: params.profile.id,
      kind:
        state === 'completed' ||
        state === 'partial_budget' ||
        state === 'needs_decision' ||
        state === 'waiting_merge'
          ? 'completed'
          : state === 'aborted'
            ? 'aborted'
            : 'failed',
      state,
      message: outcome.error ?? outcome.summary.slice(0, 512),
      timestamp: finishedAt
    })
    const taskNodeId = record?.taskNodeId ?? params.existingRecord.taskNodeId
    return taskNodeId !== undefined ? { ...outcome, taskNodeId } : outcome
  }

  const settleOutcome = async (outcome: SubagentRunOutcome): Promise<SubagentRunOutcome> => {
    // Automatic merges still hold the workspace lock and rollback snapshot here.
    if (outcome.patchCommitted) {
      signal.throwIfAborted()
      if (outcome.state !== 'completed') throw new Error(outcome.error ?? outcome.summary)
    }
    const spilled = spillOversizedTextToCas(outcome.summary, {
      observations: options.parentObservations ?? workerObservations,
      secondaryObservations: options.parentObservations ? workerObservations : undefined,
      toolName: 'SpawnAgent',
      runId: observationRunId,
      kind: 'subagent_report',
      label: 'subagent report'
    })
    return persistOutcome({
      ...outcome,
      summary: spilled.text,
      artifactHandle: spilled.artifactHandle
    })
  }
  return { settleOutcome, persistOutcome }
}

export { createWorkerSettlement }
