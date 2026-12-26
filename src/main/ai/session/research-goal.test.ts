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
import { verifyVerdictReceipt } from '@mico/coding-agent'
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
        signal.addEventListener('abort', () => resolve(), { once: true })
      )
      throw signal.reason
    }
  })
  const pending = fixture.act('run')
  await started.promise
  return { ...fixture, pending }
}

describe('Research goal', () => {
  afterEach(removeTemporaryPaths)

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
    await act('run')
    const completed = host.goalRunner.getGoal(id)
    expect(completed).toMatchObject({ status: 'completed', spentSteps: 3, spentTurns: 2 })
    const receipt = completed?.receipt
    if (!receipt) throw new Error('Missing report receipt.')
    expect(verifyVerdictReceipt(receipt, [check]).valid).toBe(true)
    expect(receipt.testedTreeSha).toBe(digest(report))
    expect(host.sessions.getSessionDiagnostics(scope.sessionId).runs).toBe(2)
  })

  it('user loses connection when researching, then the failed attempt links to the failed chat run', async () => {
    const provider = createFauxChatProvider({ responses: [fauxError(new Error('Offline'))] })
    const { host, scope, id, act } = await setup(provider)
    await act('run')
    const recovery = host.sessions.loadSession(scope.sessionId).recovery
    expect(recovery?.runId).toBeTruthy()
    expect(host.goalRunner.listAttempts(id)[0]).toMatchObject({
      status: 'failed',
      runId: recovery?.runId
    })
    expect(host.goalRunner.getGoal(id)?.receipt).toBeNull()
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
    const recovered = runtime.goalRunner.recoverActiveGoals()
    expect(recovered.interruptedAttempts).toBe(1)
    const interrupted = runtime.loadSession(scope.sessionId).recovery
    expect(interrupted?.status).toBe('interrupted')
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

  it('user runs when a tool outcome is unknown, then reconciliation is required before any research', async () => {
    const provider = createFauxChatProvider({ responses: [fauxResponse(check)] })
    const { host, runtime, scope, id, act } = await setup(provider)
    const run = runtime.beginTurn({
      sessionId: scope.sessionId,
      requestId: 'previous',
      profile: TEST_PROFILE,
      retry: false,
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
    await act('resume')
    await act('run')
    expect(host.goalRunner.getGoal(id)).toMatchObject({ status: 'completed', spentTurns: 1 })
  })
})
