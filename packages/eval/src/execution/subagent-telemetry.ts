import { isActiveSubagentState } from '@mico/coding-agent'
import {
  type JsonValue,
  SUBAGENT_MESSAGE_KINDS,
  SUBAGENT_SEND_INTENTS,
  type SubagentEventRecord,
  type SubagentRunRecord,
  type SubagentStreamEvent
} from '@mico/protocol'
import * as z from 'zod'
import type {
  EvalCollaboration,
  EvalScenario,
  EvalTrialMetrics,
  EvalTrialResult
} from '../contracts'
import { classifyFailureAttribution } from '../reporting/attribution'
import { WORKSPACE_TOOL_NAMES } from '../shared/tools'

type CollaborationCriteria = NonNullable<EvalScenario['collaboration']>
type CollaborationBatch = NonNullable<EvalCollaboration['batch']>
type CollaborationEvidence = Pick<
  EvalCollaboration,
  'completed' | 'grounded' | 'peakGrounded' | 'batch'
>
type SubagentDelegationMetrics = NonNullable<EvalTrialMetrics['delegation']>

interface SubagentTelemetryOptions {
  readonly collaboration?: CollaborationCriteria
  readonly coordination?: boolean
  readonly trackMaxCompletedDepth?: boolean
}

interface SubagentTelemetrySnapshot {
  readonly delegation: SubagentDelegationMetrics
  readonly workerEvidence?: CollaborationEvidence
  readonly coordination?: EvalTrialMetrics['coordination']
}

type Worker = Pick<SubagentRunRecord, 'role' | 'contextMode' | 'effectiveContextMode'> & {
  batchId?: string
  reportCode?: string
}

const identifier = z.string().trim().min(1)

function isId(value: JsonValue | undefined): value is string {
  return value !== undefined && identifier.safeParse(value).success
}

function assignmentKey(runId: string, assignmentId: string | undefined): string {
  return assignmentId ? JSON.stringify([runId, assignmentId]) : runId
}

function countMatches(sent: ReadonlySet<string>, received: ReadonlySet<string>): number {
  let matches = 0
  for (const id of sent) if (received.has(id)) matches++
  return matches
}

function checkBatch(criteria: CollaborationCriteria, workers: Worker[]): CollaborationBatch {
  const missingRoles = (criteria.requiredRoles ?? []).filter(
    (role) => !workers.some((worker) => worker.role === role)
  )
  const missingReportCodes = (criteria.requiredReportCodes ?? []).filter(
    (code) => !workers.some((worker) => worker.reportCode === code)
  )
  const hasFork = workers.some((worker) => worker.effectiveContextMode === 'fork')
  // A fork fallback does not count as an independent assignment.
  const hasIsolated = workers.some(
    (worker) => worker.contextMode === 'isolated' && worker.effectiveContextMode === 'isolated'
  )
  return {
    workers: workers.length,
    missingRoles,
    missingReportCodes,
    hasFork,
    hasIsolated,
    passed:
      workers.length >= (criteria.requiredParallelWorkers ?? 0) &&
      !missingRoles.length &&
      !missingReportCodes.length &&
      (!criteria.requireMixedContext || (hasFork && hasIsolated))
  }
}

function createCollaborationState(criteria: CollaborationCriteria) {
  const completed = new Map<string, Worker>()
  const usedWorkspace = new Set<string>()
  const executing = new Set<string>()
  const starts: string[][] = []

  return {
    onEvent(event: SubagentEventRecord, currentKey: string): void {
      const { kind, toolName, payload } = event
      if (
        kind === 'tool_call' &&
        toolName &&
        WORKSPACE_TOOL_NAMES.has(toolName) &&
        payload?.phase === 'end' &&
        payload.isError === false
      ) {
        usedWorkspace.add(currentKey)
      }
    },
    onRunSnapshot(run: SubagentRunRecord, previousKey: string, currentKey: string): void {
      const { state, summary, role, contextMode, effectiveContextMode } = run
      // A resume reuses runId. Its report cannot inherit earlier reads or overlap.
      if (previousKey !== currentKey) {
        executing.delete(previousKey)
        completed.delete(previousKey)
      }
      if (state === 'completed' && summary?.trim()) {
        const words = criteria.requiredReportCodes && new Set(summary.match(/[\w-]+/g))
        const codes = criteria.requiredReportCodes?.filter((code) => words?.has(code))
        completed.set(currentKey, {
          role,
          contextMode,
          effectiveContextMode,
          batchId: run.delegationDepth === 1 ? run.parentToolCallId : undefined,
          reportCode: codes?.length === 1 ? codes[0] : undefined
        })
      } else {
        completed.delete(currentKey)
      }
      if (state !== 'running' && state !== 'wrapping_up') {
        executing.delete(currentKey)
      } else if (!executing.has(currentKey)) {
        executing.add(currentKey)
        starts.push([...executing])
      }
    },
    snapshot(): CollaborationEvidence {
      // Only workers that eventually delivered a report contribute to effective overlap.
      const grounded = new Map([...completed].filter(([id]) => usedWorkspace.has(id)))
      let peakGrounded = 0
      let batch = criteria.requiredParallelWorkers ? checkBatch(criteria, []) : undefined
      for (const group of starts) {
        const workers = group.flatMap((id) => grounded.get(id) ?? [])
        peakGrounded = Math.max(peakGrounded, workers.length)
        if (!batch || batch.passed) continue
        // Never pool roles, contexts or reports from separate SpawnAgent calls.
        for (const batchId of new Set(workers.map((worker) => worker.batchId))) {
          if (!batchId) continue
          const candidate = checkBatch(
            criteria,
            workers.filter((worker) => worker.batchId === batchId)
          )
          if (candidate.passed || candidate.workers > batch.workers) batch = candidate
          if (batch.passed) break
        }
      }
      return {
        completed: completed.size,
        grounded: grounded.size,
        peakGrounded,
        ...(batch && { batch })
      }
    }
  }
}

