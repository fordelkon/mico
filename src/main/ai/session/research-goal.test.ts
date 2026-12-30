import { join } from 'node:path'
import type { ChatProvider } from '@mico/ai-providers'
import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxText,
  fauxThinking,
  fauxToolCall
} from '@mico/ai-providers/testing'
import { verifyVerdictReceipt } from '@mico/agent-runtime'
import { AgentSettingsSchema } from '@shared/ipc/schemas/agent-settings'
import { afterEach, describe, expect, it } from 'vitest'
import { digest } from './journal/event-integrity'
import { SessionHost } from './session-host'
import {
  createModels,
  createSessionStore,
  createTemporaryWorkspace,
  disableTitles,
  isolatedSkillPreferences,
  removeTemporaryPaths,
  TEST_PROFILE,
  TOOL_CALL_FIXTURE
} from './__tests__/test-helpers'

const check = 'Result [1].'

async function setup(provider: ChatProvider) {
  const { database, runtime } = await createSessionStore()
  const host = new SessionHost({
    database,
    models: await createModels(() => provider),
    maxAttempts: 1,
    getTitleOptions: disableTitles,
    skillPreferences: isolatedSkillPreferences,
    agentSettings: () => AgentSettingsSchema.parse({})
  })
  const session = host.sessions.createSession({
    title: 'Research',
    defaultProfile: null,
    projectId: 'repo',
    cwd: await createTemporaryWorkspace('mico-research-goal-')
  })
  const scope = { sessionId: session.id, branchId: runtime.activeBranchId(session.id) }
  const view = await host.manageSession({
    ...scope,
    action: 'goal',
    prompt: 'Inspect the project.',
    check
  })
  const id = view.goals[0].id
  return {
    database,
    host,
    runtime,
    scope,
    id,
    act: (action: 'run' | 'stop' | 'resume') => host.manageSession({ ...scope, id, action })
  }
}

async function startPendingResearch() {
  const started = Promise.withResolvers<void>()
  const fixture = await setup({
    getModelCapabilities: async () => null,
    stream: async ({ signal }) => {
      started.resolve()
      await new Promise<void>((resolve) =>
        signal?.addEventListener('abort', () => resolve(), { once: true })
      )
      throw signal?.reason
    }
  })
  const pending = fixture.act('run')
  await started.promise
  return { ...fixture, pending }
}

