import type { TaskProgress } from '@mico/protocol'
import {
  MAX_PLAN_CONSTRAINTS,
  MAX_PLAN_FOLDS,
  type SessionPlanState,
  SessionPlanStateSchema
} from '@shared/ipc/schemas/plan-state'
import { DEFAULT_BRANCH_ID } from '../persistence/primitives'
import type { SessionTaskGraphStore } from './task-graph'

type SessionPlanConstraintEntry = {
  readonly id: string
  readonly kind: string
  readonly content: string
  readonly createdAt: number
}

type SessionPlanFoldEntry = {
  readonly id: string
  readonly summary: string
  readonly startSequence: number
  readonly endSequence: number
  readonly estimatedSavedTokens: number
  readonly retainedHandles: readonly string[]
  readonly createdAt: number
}

type SessionPlanTaintEntry = {
  readonly privateDataRead: boolean
  readonly untrustedExternalIngested: boolean
}

type SessionPlanStateSources = {
  readonly taskGraph: Pick<SessionTaskGraphStore, 'read'>
  readonly readTaskProgress: (sessionId: string) => TaskProgress | null
  readonly listConstraints: (
    sessionId: string,
    options?: { branchId?: string }
  ) => readonly SessionPlanConstraintEntry[]
  readonly listContextFolds: (
    sessionId: string,
    options?: { branchId?: string }
  ) => readonly SessionPlanFoldEntry[]
  readonly readSessionTaint: (sessionId: string) => SessionPlanTaintEntry | null
}

/**
 * Assembles the read-only session plan and governance snapshot from existing
 * durable session stores (`working_task_nodes`/`working_task_edges`, latest
 * `RecordTaskProgress`, active `session_constraints`, active `context_folds`,
 * and monotonic `session_taint`).
 */
function getSessionPlanState(
  sources: SessionPlanStateSources,
  sessionId: string,
  branchId = DEFAULT_BRANCH_ID
): SessionPlanState {
  const taskGraph = sources.taskGraph.read(sessionId, branchId)
  const taskProgress = sources.readTaskProgress(sessionId)

  const constraints = sources
    .listConstraints(sessionId, { branchId })
    .slice(0, MAX_PLAN_CONSTRAINTS)
    .map((item) => ({
      id: item.id,
      kind: item.kind,
      content: item.content,
      createdAt: item.createdAt
    }))

  const folds = sources
    .listContextFolds(sessionId, { branchId })
    .slice(0, MAX_PLAN_FOLDS)
    .map((fold) => ({
      id: fold.id,
      summary: fold.summary,
      startSequence: fold.startSequence,
      endSequence: fold.endSequence,
      estimatedSavedTokens: fold.estimatedSavedTokens,
      retainedHandlesCount: fold.retainedHandles.length,
      createdAt: fold.createdAt
    }))

  const rawTaint = sources.readSessionTaint(sessionId)
  const taint = {
    privateDataRead: rawTaint?.privateDataRead ?? false,
    untrustedExternalIngested: rawTaint?.untrustedExternalIngested ?? false
  }

  return SessionPlanStateSchema.parse({
    sessionId,
    taskGraph,
    taskProgress,
    constraints,
    folds,
    taint
  })
}

export type {
  SessionPlanConstraintEntry,
  SessionPlanFoldEntry,
  SessionPlanStateSources,
  SessionPlanTaintEntry
}
export { getSessionPlanState }