function createCoordinationState() {
  const workerMessages = new Set<string>()
  const questions = new Set<string>()
  const replies = new Map<string, string>()
  const asks = new Set<string>()
  const responses = new Set<string>()
  const parentMessages = new Set<string>()
  const peerFindings = new Set<string>()
  const included = new Set<string>()
  const deferred = new Set<string>()
  const resumed = new Set<string>()

  return {
    onRunSnapshot(run: SubagentRunRecord, currentAssignmentId: string | undefined): void {
      if (run.state === 'needs_decision') {
        deferred.add(JSON.stringify([run.runId, currentAssignmentId]))
      }
    },
    onEvent(event: SubagentEventRecord, currentAssignmentId: string | undefined): void {
      const { runId, kind, payload } = event
      if (!payload || (kind !== 'progress' && kind !== 'message_sent')) return
      const assignment = isId(payload.assignmentId) ? payload.assignmentId : currentAssignmentId
      const key = (id: string) => JSON.stringify([runId, assignment, id])

      // Resume starts another assignment directly, outside the live steering queue.
      if (kind === 'message_sent' && payload.intent === 'resume') {
        if (assignment) resumed.add(JSON.stringify([runId, assignment]))
        return
      }
      if (kind === 'progress' && payload.source === 'AgentCoordination') {
        if (payload.status === 'included' && Array.isArray(payload.messageIds)) {
          for (const id of payload.messageIds) if (isId(id)) included.add(key(id))
        } else if (
          payload.status === 'queued' &&
          payload.kind === 'finding' &&
          isId(payload.fromRunId) &&
          payload.fromRunId !== runId &&
          isId(payload.messageId)
        ) {
          peerFindings.add(key(payload.messageId))
        }
        return
      }
      if (!isId(payload.messageId)) return
      const id = key(payload.messageId)
      if (kind === 'message_sent') {
        if (!SUBAGENT_SEND_INTENTS.some((intent) => intent === payload.intent)) return
        if (payload.source !== 'user') {
          parentMessages.add(id)
          if (payload.intent === 'ask') asks.add(id)
        }
        if (payload.intent === 'reply' && isId(payload.replyTo)) {
          replies.set(id, key(payload.replyTo))
        }
      } else if (
        payload.source === 'MessageParent' &&
        SUBAGENT_MESSAGE_KINDS.some((value) => value === payload.kind)
      ) {
        workerMessages.add(id)
        if (payload.kind === 'question' || payload.kind === 'blocked') {
          questions.add(id)
        } else if (payload.kind === 'finding' && isId(payload.replyTo)) {
          responses.add(key(payload.replyTo))
        }
      }
    },
    snapshot(): EvalTrialMetrics['coordination'] {
      if (
        !workerMessages.size &&
        !parentMessages.size &&
        !peerFindings.size &&
        !deferred.size &&
        !resumed.size
      ) {
        return undefined
      }
      const answered = new Set<string>()
      const answersIncluded = new Set<string>()
      for (const [reply, question] of replies) {
        if (!questions.has(question)) continue
        answered.add(question)
        if (included.has(reply)) answersIncluded.add(question)
      }
      return {
        workerMessages: workerMessages.size,
        questions: questions.size,
        questionsAnswered: answered.size,
        answersIncluded: answersIncluded.size,
        parentAsks: asks.size,
        parentAsksAnswered: countMatches(asks, responses),
        parentMessages: parentMessages.size,
        parentMessagesIncluded: countMatches(parentMessages, included),
        peerFindingsQueued: peerFindings.size,
        peerFindingsIncluded: countMatches(peerFindings, included),
        deferredDecisions: deferred.size,
        resumedAssignments: resumed.size
      }
    }
  }
}

/**
 * Tracks delegation counts, collaboration grounding/batch evidence, and coordination message
 * delivery from a single `SubagentStreamEvent` sink sharing one `runId -> assignmentId` map.
 */
