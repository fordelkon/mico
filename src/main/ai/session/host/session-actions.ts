import { type CodingAgent, redactSecrets } from '@mico/coding-agent'
import { sliceUtf16Safe } from '@mico/protocol'
import type { SessionAction, SessionOverview } from '@shared/ipc/schemas/session-actions'
import { runResearchGoal } from '../goals'
import type { SqliteSessionStore } from '../store/sqlite-session-store'

const REPORT_GOAL = 'Report contains: '

type ReadonlySessionRunner = <T>(sessionId: string, fn: () => Promise<T>) => Promise<T>

class SessionActions {
  private readonly running = new Map<
    string,
    { id: string; controller: AbortController; continuous: boolean }
  >()

  constructor(
    private readonly runtime: SqliteSessionStore,
    private readonly agent: CodingAgent,
    private readonly runReadonlySession: ReadonlySessionRunner
  ) {}

  remaining(sessionId: string) {
    const running = this.running.get(sessionId)
    const goal = running && this.runtime.goalRunner.getGoal(running.id)
    return {
      continuous: running?.continuous === true,
      steps: goal ? Math.max(1, goal.budget.maxTotalSteps - goal.spentSteps) : 12,
      duration: goal ? Math.max(1, goal.budget.maxWallClockMs - goal.spentDurationMs) : 180000
    }
  }

  private overview(sessionId: string): SessionOverview {
    const runtime = this.runtime
    const branchId = runtime.activeBranchId(sessionId)
    return {
      branchId,
      branches: runtime
        .listBranches(sessionId)
        .map(({ id, name, headNodeId }) => ({ id, name, head: headNodeId })),
      plan: runtime.getSessionPlanState(sessionId),
      decisions: runtime.authorizationLedger
        .recentDecisions(sessionId)
        .map(({ id, toolName, decision, reason, createdAt, decisionSource, rationale }) => ({
          id,
          toolName,
          decision,
          createdAt,
          decisionSource,
          reason: sliceUtf16Safe(redactSecrets(rationale ?? reason).text, 512)
        })),
      interrupted: runtime.durableApprovals
        .listInterruptedReminders(sessionId)
        .filter(() => !this.agent.isSessionActive(sessionId))
        .map(({ approvalId, toolName, requestedAt }) => ({
          id: approvalId,
          toolName,
          requestedAt
        })),
      runningGoal: this.running.get(sessionId)?.id ?? null,
      goals: runtime.goalRunner
        .listGoals({ sessionId, branchId })
        .filter((goal) => goal.title.startsWith(REPORT_GOAL))
        .map(({ id, prompt, status, lastError, spentTurns, budget, requiredChecks }) => ({
          id,
          prompt,
          status,
          error: lastError ? sliceUtf16Safe(redactSecrets(lastError).text, 512) : null,
          turns: spentTurns,
          maxTurns: budget.maxTotalTurns,
          check: requiredChecks[0] ?? ''
        }))
    }
  }

  async manage(request: SessionAction): Promise<SessionOverview> {
    const { sessionId } = request
    const runtime = this.runtime
    if (request.action === 'read') return this.overview(sessionId)
    const { branchId } = request
    if (runtime.activeBranchId(sessionId) !== branchId)
      throw new Error('The active branch changed. Refresh the conversation.')
    const running = this.running.get(sessionId)
    if (request.action === 'stop') {
      if (running?.id === request.id) running.controller.abort()
      return this.overview(sessionId)
    }
    if (
      running ||
      this.agent.isSessionActive(sessionId) ||
      runtime.getActiveLease(sessionId, 'compaction')
    ) {
      throw new Error('Wait for this conversation to finish before making changes.')
    }
    switch (request.action) {
      case 'fork':
      case 'switch': {
        if (runtime.updateFollowUps({ action: 'list', sessionId }).length)
          throw new Error('Clear pending follow-ups before changing branches.')
        if (runtime.hasUnsettledToolOutcomes(sessionId))
          throw new Error('Resolve pending tool outcomes before changing branches.')
        const branches = runtime.listBranches(sessionId)
        if (request.action === 'fork') {
          if (branches.some((item) => item.name === request.name))
            throw new Error('Choose a different branch name.')
          if (branches.find((item) => item.id === branchId)?.headNodeId !== request.head)
            throw new Error('The conversation changed. Refresh before branching.')
          if (runtime.loadSession(sessionId).recovery)
            throw new Error('Finish a new turn or retry the interrupted turn before branching.')
          runtime.branchSession(sessionId, request.head, {
            parentBranchId: branchId,
            name: request.name,
            actor: 'user'
          })
        } else runtime.switchBranch(sessionId, request.target)
        this.agent.clearSessionState(sessionId)
        break
      }
      case 'add': {
        const constraint = runtime.recordConstraint({
          sessionId,
          content: request.content,
          actor: 'user'
        })
        runtime.retainedIntents.record({
          id: `constraint-${constraint.id}`,
          sessionId,
          kind: 'explicit_restriction',
          content: request.content
        })
        break
      }
      case 'replace':
      case 'revoke':
        if (!runtime.listConstraints(sessionId).some((item) => item.id === request.id))
          throw new Error('This constraint changed. Refresh the plan.')
        if (request.action === 'replace') {
          const replaced = runtime.supersedeConstraint(sessionId, request.id, {
            content: request.content
          })
          runtime.retainedIntents.record({
            id: `constraint-${replaced.id}`,
            sessionId,
            kind: 'explicit_restriction',
            content: request.content
          })
        } else runtime.revokeConstraint(sessionId, request.id)
        break
      case 'unfold':
        if (
          !runtime.listContextFolds(sessionId).some((item) => item.id === request.id) ||
          !runtime.revertContextFold(sessionId, request.id)
        )
          throw new Error('This fold changed. Refresh the plan.')
        this.agent.clearSessionState(sessionId)
        break
      case 'dismiss': {
        runtime.durableApprovals.dismissReminder(sessionId, request.id)
        break
      }
      case 'goal':
        runtime.goalRunner.createGoal({
          sessionId,
          branchId,
          title: REPORT_GOAL + request.check,
          prompt: request.prompt,
          requiredChecks: [request.check]
        })
        break
      default: {
        const goal = runtime.goalRunner.getGoal(request.id)
        if (
          !goal ||
          goal.sessionId !== sessionId ||
          goal.branchId !== branchId ||
          !goal.title.startsWith(REPORT_GOAL)
        )
          throw new Error('This goal is unavailable on the current branch.')
        if (request.action === 'pause') runtime.goalRunner.pauseGoal(goal.id)
        if (request.action === 'resume') runtime.goalRunner.resumeGoal(goal.id)
        if (request.action === 'cancel') runtime.goalRunner.cancelGoal(goal.id)
        if (request.action === 'run') {
          if (goal.status !== 'active')
            throw new Error('Resume this goal before running another attempt.')
          const controller = new AbortController()
          const continuous = request.continuous === true
          this.running.set(sessionId, { id: goal.id, controller, continuous })
          try {
            await this.runReadonlySession(sessionId, () =>
              runResearchGoal(runtime, this.agent, goal.id, controller.signal, continuous)
            )
          } finally {
            this.running.delete(sessionId)
          }
        }
      }
    }
    return this.overview(sessionId)
  }
}

export type { ReadonlySessionRunner }
export { SessionActions }
