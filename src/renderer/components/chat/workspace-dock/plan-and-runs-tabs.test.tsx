import type {
  ContextProjectionStepSummary,
  SubagentRunRecord,
  TaskGraphNode,
  TaskProgress
} from '@mico/protocol'
import { applySubagentEvent, resetSubagentStoreForTests } from '@renderer/stores'
import type { MicoUIMessage } from '@renderer/types/chat'
import type {
  RunDiagnostics,
  SessionCacheDiagnostics,
  SessionDiagnostics
} from '@shared/ipc/schemas/diagnostics'
import type { SessionPlanState } from '@shared/ipc/schemas/plan-state'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { extractLatestTaskProgress, PlanTab } from './plan-tab'
import { RunsTab } from './runs-tab'

const originalApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api')
const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason?: Error) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createProgressMessage(id: string, progress: TaskProgress): MicoUIMessage {
  return {
    id,
    role: 'assistant',
    parts: [
      {
        type: 'dynamic-tool',
        toolName: 'RecordTaskProgress',
        toolCallId: `call-${id}`,
        state: 'output-available',
        input: progress,
        output: JSON.stringify(progress)
      }
    ]
  }
}

function createTextMessage(id: string, text: string): MicoUIMessage {
  return {
    id,
    role: 'user',
    parts: [{ type: 'text', text }]
  }
}

function createPlanState(overrides: Partial<SessionPlanState> = {}): SessionPlanState {
  return {
    sessionId: '00000000-0000-4000-8000-000000000001',
    taskGraph: { graphRevision: 0, nodes: [] },
    taskProgress: null,
    constraints: [],
    folds: [],
    taint: {
      privateDataRead: false,
      untrustedExternalIngested: false
    },
    ...overrides
  }
}

function createRun(overrides: Partial<RunDiagnostics> = {}): RunDiagnostics {
  return {
    attempt: 1,
    elapsedMs: 420,
    modelSteps: 2,
    permissionDenials: 0,
    repeatedFailures: 0,
    reportedTokens: 1_250,
    sampled: false,
    status: 'completed',
    tokenSteps: 2,
    toolCalls: 1,
    toolFailures: 0,
    toolSuccesses: 1,
    turnOrdinal: 1,
    updatesApplied: 0,
    updatesReceived: 0,
    ...overrides
  }
}

function createDiagnostics(overrides: Partial<SessionDiagnostics> = {}): SessionDiagnostics {
  return {
    cancelledRuns: 0,
    checkpoints: 0,
    compactionNotices: 0,
    failedRuns: 0,
    interruptedRuns: 0,
    modelSteps: 2,
    recent: [createRun()],
    runs: 1,
    sessionId: '00000000-0000-4000-8000-000000000001',
    toolCalls: 1,
    toolFailures: 0,
    toolSuccesses: 1,
    turns: 1,
    updatesApplied: 0,
    updatesReceived: 0,
    ...overrides
  }
}

function createStepSummary(
  overrides: Partial<ContextProjectionStepSummary> = {}
): ContextProjectionStepSummary {
  return {
    runId: 'run-1',
    turnOrdinal: 1,
    attempt: 1,
    stepIndex: 1,
    createdAt: 1_700_000_000_000,
    runStatus: 'completed',
    userPromptPreview: 'Audit context pipeline metrics',
    modelId: 'claude-sonnet-4-5',
    providerId: 'anthropic',
    estimatedInputTokens: 1_480,
    applicationInputBudgetTokens: 48_000,
    contextWindow: 200_000,
    maxTokens: 8_192,
    breakdown: {
      systemAndTools: 640,
      workspaceGuidance: 180,
      skillsAndMcpCatalog: 80,
      recalledMemory: 60,
      conversationText: 220,
      toolObservations: 300,
      reasoning: 0
    },
    blockCount: 4,
    toolCount: 2,
    shortenedToolResults: 1,
    archivedToolInputs: 0,
    snippedCount: 0,
    foldedCount: 0,
    reclaimedObservationTokens: 410,
    cacheStableBlocks: 2,
    firstDivergenceIndex: null,
    hasRuntimeMeter: false,
    reportedInputTokens: 1_100,
    reportedOutputTokens: 210,
    reportedCachedInputTokens: 350,
    reportedCacheWriteTokens: 0,
    reportedReasoningTokens: null,
    reportedTotalTokens: 1_660,
    toolCallCount: 1,
    hasDetail: true,
    ...overrides
  }
}

