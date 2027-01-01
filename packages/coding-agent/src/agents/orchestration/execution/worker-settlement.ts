import { randomUUID } from 'node:crypto'
import type { SubagentEventRecord, SubagentRunRecord } from '@mico/protocol'
import type { TurnObservations } from '../../../context/observations/projection-state'
import type { SubagentRunStorePort } from '../../../ports/subagent-run-store'
import { spillOversizedTextToCas } from '../policies/budget-guard'
import type { SubagentCoordinatorOptions, SubagentRunOutcome } from '../types'
import type { WorkerRun } from './worker-executor'
import { snapshotWorkerHistory } from '../state/worker-history'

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

async function reviewReport(
  params: WorkerRun,
  outcome: SubagentRunOutcome,
  { options, signal }: SettlementContext
) {
  if (!options.onAfterDelegate) return outcome
  const { runId, profile, parentToolCallId, delegationDepth, allowedTools, ownedPaths } = params
  let decision
  try {
    decision = await options.onAfterDelegate({
      runId,
      profile,
      role: profile.id,
      parentToolCallId,
      task: params.promptText,
      isResume: params.resumed,
      delegationDepth,
      allowedTools,
      isWritable: params.isolationMode !== 'shared-readonly',
      ownedPaths,
      outcome,
      rawReport: outcome.rawReport,
      rootEvidence: options.getRootEvidence?.() ?? options.rootEvidence,
      signal
    })
  } catch (error) {
    if (signal.aborted) throw error
    decision = {
      action: 'block' as const,
      reason:
        error instanceof Error
          ? `Subagent return blocked by onAfterDelegate hook: ${error.message}`
          : 'Subagent return blocked by onAfterDelegate hook.'
    }
  }
  signal.throwIfAborted()
  if (!decision || decision.action === 'allow') return outcome
  const blocked = decision.action === 'block'
  const summary =
    decision.action === 'block'
      ? decision.reason || 'Subagent return blocked by onAfterDelegate hook.'
      : decision.summary
  return {
    ...outcome,
    state: blocked ? ('failed' as const) : outcome.state,
    summary,
    error: blocked || outcome.error !== undefined ? summary : undefined,
    rawReport: undefined,
    artifactHandle: undefined,
    structuredOutput: undefined
  }
}

/** Publish the reviewed report only after the run and its resumable history have been saved. */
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

  const settleOutcome = async (result: SubagentRunOutcome): Promise<SubagentRunOutcome> => {
    const outcome = await reviewReport(params, result, context)
    // Automatic merges still hold the workspace lock and rollback snapshot here.
    if (outcome.patchCommitted) {
      signal.throwIfAborted()
      if (outcome.state !== 'completed') throw new Error(outcome.error ?? outcome.summary)
    }
    const spilled = spillOversizedTextToCas(outcome.summary, {
      observations: options.parentObservations ?? workerObservations,
      secondaryObservations: options.parentObservations ? workerObservations : undefined,
      customSpill: options.onSpillArtifact
        ? (content, byteLength) =>
            options.onSpillArtifact?.(content, {
              runId: params.runId,
              role: params.profile.id,
              byteLength
            })
        : undefined,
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