function createSubagentTelemetryTracker(options: SubagentTelemetryOptions = {}) {
  const runAssignments = new Map<string, string>()
  const runs = new Set<string>()
  const active = new Set<string>()
  let peakActive = 0
  let maxCompletedDepth = options.trackMaxCompletedDepth ? 0 : undefined
  const collaboration = options.collaboration
    ? createCollaborationState(options.collaboration)
    : undefined
  const coordination = options.coordination ? createCoordinationState() : undefined

  return {
    observe(event: SubagentStreamEvent): void {
      if (event.type === 'run_snapshot') {
        const { run } = event
        const { runId, assignmentId, state } = run
        const previousKey = assignmentKey(runId, runAssignments.get(runId))
        if (assignmentId) runAssignments.set(runId, assignmentId)
        const currentAssignmentId = runAssignments.get(runId)
        const currentKey = assignmentKey(runId, currentAssignmentId)

        runs.add(runId)
        if (isActiveSubagentState(state)) active.add(runId)
        else active.delete(runId)
        peakActive = Math.max(peakActive, active.size)
        if (maxCompletedDepth !== undefined && state === 'completed' && run.summary?.trim()) {
          maxCompletedDepth = Math.max(maxCompletedDepth, run.delegationDepth)
        }
        collaboration?.onRunSnapshot(run, previousKey, currentKey)
        coordination?.onRunSnapshot(run, currentAssignmentId)
        return
      }
      if (event.type !== 'event') return
      const currentAssignmentId = runAssignments.get(event.event.runId)
      collaboration?.onEvent(event.event, assignmentKey(event.event.runId, currentAssignmentId))
      coordination?.onEvent(event.event, currentAssignmentId)
    },
    snapshot(): SubagentTelemetrySnapshot {
      return {
        delegation: {
          runs: runs.size,
          peakActive,
          ...(maxCompletedDepth !== undefined && { maxCompletedDepth })
        },
        ...(collaboration && { workerEvidence: collaboration.snapshot() }),
        ...(coordination && { coordination: coordination.snapshot() })
      }
    }
  }
}

type SubagentTelemetryTracker = ReturnType<typeof createSubagentTelemetryTracker>

/** Keep bounded facts from summaries. Tool events expose success but omit file paths. */
function createCollaborationTracker(criteria: CollaborationCriteria) {
  const runAssignments = new Map<string, string>()
  const state = createCollaborationState(criteria)
  return {
    observe(event: SubagentStreamEvent): void {
      if (event.type === 'run_snapshot') {
        const { run } = event
        const previousKey = assignmentKey(run.runId, runAssignments.get(run.runId))
        if (run.assignmentId) runAssignments.set(run.runId, run.assignmentId)
        const currentKey = assignmentKey(run.runId, runAssignments.get(run.runId))
        state.onRunSnapshot(run, previousKey, currentKey)
        return
      }
      if (event.type === 'event') {
        state.onEvent(
          event.event,
          assignmentKey(event.event.runId, runAssignments.get(event.event.runId))
        )
      }
    },
    snapshot(): CollaborationEvidence {
      return state.snapshot()
    }
  }
}

/** Keep identifiers only. A fan-out is one delivery per recipient, even on replay. */
function createCoordinationTracker() {
  const tracker = createSubagentTelemetryTracker({ coordination: true })
  return {
    observe(event: SubagentStreamEvent): void {
      tracker.observe(event)
    },
    snapshot(): EvalTrialMetrics['coordination'] {
      return tracker.snapshot().coordination
    }
  }
}

/** This diagnostic leaves the task grader independent of optional delegation choices. */
function scoreCollaboration(
  criteria: CollaborationCriteria,
  evidence: CollaborationEvidence,
  trial: EvalTrialResult
): EvalCollaboration {
  const attempted =
    Boolean(trial.metrics.delegation?.runs) ||
    trial.trajectory.some((step) => step.toolName === 'SpawnAgent')
  let route: EvalCollaboration['route'] = 'solo'
  if (attempted) {
    if (!evidence.completed) route = 'no-result'
    else if (!evidence.grounded) route = 'report-only'
    else route = evidence.peakGrounded > 1 ? 'parallel' : 'assisted'
  }
  let outcome: EvalCollaboration['outcome'] = 'failed'
  if (classifyFailureAttribution(trial.failureCategory) === 'infrastructure') {
    outcome = 'blocked'
  } else if (trial.passed) {
    outcome = trial.metrics.verifiedAfterLastEdit ? 'verified' : 'unverified'
  }
  const routeSupported =
    criteria.requiredParallelWorkers === undefined
      ? !attempted || evidence.grounded > 0
      : evidence.batch?.passed === true
  return {
    taskKind: criteria.taskKind,
    route,
    ...evidence,
    outcome,
    verifiedSuccess: outcome === 'blocked' ? null : outcome === 'verified' && routeSupported
  }
}

export {
  type CollaborationCriteria,
  type CollaborationEvidence,
  createCollaborationTracker,
  createCoordinationTracker,
  createSubagentTelemetryTracker,
  type SubagentDelegationMetrics,
  type SubagentTelemetryOptions,
  type SubagentTelemetrySnapshot,
  type SubagentTelemetryTracker,
  scoreCollaboration
}