function createCacheDiagnostics(
  overrides: Partial<SessionCacheDiagnostics> = {}
): SessionCacheDiagnostics {
  return {
    sessionId: '00000000-0000-4000-8000-000000000001',
    reportedTokens: 12_500,
    inputTokens: 2_000,
    outputTokens: 1_500,
    cachedInputTokens: 6_000,
    cacheWriteTokens: 2_000,
    tokenSteps: 5,
    cachedSteps: 3,
    cacheWriteSteps: 2,
    auxiliaryTokens: {
      subagentTokens: 1_400,
      criticTokens: 620,
      compactionTokens: 0,
      classifierTokens: 180
    },
    recent: [],
    ...overrides
  }
}

afterEach(() => {
  resetSubagentStoreForTests()
  if (originalApiDescriptor) {
    Object.defineProperty(window, 'api', originalApiDescriptor)
  } else {
    Reflect.deleteProperty(window, 'api')
  }
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor)
  } else {
    Reflect.deleteProperty(navigator, 'clipboard')
  }
  vi.restoreAllMocks()
})

describe('extractLatestTaskProgress', () => {
  it('user extracts task progress when multiple progress outputs exist, then the newest handoff is returned', () => {
    const older: TaskProgress = {
      goal: 'Initial goal',
      completed: ['Step A'],
      next: ['Step B'],
      blockers: []
    }
    const newer: TaskProgress = {
      goal: 'Updated goal',
      completed: ['Step A', 'Step B'],
      next: ['Step C'],
      blockers: ['Waiting on review']
    }
    const messages: MicoUIMessage[] = [
      createProgressMessage('m1', older),
      createTextMessage('m2', 'Continue'),
      createProgressMessage('m3', newer)
    ]

    expect(extractLatestTaskProgress(messages)).toEqual(newer)
    expect(extractLatestTaskProgress([createTextMessage('m0', 'Hello')])).toBeUndefined()
  })
})

