import type { SubagentStreamEvent } from '@mico/protocol'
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

/** Retain worker IDs and execution boundaries only. A queued worker can inflate peakActive. */
export function createCollaborationTracker() {
  const completed = new Set<string>()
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
      const { runId, state, summary } = event.run
      if (state === 'completed' && summary?.trim()) completed.add(runId)
      else completed.delete(runId)
      if (state !== 'running' && state !== 'wrapping_up') {
        executing.delete(runId)
      } else if (!executing.has(runId)) {
        executing.add(runId)
        starts.push([...executing])
      }
    },
    snapshot() {
      // Only workers that eventually delivered a report contribute to effective overlap.
      const grounded = new Set([...completed].filter((id) => usedWorkspace.has(id)))
      let peakGrounded = 0
      for (const group of starts) {
        peakGrounded = Math.max(peakGrounded, group.filter((id) => grounded.has(id)).length)
      }
      return { completed: completed.size, grounded: grounded.size, peakGrounded }
    }
  }
}

/** This diagnostic leaves the task grader independent of optional delegation choices. */
export function scoreCollaboration(
  criteria: NonNullable<EvalScenario['collaboration']>,
  evidence: Pick<EvalCollaboration, 'completed' | 'grounded' | 'peakGrounded'>,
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
  if (trial.failureCategory === 'provider_error' || trial.failureCategory === 'unmeasurable') {
    outcome = 'blocked'
  } else if (trial.passed) {
    outcome = trial.metrics.verifiedAfterLastEdit ? 'verified' : 'unverified'
  }
  const routeSupported =
    criteria.requiredParallelWorkers === undefined
      ? !attempted || evidence.grounded > 0
      : evidence.peakGrounded >= criteria.requiredParallelWorkers
  return {
    taskKind: criteria.taskKind,
    route,
    ...evidence,
    outcome,
    verifiedSuccess: outcome === 'blocked' ? null : outcome === 'verified' && routeSupported
  }
}
