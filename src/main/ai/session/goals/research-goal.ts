import type { CodingAgent } from '@mico/coding-agent'
import type { TurnStreamEvent } from '@mico/protocol'
import { digest } from '../persistence/integrity'
import type { GoalRunner } from './runner'
import type { GoalExecutionDriver, GoalTurnRequest } from './types'

type Terminal = Extract<TurnStreamEvent, { type: 'finish' | 'error' | 'cancelled' }>

interface ResearchGoalRuntime {
  readonly goalRunner: GoalRunner
  activeBranchId(sessionId: string): string
  hasUnsettledToolOutcomes(sessionId: string): boolean
}

async function runTurn(agent: CodingAgent, request: GoalTurnRequest): Promise<Terminal> {
  const { goal, signal, prompt, requestId } = request
  const ownerId = 'scheduler'
  const text = [
    'Research this request using read-only tools and return a report.',
    prompt,
    ...(request.feedback
      ? [
          'Previous check or attempt did not pass. Reuse verified findings and revise the report to include the required text below.'
        ]
      : []),
    'Include each of these exact strings in your final report:',
    ...goal.requiredChecks
  ].join('\n\n')
  signal.throwIfAborted()
  const terminal = Promise.withResolvers<Terminal>()
  agent.startTurn(
    {
      ownerId,
      request: {
        sessionId: goal.sessionId,
        requestId,
        approvalMode: 'ask',
        userMessage: { role: 'user', parts: [{ type: 'text', text }] }
      }
    },
    (event) => {
      if (event.type === 'finish' || event.type === 'error' || event.type === 'cancelled') {
        terminal.resolve(event)
      }
    }
  )
  let settlement: Promise<void> | undefined
  const abort = (): void => {
    settlement ??= agent.abortTurn({ ownerId, requestId })
  }
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    const event = await terminal.promise
    // Cancellation is signalled before durable settlement, including on shutdown.
    if (event.type === 'cancelled') abort()
    await settlement
    return event
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** The receipt covers literal text in the final report only. */
async function runResearchGoal(
  runtime: ResearchGoalRuntime,
  agent: CodingAgent,
  goalId: string,
  signal: AbortSignal,
  continuous = false
): Promise<void> {
  const runner = runtime.goalRunner
  let reportRunId: string | undefined
  const driver: GoalExecutionDriver = {
    hasUnknownToolOutcomes: (sessionId) => runtime.hasUnsettledToolOutcomes(sessionId),
    async executeTurn(request) {
      const { goal, requestId } = request
      if (goal.branchId !== runtime.activeBranchId(goal.sessionId)) {
        throw new Error(
          'The conversation branch changed. Reopen the original branch to run this goal.'
        )
      }
      if (goal.requiredChecks.length === 0 || goal.lockedTestGlobs.length || goal.worktreePath) {
        throw new Error('Research goals require literal report checks only.')
      }
      const event = await runTurn(agent, request)
      const run = runner.getChildRun(goal, requestId)
      const usage = run
        ? { runId: run.runId, stepsUsed: run.stepsUsed, durationMs: run.durationMs }
        : { stepsUsed: 0, durationMs: 0 }
      if (event.type === 'cancelled' || signal.aborted) return { ...usage, outcome: 'cancelled' }
      if (event.type === 'error') return { ...usage, outcome: 'failed', error: event.message }
      if (run?.status !== 'completed') {
        return {
          ...usage,
          outcome: 'failed',
          error: 'Could not find the completed research run. Check the conversation and retry.'
        }
      }
      reportRunId = run.runId
      try {
        return {
          ...usage,
          outcome: 'completed',
          claimedTreeSha: digest(runner.readFinalReport(run.runId))
        }
      } catch {
        return {
          ...usage,
          outcome: 'failed',
          error: 'Could not verify the recorded report. Review the conversation and retry.'
        }
      }
    },
    async verifyChecks({ requiredChecks, claimedTreeSha }) {
      signal.throwIfAborted()
      if (!reportRunId || !claimedTreeSha) throw new Error('No research report was recorded.')
      const report = runner.readFinalReport(reportRunId)
      const observedChecks = requiredChecks.map((name) => ({
        name,
        status: report.includes(name) ? ('pass' as const) : ('missing' as const)
      }))
      const passed = observedChecks.every((check) => check.status === 'pass')
      return {
        claimedTreeSha,
        testedTreeSha: digest(report),
        observedChecks,
        tamperedFiles: [],
        verdict: passed ? 'PASS' : 'FAIL',
        summary: passed
          ? 'Verified only the required text in the final research report.'
          : 'The final research report did not include all required text.'
      }
    }
  }
  // Auto run retries only an unmet check. Provider failures already went through turn retries.
  for (;;) {
    const result = await runner.runGoalStep(goalId, driver, signal)
    if (!continuous || result.stopped || result.attempt?.status !== 'verification_failed') return
    if (agent.isSessionActive(result.goal.sessionId)) return
  }
}

export type { ResearchGoalRuntime }
export { runResearchGoal }