describe('Research goal', () => {
  afterEach(removeTemporaryPaths)

  it('user runs automatic research when questions are independent, then foreground read-only helpers count toward the goal steps', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            {
              background: true,
              agents: [
                { role: 'explorer', task: 'Check docs' },
                { role: 'verifier', task: 'Check tests' }
              ]
            },
            'research-helpers'
          )
        ]),
        fauxResponse('Docs reviewed.'),
        fauxResponse('Tests reviewed.'),
        fauxResponse(check)
      ]
    })
    const { host, runtime, scope, id } = await setup(provider)
    const result = await host.manageSession({ ...scope, id, action: 'run', continuous: true })
    const requests = provider.getState().requests
    expect(requests).toHaveLength(4)
    for (const request of requests.slice(1, 3)) {
      expect(request.tools?.map((t) => t.name).sort()).toEqual([
        'Glob',
        'Grep',
        'Read',
        'ReadToolResult'
      ])
    }
    expect(JSON.stringify(requests[3].messages)).toContain('Docs reviewed.')
    expect(JSON.stringify(requests[3].messages)).toContain('Tests reviewed.')
    expect(result.goals[0]).toMatchObject({ status: 'completed', turns: 1 })
    const [attempt] = host.goalRunner.listAttempts(id)
    expect(attempt.stepsUsed).toBe(4)
    const workers = await runtime.subagentRuns.listRuns({ sessionId: scope.sessionId })
    expect(workers).toHaveLength(2)
    for (const worker of workers) {
      expect(worker).toMatchObject({
        parentRunId: attempt.runId,
        state: 'completed',
        sandboxMode: 'read-only',
        approvalMode: 'dont-ask'
      })
    }
  })

  it('user runs automatic research when the check keeps failing, then the stagnation limit pauses the goal', async () => {
    const provider = createFauxChatProvider({
      responses: Array.from({ length: 3 }, () => fauxResponse('Missing.'))
    })
    const { host, scope, id } = await setup(provider)
    const view = await host.manageSession({ ...scope, id, action: 'run', continuous: true })
    expect(view.goals[0]).toMatchObject({ status: 'paused', turns: 3 })
    expect(view.runningGoal).toBeNull()
    expect(provider.getState().requests).toHaveLength(3)
  })

  it('user starts automatic research when a report misses the required text, then a bounded follow-up sees the missing check', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxResponse('Initial report'), fauxResponse('Updated report. ' + check)]
    })
    const { host, scope, id } = await setup(provider)
    const result = await host.manageSession({ ...scope, id, action: 'run', continuous: true })
    expect(result.goals[0]).toMatchObject({ status: 'completed', turns: 2 })
    const requests = provider.getState().requests
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1].messages.at(-1))).toContain('Previous check')
    for (const request of requests) {
      const names = request.tools?.map((tool) => tool.name)
      expect(names).toContain('SpawnAgent')
      for (const tool of ['Write', 'Bash', 'RunCode', 'SendAgent'])
        expect(names).not.toContain(tool)
    }
  })

  it('user requests a literal when only earlier text contains it, then a matching final report is still required', async () => {
    const report = 'No source files. Result [1].'
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxText(check), fauxToolCall('Glob', { pattern: '*' })]),
        fauxResponse([fauxThinking(check), fauxText('Result 1.')]),
        fauxResponse(report, { chunkSize: 2 })
      ]
    })
    const { host, scope, id, act } = await setup(provider)
    const first = await act('run')
    expect(first.goals[0]).toMatchObject({ status: 'active', turns: 1 })
    expect(host.goalRunner.listAttempts(id)[0]).toMatchObject({
      status: 'verification_failed',
      stepsUsed: 2
    })
    const toolNames = provider.getState().requests[0].tools?.map((tool) => tool.name)
    expect(toolNames).toContain('Glob')
    expect(toolNames).not.toContain('Write')
    expect(toolNames).not.toContain('SpawnAgent')
    await act('run')
    const completed = host.goalRunner.getGoal(id)
    expect(completed).toMatchObject({ status: 'completed', spentSteps: 3, spentTurns: 2 })
    const receipt = completed?.receipt
    if (!receipt) throw new Error('Missing report receipt.')
    expect(verifyVerdictReceipt(receipt, [check]).valid).toBe(true)
    expect(receipt.testedTreeSha).toBe(digest(report))
    expect(host.sessions.getSessionDiagnostics(scope.sessionId).runs).toBe(2)
  })

  it('user loses connection when researching, then only Goals can restart the failed attempt', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxError(new Error('Offline')), fauxResponse(check)]
    })
    const { host, runtime, scope, id, act } = await setup(provider)
    await host.manageSession({ ...scope, id, action: 'run', continuous: true })
    const { recovery, messages } = host.sessions.loadSession(scope.sessionId)
    expect(recovery).toMatchObject({ canRetry: false, retryVia: 'goals' })
    expect(host.goalRunner.listAttempts(id)[0]).toMatchObject({
      status: 'failed',
      runId: recovery?.runId
    })
    expect(host.goalRunner.getGoal(id)?.receipt).toBeNull()
    expect(() => runtime.getRetryProfile(scope.sessionId, recovery!.runId)).toThrow(/Goals/)
    expect(() =>
      runtime.startTurn({
        sessionId: scope.sessionId,
        requestId: 'retry',
        userMessage: messages[0],
        profile: TEST_PROFILE,
        source: { kind: 'retry', runId: recovery!.runId }
      })
    ).toThrow(/Goals/)
    const retried = await act('run')
    expect(retried.goals[0]).toMatchObject({ status: 'completed', turns: 2 })
    expect(provider.getState().requests[1].tools?.map((tool) => tool.name)).not.toContain('Write')
  })

  it('user stops when research is running, then cancellation settles before the goal returns', async () => {
    const { host, scope, id, act, pending } = await startPendingResearch()
    await act('stop')
    await pending
    expect(host.sessions.getSessionDiagnostics(scope.sessionId).cancelledRuns).toBe(1)
    expect(host.goalRunner.listAttempts(id)[0]).toMatchObject({
      status: 'cancelled',
      runId: expect.any(String)
    })
    expect(host.agent.isSessionActive(scope.sessionId)).toBe(false)
  })

  it('user restarts when a research request was in flight, then recovery counts the run once', async () => {
    const directory = await createTemporaryWorkspace('mico-interrupted-goal-')
    const { database, scope, id, act, pending } = await startPendingResearch()
    try {
      await database.connection.backup(join(directory, 'sessions.db'))
    } finally {
      await act('stop')
      await pending
    }
    const { runtime } = await createSessionStore({ directory })
    runtime.recoverInterruptedRuns()
    // Before goal recovery the interrupted run has only its deterministic request ID.
    const runId = runtime.loadSession(scope.sessionId).recovery!.runId
    expect(() => runtime.getRetryProfile(scope.sessionId, runId)).toThrow(/Goals/)
    const recovered = runtime.goalRunner.recoverActiveGoals()
    expect(recovered.interruptedAttempts).toBe(1)
    const interrupted = runtime.loadSession(scope.sessionId).recovery
    expect(interrupted).toMatchObject({ status: 'interrupted', canRetry: false, retryVia: 'goals' })
    expect(runtime.goalRunner.listAttempts(id)[0]).toMatchObject({
      status: 'failed',
      runId: interrupted?.runId
    })
    runtime.goalRunner.recoverActiveGoals()
    expect(runtime.goalRunner.getGoal(id)).toMatchObject({
      receipt: null,
      spentTurns: 1,
      spentSteps: 0
    })
  })

  it('user recovers a research run when a tool is unresolved, then review takes priority over Goals', async () => {
    const { runtime, scope, id } = await setup(createFauxChatProvider({ responses: [] }))
    const { sessionId } = scope
    await runtime.goalRunner.runGoalStep(
      id,
      {
        hasUnknownToolOutcomes: () => runtime.hasUnsettledToolOutcomes(sessionId),
        async executeTurn({ requestId }) {
          const run = runtime.beginTurn({
            sessionId,
            requestId,
            profile: TEST_PROFILE,
            userMessage: { role: 'user', parts: [{ type: 'text', text: 'Inspect the project.' }] }
          })
          run.recordModelStep({ index: 1, assistant: TOOL_CALL_FIXTURE.assistant })
          run.recordToolExecutionStarted({ index: 1, toolCallId: 'read', startedAt: 1 })
          run.fail({ code: 'provider_error', message: 'Interrupted' })
          return {
            runId: run.runId,
            outcome: 'failed',
            error: 'Interrupted',
            stepsUsed: 1,
            durationMs: 1
          }
        },
        async verifyChecks() {
          throw new Error('The tool outcome must be reconciled first.')
        }
      },
      new AbortController().signal
    )
    expect(runtime.goalRunner.getGoal(id)).toMatchObject({
      status: 'waiting_reconciliation',
      spentTurns: 1,
      spentSteps: 1
    })
    const recovery = runtime.loadSession(sessionId).recovery
    if (!recovery) throw new Error('Missing recovery record.')
    expect(recovery.retryVia).toBeUndefined()
    expect(() => runtime.getRetryProfile(sessionId, recovery.runId)).toThrow(/outcome is unknown/)
    runtime.reconcileToolExecution({
      sessionId,
      runId: recovery.runId,
      stepIndex: 1,
      toolCallId: 'read',
      outcome: 'not_executed',
      note: 'Confirmed no read.'
    })
    expect(() => runtime.getRetryProfile(sessionId, recovery.runId)).toThrow(/Goals/)
  })

  it('user runs when a tool outcome is unknown, then reconciliation is required before any research', async () => {
    const provider = createFauxChatProvider({ responses: [fauxResponse(check)] })
    const { host, runtime, scope, id, act } = await setup(provider)
    const run = runtime.beginTurn({
      sessionId: scope.sessionId,
      requestId: 'research-goal:unassociated',
      profile: TEST_PROFILE,
      userMessage: { role: 'user', parts: [{ type: 'text', text: 'Read a file.' }] }
    })
    run.recordModelStep({ index: 1, assistant: TOOL_CALL_FIXTURE.assistant })
    run.recordToolExecutionStarted({ index: 1, toolCallId: 'read', startedAt: 1 })
    run.fail({ code: 'provider_error', message: 'Offline' })
    await act('run')
    expect(host.goalRunner.getGoal(id)).toMatchObject({
      status: 'waiting_reconciliation',
      spentTurns: 0
    })
    expect(provider.getState().requests).toHaveLength(0)
    runtime.reconcileToolExecution({
      sessionId: scope.sessionId,
      runId: run.runId,
      stepIndex: 1,
      toolCallId: 'read',
      outcome: 'not_executed',
      note: 'Confirmed no read.'
    })
    // A chat request with the same prefix has no associated goal attempt.
    expect(runtime.getRetryProfile(scope.sessionId, run.runId)).toEqual(TEST_PROFILE)
    await act('resume')
    await act('run')
    expect(host.goalRunner.getGoal(id)).toMatchObject({ status: 'completed', spentTurns: 1 })
  })
})