describe('PlanTab', () => {
  it('user opens PlanTab when graph, progress, governance, and checks exist, then all sections and actions work cleanly', async () => {
    const user = userEvent.setup()
    // Stub clipboard at the browser API seam so copy feedback is exercised deterministically.
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })

    const nodes: TaskGraphNode[] = [
      {
        nodeId: 'schema',
        title: 'Define plan state schema',
        status: 'verified',
        dependsOn: [],
        scopeFiles: ['src/shared/ipc/schemas/plan-state.ts'],
        acceptanceCheck: 'pnpm run typecheck:node',
        evidenceReceiptId: 'rcpt-42',
        attemptCount: 1
      },
      {
        nodeId: 'dock-ui',
        title: 'Build Plan and Runs tabs',
        status: 'in_progress',
        dependsOn: ['schema'],
        scopeFiles: ['src/renderer/components/chat/workspace-dock/plan-tab.tsx'],
        attemptCount: 2,
        notes: 'Keep Looseleaf single-boundary craft.'
      },
      {
        nodeId: 'e2e',
        title: 'Verify workspace dock e2e flow',
        status: 'blocked',
        dependsOn: ['dock-ui'],
        scopeFiles: [],
        attemptCount: 0
      }
    ]
    const planState = createPlanState({
      taskGraph: { graphRevision: 3, nodes },
      taskProgress: {
        goal: 'Ship unified workspace dock',
        completed: ['Defined IPC contracts'],
        next: ['Wire workspace dock shell', 'Run full verification'],
        blockers: ['Pending Wave 3 shell integration']
      },
      constraints: [
        {
          id: 'c-1',
          kind: 'safety_rule',
          content: 'Never edit vendored files under tools/',
          createdAt: 1_700_000_000_000
        }
      ],
      folds: [
        {
          id: 'f-1',
          summary: 'Folded initial repository exploration reads',
          startSequence: 4,
          endSequence: 12,
          estimatedSavedTokens: 2_400,
          retainedHandlesCount: 3,
          createdAt: 1_700_000_001_000
        }
      ],
      taint: {
        privateDataRead: true,
        untrustedExternalIngested: true
      }
    })
    const diagnostics = createDiagnostics({
      failedRuns: 1,
      cancelledRuns: 1,
      interruptedRuns: 1,
      toolFailures: 2,
      recent: [
        createRun({
          turnOrdinal: 2,
          status: 'failed',
          toolFailures: 2,
          permissionDenials: 1,
          repeatedFailures: 1
        })
      ]
    })

    const planStateMock = vi
      .fn<(sessionId: string) => Promise<SessionPlanState>>()
      .mockResolvedValue(planState)
    const onSelectFile = vi.fn<(relativePath: string) => void>()
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { planState: planStateMock } }
    })

    const { container } = render(
      <PlanTab
        diagnostics={diagnostics}
        messages={[]}
        sessionId="session-1"
        onSelectFile={onSelectFile}
      />
    )

    const region = screen.getByRole('region', { name: 'Session plan and governance' })
    expect(await screen.findByText('rev 3')).toBeVisible()
    expect(screen.queryByRole('heading', { name: 'Plan' })).not.toBeInTheDocument()
    expect(screen.queryByText('Revision 3')).not.toBeInTheDocument()
    expect(screen.getByText('1/3 verified')).toBeVisible()
    expect(
      within(region).getByRole('progressbar', { name: 'Task graph verification progress' })
    ).toHaveAttribute('aria-valuenow', '1')
    expect(within(region).getByText('Define plan state schema')).toBeVisible()
    expect(within(region).getByText('Verified')).toBeVisible()
    expect(within(region).getByText('In progress')).toBeVisible()
    expect(within(region).getByText('Blocked')).toBeVisible()
    expect(within(region).getByText('pnpm run typecheck:node')).toBeVisible()
    expect(within(region).getByText('rcpt-42')).toBeVisible()
    expect(within(region).getByText('2 attempts')).toBeVisible()
    expect(within(region).getByText('Keep Looseleaf single-boundary craft.')).toBeVisible()

    // Clicking a scope file chip jumps to the file via onSelectFile.
    await user.click(
      within(region).getByRole('button', { name: 'src/shared/ipc/schemas/plan-state.ts' })
    )
    expect(onSelectFile).toHaveBeenCalledWith('src/shared/ipc/schemas/plan-state.ts')

    // Active blockers stay prominent above the task graph while duplicate handoff lists collapse by default.
    expect(within(region).getByRole('list', { name: 'Blockers' })).toHaveTextContent(
      'Pending Wave 3 shell integration'
    )
    expect(within(region).queryByRole('list', { name: 'Next steps' })).not.toBeInTheDocument()
    expect(within(region).queryByRole('list', { name: 'Completed' })).not.toBeInTheDocument()

    const handoffToggle = within(region).getByRole('button', { name: /^Handoff notes/ })
    expect(handoffToggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(handoffToggle)
    expect(handoffToggle).toHaveAttribute('aria-expanded', 'true')

    expect(within(region).getByRole('list', { name: 'Next steps' })).toHaveTextContent(
      'Wire workspace dock shell'
    )
    expect(within(region).getByRole('list', { name: 'Completed' })).toHaveTextContent(
      'Defined IPC contracts'
    )

    await user.click(within(region).getByRole('button', { name: 'Copy next steps' }))
    expect(writeText).toHaveBeenCalledWith('Wire workspace dock shell\nRun full verification')
    expect(within(region).getByRole('status')).toHaveTextContent('Copied')

    // Governance & checks: run checks, Lethal Trifecta taint escalation, constraints, and folds.
    expect(within(region).getByText('1 failed run')).toBeVisible()
    expect(within(region).getByText('2 tool failures')).toBeVisible()
    expect(within(region).getByText('1 permission denial')).toBeVisible()
    expect(within(region).getByText('1 repeated failure')).toBeVisible()
    expect(within(region).getByText('1 stopped run')).toBeVisible()
    expect(within(region).getByText('1 interrupted run')).toBeVisible()
    expect(within(region).getByText('Private data read')).toBeVisible()
    expect(within(region).getByText('Untrusted external input')).toBeVisible()
    expect(within(region).getByText('Elevated exfiltration guard')).toBeVisible()
    expect(within(region).getByText('safety_rule')).toBeVisible()
    expect(within(region).getByText('Never edit vendored files under tools/')).toBeVisible()
    expect(within(region).getByText('Folded initial repository exploration reads')).toBeVisible()
    expect(within(region).getByText('#4–#12')).toBeVisible()
    expect(within(region).getByText('~2,400 tok saved')).toBeVisible()
    expect(within(region).getByText('3 retained handles')).toBeVisible()
    expect(container.textContent).not.toContain('·')
  })

  it('user opens PlanTab when IPC is unavailable and transcript has progress, then transcript progress renders without error', () => {
    const progress: TaskProgress = {
      goal: 'Fallback from transcript',
      completed: ['Read specs'],
      next: ['Write unit tests'],
      blockers: []
    }
    const messages: MicoUIMessage[] = [createProgressMessage('m1', progress)]

    render(<PlanTab messages={messages} sessionId="session-no-ipc" />)

    expect(screen.getByText('Fallback from transcript')).toBeVisible()
    expect(screen.getByRole('list', { name: 'Next steps' })).toHaveTextContent('Write unit tests')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('user switches sessions when a prior plan request is in flight, then stale results are ignored for the active session', async () => {
    const firstDeferred = createDeferred<SessionPlanState>()
    const secondDeferred = createDeferred<SessionPlanState>()
    const planStateMock = vi.fn<(sessionId: string) => Promise<SessionPlanState>>((id) =>
      id === 'session-1' ? firstDeferred.promise : secondDeferred.promise
    )
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { planState: planStateMock } }
    })

    const { rerender } = render(<PlanTab messages={[]} sessionId="session-1" />)
    expect(screen.getByRole('status')).toHaveTextContent('Loading session plan…')

    rerender(<PlanTab messages={[]} sessionId="session-2" />)

    await act(async () => {
      secondDeferred.resolve(
        createPlanState({
          sessionId: '00000000-0000-4000-8000-000000000002',
          taskGraph: {
            graphRevision: 2,
            nodes: [
              {
                nodeId: 'active-node',
                title: 'Active session task',
                status: 'pending',
                dependsOn: [],
                scopeFiles: ['README.md'],
                attemptCount: 0
              }
            ]
          }
        })
      )
      await secondDeferred.promise
    })

    expect(screen.getByText('Active session task')).toBeVisible()
    // Without onSelectFile, scopeFiles render as plain monospace chips rather than buttons.
    expect(screen.getByText('README.md')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'README.md' })).not.toBeInTheDocument()

    // Resolve the older session-1 promise afterwards and confirm it never overwrites session-2.
    await act(async () => {
      firstDeferred.resolve(
        createPlanState({
          taskGraph: {
            graphRevision: 9,
            nodes: [
              {
                nodeId: 'stale-node',
                title: 'Stale session task',
                status: 'failed',
                dependsOn: [],
                scopeFiles: [],
                attemptCount: 1
              }
            ]
          }
        })
      )
      await firstDeferred.promise
    })

    expect(screen.getByText('Active session task')).toBeVisible()
    expect(screen.queryByText('Stale session task')).not.toBeInTheDocument()
  })

  it('user receives new messages or finishes responding when PlanTab is open, then state refreshes quietly and manual Refresh works', async () => {
    const user = userEvent.setup()
    let callCount = 0
    const planStateMock = vi.fn<(sessionId: string) => Promise<SessionPlanState>>(async () => {
      callCount += 1
      return createPlanState({
        taskGraph: {
          graphRevision: callCount,
          nodes: [
            {
              nodeId: `node-${callCount}`,
              title: `Plan revision ${callCount}`,
              status: callCount >= 3 ? 'verified' : 'in_progress',
              dependsOn: [],
              scopeFiles: [],
              attemptCount: 0
            }
          ]
        }
      })
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { planState: planStateMock } }
    })

    const msg1 = createTextMessage('u1', 'Start')
    const msg2 = createTextMessage('u2', 'Next')
    const { rerender } = render(<PlanTab isResponding messages={[msg1]} sessionId="session-live" />)

    expect(await screen.findByText('Plan revision 1')).toBeVisible()
    expect(screen.getByText('Live')).toBeVisible()

    // Growing messages triggers a quiet refresh without replacing content with a skeleton.
    rerender(<PlanTab isResponding messages={[msg1, msg2]} sessionId="session-live" />)
    expect(await screen.findByText('Plan revision 2')).toBeVisible()

    // Transitioning isResponding true -> false triggers a quiet refresh.
    rerender(<PlanTab isResponding={false} messages={[msg1, msg2]} sessionId="session-live" />)
    expect(await screen.findByText('Plan revision 3')).toBeVisible()

    // Clicking Refresh fetches a fresh snapshot.
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('Plan revision 4')).toBeVisible()
    expect(planStateMock).toHaveBeenCalledTimes(4)
  })

  it('user opens PlanTab when IPC fails without transcript progress, then alert with Retry recovers on retry', async () => {
    const user = userEvent.setup()
    const planStateMock = vi
      .fn<(sessionId: string) => Promise<SessionPlanState>>()
      .mockRejectedValueOnce(new Error('sqlite busy'))
      .mockResolvedValueOnce(
        createPlanState({
          taskProgress: {
            goal: 'Recovered plan goal',
            completed: [],
            next: ['Verify build'],
            blockers: []
          }
        })
      )
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { planState: planStateMock } }
    })

    render(<PlanTab messages={[]} sessionId="session-err" />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not load session plan.')

    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Recovered plan goal')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('user opens PlanTab when planState IPC fails with transcript progress, then transcript progress renders without alert', async () => {
    const planStateMock = vi
      .fn<(sessionId: string) => Promise<SessionPlanState>>()
      .mockRejectedValue(new Error('plan read failed'))
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { planState: planStateMock } }
    })

    const progress: TaskProgress = {
      goal: 'Transcript survives IPC failure',
      completed: ['Captured progress'],
      next: ['Continue execution'],
      blockers: []
    }
    render(
      <PlanTab
        messages={[createProgressMessage('m-fallback', progress)]}
        sessionId="session-ipc-fallback"
      />
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByText('Transcript survives IPC failure')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('user opens PlanTab when session has no plan, progress, or governance data, then calm empty state offers check for updates', async () => {
    const user = userEvent.setup()
    const planStateMock = vi
      .fn<(sessionId: string) => Promise<SessionPlanState>>()
      .mockResolvedValue(createPlanState())
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { planState: planStateMock } }
    })

    render(<PlanTab messages={[]} sessionId="session-empty" />)

    expect(await screen.findByText('No active plan yet')).toBeVisible()
    expect(screen.queryByText(/^rev /)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Check for updates' }))
    expect(planStateMock).toHaveBeenCalledTimes(2)
  })

  it('user opens standalone PlanTab without parent diagnostics when runs failed, then run checks load directly', async () => {
    const planStateMock = vi
      .fn<(sessionId: string) => Promise<SessionPlanState>>()
      .mockResolvedValue(createPlanState())
    const diagnosticsMock = vi
      .fn<(sessionId: string) => Promise<SessionDiagnostics>>()
      .mockResolvedValue(createDiagnostics({ failedRuns: 2 }))
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { planState: planStateMock, diagnostics: diagnosticsMock } }
    })

    render(<PlanTab messages={[]} sessionId="session-direct-diag" />)

    expect(await screen.findByText('2 failed runs')).toBeVisible()
    expect(diagnosticsMock).toHaveBeenCalledWith('session-direct-diag')
  })

  it('user copies next steps when clipboard write fails, then status announces Could not copy.', async () => {
    const user = userEvent.setup()
    // Stub clipboard rejection at the browser API seam to cover failure announcement.
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockRejectedValue(new Error('clipboard blocked'))
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })

    const progress: TaskProgress = {
      goal: 'Handle clipboard errors',
      completed: [],
      next: ['Retry copy'],
      blockers: []
    }
    render(<PlanTab messages={[createProgressMessage('m1', progress)]} sessionId="session-copy" />)

    await user.click(screen.getByRole('button', { name: 'Copy next steps' }))
    expect(screen.getByRole('status')).toHaveTextContent('Could not copy.')
  })

  it('user views PlanTab when subagents update live, then role pills, glyphs, refresh, and Inspect work', async () => {
    const user = userEvent.setup()
    const sessionId = 'session-dag-live'
    const baseRun: SubagentRunRecord = {
      runId: 'run-coder-42',
      sessionId,
      workerId: 'wrk-coder-42',
      role: 'coder',
      title: 'Implement DAG wiring',
      task: 'Implement DAG wiring',
      taskNodeId: 'impl-1',
      state: 'running',
      contextMode: 'isolated',
      isolationMode: 'shared-workspace',
      sandboxMode: 'workspace-write',
      approvalMode: 'auto',
      delegationDepth: 1,
      budget: {
        stepsUsed: 1,
        maxSteps: 10,
        toolCallsUsed: 2,
        maxToolCalls: 32,
        inputTokensUsed: 500,
        maxInputTokens: 64_000,
        elapsedMs: 1_000,
        timeoutMs: 120_000
      },
      usage: {
        inputTokens: 500,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 120,
        reasoningTokens: 0,
        totalTokens: 620,
        stepsWithUsage: 1
      },
      createdAt: 1_000,
      updatedAt: 2_000
    }
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run: baseRun })

    let fetchCount = 0
    const planStateMock = vi.fn<(id: string) => Promise<SessionPlanState>>(async () => {
      fetchCount += 1
      const node: TaskGraphNode = {
        nodeId: 'impl-1',
        title: 'Implement DAG wiring',
        status: fetchCount >= 2 ? 'verified' : 'in_progress',
        dependsOn: [],
        scopeFiles: ['src/dag.ts'],
        role: 'coder',
        assignedRunId: 'run-coder-42',
        isolationMode: 'shared-workspace',
        acceptanceCheck: 'pnpm test dag',
        attemptCount: 1
      }
      if (fetchCount >= 2) {
        node.evidenceReceiptId = 'subagent:run-coder-42'
      }
      return createPlanState({
        sessionId: '00000000-0000-4000-8000-000000000001',
        taskGraph: {
          graphRevision: fetchCount,
          nodes: [node]
        }
      })
    })
    const onOpenAgent = vi.fn<(runId: string) => void>()
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { planState: planStateMock } }
    })

    const { container } = render(
      <PlanTab isResponding messages={[]} sessionId={sessionId} onOpenAgent={onOpenAgent} />
    )

    expect(await screen.findByText('rev 1')).toBeVisible()
    expect(screen.getByText('Coder')).toBeVisible()
    expect(container.querySelector('[data-slot="subagent-working-dots"]')).not.toBeNull()

    // Clicking Inspect jumps straight to the assigned worker runId.
    await user.click(screen.getByRole('button', { name: 'Inspect agent run-coder-42' }))
    expect(onOpenAgent).toHaveBeenCalledWith('run-coder-42')

    // When the worker settles in subagent-store while parent turn is still responding, PlanTab refreshes quietly.
    await act(async () => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId,
        run: { ...baseRun, state: 'completed', updatedAt: 3_000, finishedAt: 3_000 }
      })
    })

    expect(await screen.findByText('rev 2')).toBeVisible()
    expect(screen.getByText('1/1 verified')).toBeVisible()
    expect(planStateMock).toHaveBeenCalledTimes(2)
    expect(container.textContent).not.toContain('·')
  })
})

