import type { SubagentRunRecord, SubagentStreamEvent } from '@mico/protocol'
import { classifyFailureAttribution } from './attribution'
import type { EvalCollaboration, EvalScenario, EvalTrialResult } from './types'

const workspaceTools = new Set([
  'Read',
  'Glob',
  'Grep',
  'ReadToolResult',
  'RunCode',
  'Edit',
  'Write',
  'Bash'
])

type Criteria = NonNullable<EvalScenario['collaboration']>
type Batch = NonNullable<EvalCollaboration['batch']>
type Worker = Pick<SubagentRunRecord, 'role' | 'contextMode' | 'effectiveContextMode'> & {
  batchId?: string
  reportCode?: string
}

function checkBatch(criteria: Criteria, workers: Worker[]): Batch {
  const missingRoles = (criteria.requiredRoles ?? []).filter(
    (role) => !workers.some((worker) => worker.role === role)
  )
  const missingReportCodes = (criteria.requiredReportCodes ?? []).filter(
    (code) => !workers.some((worker) => worker.reportCode === code)
  )
  const hasFork = workers.some((worker) => worker.effectiveContextMode === 'fork')
  // Fresh requests and failed forks both run isolated. Only the former meet the fresh requirement.
  const hasFresh = workers.some(
    (worker) => worker.contextMode === 'fresh' && worker.effectiveContextMode === 'isolated'
  )
  return {
    workers: workers.length,
    missingRoles,
    missingReportCodes,
    hasFork,
    hasFresh,
    passed:
      workers.length >= (criteria.requiredParallelWorkers ?? 0) &&
      !missingRoles.length &&
      !missingReportCodes.length &&
      (!criteria.requireMixedContext || (hasFork && hasFresh))
  }
}

/** Keep bounded facts from summaries. Tool events expose success but omit file paths. */
export function createCollaborationTracker(criteria: Criteria) {
  const completed = new Map<string, Worker>()
  const usedWorkspace = new Set<string>()
  const executing = new Set<string>()
  const starts: string[][] = []
  return {
    observe(event: SubagentStreamEvent) {
      if (event.type === 'event') {
        const { runId, kind, toolName, payload } = event.event
        if (
          kind === 'tool_call' &&
          toolName &&
          workspaceTools.has(toolName) &&
          payload?.phase === 'end' &&
          payload.isError === false
        ) {
          usedWorkspace.add(runId)
        }
        return
      }
      if (event.type !== 'run_snapshot') return
      const { runId, state, summary, role, contextMode, effectiveContextMode } = event.run
      if (state === 'completed' && summary?.trim()) {
        const words = criteria.requiredReportCodes && new Set(summary.match(/[\w-]+/g))
        const codes = criteria.requiredReportCodes?.filter((code) => words?.has(code))
        completed.set(runId, {
          role,
          contextMode,
          effectiveContextMode,
          batchId: event.run.delegationDepth === 1 ? event.run.parentToolCallId : undefined,
          reportCode: codes?.length === 1 ? codes[0] : undefined
        })
      } else completed.delete(runId)
      if (state !== 'running' && state !== 'wrapping_up') {
        executing.delete(runId)
      } else if (!executing.has(runId)) {
        executing.add(runId)
        starts.push([...executing])
      }
    },
    snapshot() {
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

/** This diagnostic leaves the task grader independent of optional delegation choices. */
export function scoreCollaboration(
  criteria: Criteria,
  evidence: Pick<EvalCollaboration, 'completed' | 'grounded' | 'peakGrounded' | 'batch'>,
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