describe('RunsTab', () => {
  it('user reviews RunsTab when runs, steps, and cache coverage exist, then metrics, step clicks, and expansion work', async () => {
    const user = userEvent.setup()
    const recent: RunDiagnostics[] = [
      createRun({
        turnOrdinal: 6,
        status: 'completed',
        toolCalls: 0,
        reportedTokens: null,
        updatesReceived: 2,
        updatesApplied: 1
      }),
      createRun({
        turnOrdinal: 5,
        attempt: 2,
        status: 'failed',
        toolFailures: 2,
        permissionDenials: 1,
        repeatedFailures: 1
      }),
      createRun({ turnOrdinal: 4, status: 'cancelled' }),
      createRun({ turnOrdinal: 3, status: 'interrupted' }),
      createRun({ turnOrdinal: 2, sampled: true }),
      createRun({ turnOrdinal: 1 })
    ]
    const report = createDiagnostics({
      turns: 6,
      runs: 6,
      checkpoints: 1,
      failedRuns: 1,
      cancelledRuns: 1,
      interruptedRuns: 1,
      recent
    })
    const step6 = createStepSummary({
      runId: 'run-6',
      turnOrdinal: 6,
      attempt: 1,
      stepIndex: 1,
      userPromptPreview: 'Summarize repository architecture'
    })
    const step5 = createStepSummary({
      runId: 'run-5',
      turnOrdinal: 5,
      attempt: 2,
      stepIndex: 2
    })
    const cacheDiagnostics = vi
      .fn<(sessionId: string) => Promise<SessionCacheDiagnostics>>()
      .mockResolvedValue(createCacheDiagnostics())
    const onInspectStep = vi.fn<(step: ContextProjectionStepSummary) => void>()

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { cacheDiagnostics } }
    })

    const { container } = render(
      <RunsTab
        report={report}
        selectedStepKey={{ runId: 'run-6', stepIndex: 1 }}
        sessionId="session-runs"
        steps={[step6, step5]}
        onInspectStep={onInspectStep}
      />
    )

    // Totals summary well.
    expect(screen.getByText('6 messages')).toBeVisible()
    expect(screen.getByText('6 runs')).toBeVisible()
    expect(screen.getByText('1 summary')).toBeVisible()
    expect(screen.getByText('1 failed')).toBeVisible()
    expect(screen.getByText('1 stopped')).toBeVisible()
    expect(screen.getByText('1 interrupted')).toBeVisible()

    // Session cache coverage strip.
    const cacheRegion = await screen.findByRole('region', { name: 'Session cache coverage' })
    expect(within(cacheRegion).getByText('60% hit rate')).toBeVisible()
    expect(within(cacheRegion).getByText('3 / 5 cached steps')).toBeVisible()
    expect(within(cacheRegion).getByText('6.00k')).toBeVisible()
    expect(within(cacheRegion).getByText('subagent 1.40k')).toBeVisible()
    expect(within(cacheRegion).getByText('critic 620')).toBeVisible()
    expect(within(cacheRegion).getByText('classifier 180')).toBeVisible()
    expect(within(cacheRegion).queryByText(/compaction/i)).not.toBeInTheDocument()

    // Per-run cards, metrics, issues, and step chips.
    expect(screen.getByText('Message 6')).toBeVisible()
    expect(screen.getByText('Summarize repository architecture')).toBeVisible()
    expect(screen.getByText('1 of 2 corrections applied')).toBeVisible()
    expect(screen.getByText('Retry 1')).toBeVisible()
    expect(screen.getByText('Failed')).toBeVisible()
    expect(screen.getByText('Stopped')).toBeVisible()
    expect(screen.getByText('Interrupted')).toBeVisible()
    expect(screen.getByText('2 failed')).toBeVisible()
    expect(screen.getByText('1 denied')).toBeVisible()
    expect(screen.getByText('1 repeated')).toBeVisible()
    expect(screen.getByText('Partial log')).toBeVisible()

    const step1Button = screen.getByRole('button', { name: /Step 1/ })
    expect(step1Button).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: /Step 2/ }))
    expect(onInspectStep).toHaveBeenCalledWith(step5)

    // Cap at 5 runs initially, expanding via Show more and collapsing via Show less.
    expect(screen.queryByText('Message 1')).not.toBeInTheDocument()
    expect(screen.getByText('Showing 5 of 6')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Show more' }))
    expect(screen.getByText('Message 1')).toBeVisible()
    expect(screen.queryByText(/Showing/)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Show less' }))
    expect(screen.queryByText('Message 1')).not.toBeInTheDocument()
    expect(container.textContent).not.toContain('·')
  })

  it('user inspects a step from an earlier collapsed run when RunsTab renders, then Reveal expands the list', async () => {
    const user = userEvent.setup()
    const recent: RunDiagnostics[] = [
      createRun({ turnOrdinal: 6 }),
      createRun({ turnOrdinal: 5 }),
      createRun({ turnOrdinal: 4 }),
      createRun({ turnOrdinal: 3 }),
      createRun({ turnOrdinal: 2 }),
      createRun({ turnOrdinal: 1 })
    ]
    const earlierStep = createStepSummary({
      runId: 'run-1',
      turnOrdinal: 1,
      attempt: 1,
      stepIndex: 4
    })

    render(
      <RunsTab
        report={createDiagnostics({ turns: 6, runs: 6, recent })}
        selectedStepKey={{ runId: 'run-1', stepIndex: 4 }}
        sessionId="session-earlier"
        steps={[earlierStep]}
        onInspectStep={vi.fn<(step: ContextProjectionStepSummary) => void>()}
      />
    )

    expect(screen.getByText('Inspecting earlier step (Step 4)')).toBeVisible()
    expect(screen.queryByText('Message 1')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Reveal' }))
    expect(screen.getByText('Message 1')).toBeVisible()
    expect(screen.queryByText('Inspecting earlier step (Step 4)')).not.toBeInTheDocument()
  })

  it('user opens RunsTab when cacheDiagnostics rejects, then runs render calmly without error alerts', async () => {
    const cacheDiagnostics = vi
      .fn<(sessionId: string) => Promise<SessionCacheDiagnostics>>()
      .mockRejectedValue(new Error('cache table unavailable'))
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { sessions: { cacheDiagnostics } }
    })

    render(
      <RunsTab
        report={createDiagnostics()}
        selectedStepKey={null}
        sessionId="session-cache-fail"
        steps={[]}
        onInspectStep={vi.fn<(step: ContextProjectionStepSummary) => void>()}
      />
    )

    expect(screen.getByText('Message 1')).toBeVisible()
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Session cache coverage' })).not.toBeInTheDocument()
  })

  it('user opens RunsTab when loading, empty, or failed, then skeleton, empty state, and Retry alert render properly', async () => {
    const user = userEvent.setup()
    const onInspectStep = vi.fn<(step: ContextProjectionStepSummary) => void>()
    const onRefresh = vi.fn<() => void>()

    const { rerender } = render(
      <RunsTab
        loading
        report={null}
        selectedStepKey={null}
        sessionId="session-states"
        steps={[]}
        onInspectStep={onInspectStep}
        onRefresh={onRefresh}
      />
    )
    expect(screen.getByRole('status')).toHaveTextContent('Loading activity…')

    rerender(
      <RunsTab
        report={createDiagnostics({ runs: 0, turns: 0, recent: [] })}
        selectedStepKey={null}
        sessionId="session-states"
        steps={[]}
        onInspectStep={onInspectStep}
        onRefresh={onRefresh}
      />
    )
    expect(screen.getByText('No activity yet.')).toBeVisible()

    rerender(
      <RunsTab
        failed
        report={null}
        selectedStepKey={null}
        sessionId="session-states"
        steps={[]}
        onInspectStep={onInspectStep}
        onRefresh={onRefresh}
      />
    )
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Could not load activity.')
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })
})
