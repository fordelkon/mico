import type { SubagentRunRecord } from '@mico/protocol'
import { applySubagentEvent, resetSubagentStoreForTests } from '@renderer/stores'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToolTrace } from './tool-trace'

const timedOutRun: SubagentRunRecord = {
  error: 'Subagent "coder" timed out after 120000ms of active execution.',
  summary: 'Subagent "coder" timed out after 120000ms of active execution.',
  runId: 'b',
  sessionId: 'session',
  workerId: 'worker-b',
  role: 'coder',
  task: 'Apply changes',
  state: 'timeout',
  contextMode: 'isolated',
  isolationMode: 'worktree',
  sandboxMode: 'workspace-write',
  approvalMode: 'ask',
  delegationDepth: 1,
  budget: {
    stepsUsed: 6,
    maxSteps: 5,
    toolCallsUsed: 3,
    maxToolCalls: 20,
    inputTokensUsed: 500,
    maxInputTokens: 1000,
    elapsedMs: 120_000,
    timeoutMs: 120_000
  },
  usage: {
    inputTokens: 500,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 40,
    reasoningTokens: 0,
    totalTokens: 540,
    stepsWithUsage: 6
  },
  createdAt: 1000,
  updatedAt: 121_000
}

describe('Subagent card', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    resetSubagentStoreForTests()
  })

  it('user reviews a waiting worker when questions change, then sees only the unanswered one', async () => {
    const user = userEvent.setup()
    const open = vi.fn<(runId: string) => void>()
    const run = { ...timedOutRun, state: 'waiting_parent' } satisfies SubagentRunRecord
    const { runId, sessionId, workerId, role } = run
    const question = (id: string, message: string) => {
      applySubagentEvent({
        type: 'subagent.event',
        sessionId,
        event: {
          id,
          runId,
          sessionId,
          workerId,
          role,
          message,
          timestamp: run.updatedAt,
          kind: 'progress',
          payload: { source: 'MessageParent', waitForReply: true }
        }
      })
    }
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run })
    question('first', 'Which branch?')
    render(
      <ToolTrace
        sessionId={sessionId}
        onOpenAgent={open}
        part={{
          type: 'dynamic-tool',
          toolCallId: 'spawn',
          toolName: 'SpawnAgent',
          state: 'output-available',
          input: { task: run.task },
          output: { runs: [{ runId, state: 'running' }] }
        }}
      />
    )
    expect(screen.getByText('Waiting for reply')).toBeVisible()
    expect(screen.getByText('Which branch?')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Reply' }))
    expect(open).toHaveBeenCalledWith(runId)
    render(
      <ToolTrace
        sessionId={sessionId}
        part={{
          type: 'dynamic-tool',
          toolCallId: 'wait',
          toolName: 'WaitAgents',
          state: 'output-available',
          input: { runIds: [runId] },
          output: {
            pending: [{ runId, state: 'waiting_parent' }],
            messages: [{ runId, messageId: 'first', message: 'Which branch?', waitForReply: true }]
          }
        }}
      />
    )
    expect(screen.getAllByText('Which branch?')).toHaveLength(1)
    act(() => {
      question('second', 'Which file?')
      applySubagentEvent({
        type: 'subagent.event',
        sessionId,
        event: {
          id: 'late',
          runId,
          sessionId,
          workerId,
          role,
          timestamp: run.updatedAt,
          kind: 'message_sent',
          message: 'Use main.',
          payload: { replyTo: 'first' }
        }
      })
    })
    expect(screen.queryByText('Which branch?')).not.toBeInTheDocument()
    expect(screen.getByText('Which file?')).toBeVisible()
    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId,
        run: {
          ...run,
          state: 'completed',
          updatedAt: run.updatedAt + 1,
          error: undefined,
          summary: 'Done'
        }
      })
    })
    expect(screen.queryByText('Which file?')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reply' })).not.toBeInTheDocument()
  })

  it('user sends a follow-up when the turn limit is reached, then sees only the failed message and its target', async () => {
    const user = userEvent.setup()
    const inspect = vi.fn<(runId: string) => void>()
    const run: SubagentRunRecord = {
      ...timedOutRun,
      title: 'Review API',
      state: 'partial_budget',
      summary: 'Old report',
      error: 'Old failure'
    }
    const { runId, sessionId } = run
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run })
    render(
      <ToolTrace
        sessionId={sessionId}
        onOpenAgent={inspect}
        part={{
          type: 'dynamic-tool',
          toolCallId: 'send',
          toolName: 'SendAgent',
          state: 'output-error',
          input: { runId, message: 'Continue with verification' },
          errorText: 'Turn worker limit exceeded (6/6 used).'
        }}
      />
    )
    expect(screen.getByText('Review API')).toBeVisible()
    expect(screen.getByText('Message agent')).toBeVisible()
    expect(screen.getByText('Failed')).toBeVisible()
    expect(screen.getByText('Turn worker limit exceeded (6/6 used).')).toBeVisible()
    expect(
      screen.queryByText(/Old report|Old failure|Budget reached|steps used|540 tok/)
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Report for / })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Inspect' }))
    expect(inspect).toHaveBeenCalledWith(runId)
  })

  it('user sees a denied stop when the worker is still active, then the card explains the denied operation', () => {
    const run: SubagentRunRecord = { ...timedOutRun, state: 'running', title: 'Check dependencies' }
    const { runId, sessionId } = run
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run })
    render(
      <ToolTrace
        sessionId={sessionId}
        part={{
          type: 'dynamic-tool',
          toolCallId: 'stop',
          toolName: 'StopAgent',
          state: 'output-denied',
          approval: { id: 'denied-stop', approved: false, reason: 'Keep the worker active.' },
          input: { runId }
        }}
      />
    )
    expect(screen.getByText('Check dependencies')).toBeVisible()
    expect(screen.getByText('Stop agent')).toBeVisible()
    expect(screen.getByText('Denied')).toBeVisible()
    expect(screen.getByText('Keep the worker active.')).toBeVisible()
    expect(screen.queryByText('Running')).not.toBeInTheDocument()
  })

  it('user starts a new task when the tool call ID repeats, then a failed launch never opens the earlier worker', () => {
    const run = { ...timedOutRun, parentToolCallId: 'reused', title: 'Previous task' }
    applySubagentEvent({ type: 'subagent.upsert', sessionId: run.sessionId, run })
    render(
      <ToolTrace
        sessionId={run.sessionId}
        onOpenAgent={vi.fn<(runId: string) => void>()}
        part={{
          type: 'dynamic-tool',
          toolCallId: 'reused',
          toolName: 'SpawnAgent',
          state: 'output-error',
          input: { title: 'New task', task: 'Check modules' },
          errorText: 'No worker starts remain.'
        }}
      />
    )
    expect(screen.getByText('New task')).toBeVisible()
    expect(screen.getByText('No worker starts remain.')).toBeVisible()
    expect(screen.queryByText('Previous task')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Inspect' })).not.toBeInTheDocument()
  })

  it('user expands one saved report when a batch settles, then can inspect it separately', async () => {
    const user = userEvent.setup()
    const inspect = vi.fn<(runId: string) => void>()
    render(
      <ToolTrace
        onOpenAgent={inspect}
        part={{
          type: 'dynamic-tool',
          toolCallId: 'spawn',
          toolName: 'SpawnAgent',
          state: 'output-available',
          input: { agents: [{ title: 'Lomuto' }, { title: 'Hoare' }] },
          output: {
            runs: [
              {
                runId: 'a',
                role: 'coder',
                state: 'partial_budget',
                worktree: { state: 'ready_for_merge', mergePolicy: 'manual' },
                appliedFiles: [],
                summary: '## Final report for `sort.rs`\n\n**Written**. Integration pending.'
              },
              {
                runId: 'b',
                role: 'coder',
                state: 'failed',
                error: 'Cannot write to the worktree.',
                summary: '## Findings\n\nNo files changed.'
              }
            ]
          }
        }}
      />
    )
    const progress = screen.getByRole('status', { name: 'Batch progress' })
    expect(progress).toHaveTextContent('2 agents')
    expect(progress).toHaveTextContent('1 budget reached')
    expect(progress).toHaveTextContent('1 failed')
    expect(screen.getByText('Budget reached')).toBeVisible()
    expect(screen.getByText(/Changes awaiting review/)).toBeVisible()
    expect(screen.queryByText(/No file changes/)).not.toBeInTheDocument()
    expect(screen.getByText('Cannot write to the worktree.')).toBeVisible()
    expect(screen.queryByText(/Integration pending/)).not.toBeInTheDocument()
    expect(screen.getByText('Final report for sort.rs')).toBeVisible()
    const report = screen.getByRole('button', { name: 'Report for Lomuto' })
    await user.click(report)
    expect(report).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('heading', { name: 'Final report for sort.rs' })).toBeVisible()
    expect(screen.getByText('Written')).toBeVisible()
    expect(screen.queryByText('No files changed.')).not.toBeInTheDocument()
    expect(inspect).not.toHaveBeenCalled()
    await user.click(report)
    expect(report).toHaveAttribute('aria-expanded', 'false')
    await user.click(screen.getByRole('button', { name: 'Report for Hoare' }))
    expect(screen.getByText('No files changed.')).toBeVisible()
    await user.click(screen.getAllByRole('button', { name: 'Inspect' })[1])
    expect(inspect).toHaveBeenCalledWith('b')
  })

  it('user waits on two workers when polling expires, then sees the second worker settle', () => {
    render(
      <ToolTrace
        sessionId="session"
        part={{
          type: 'dynamic-tool',
          toolCallId: 'wait',
          toolName: 'WaitAgents',
          state: 'output-available',
          input: { runIds: ['a', 'b'] },
          output: {
            timedOut: true,
            completed: [{ runId: 'a', state: 'completed' }],
            pending: [{ runId: 'b', state: 'running' }]
          }
        }}
      />
    )
    const progress = screen.getByRole('status', { name: 'Batch progress' })
    expect(progress).toHaveTextContent('1 running')
    expect(progress).toHaveTextContent('1 completed')
    expect(screen.getByText('Running')).toBeVisible()
    expect(screen.getByText('Wait timed out. Pending agents were left running.')).toBeVisible()
    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session',
        run: timedOutRun
      })
    })
    expect(progress).toHaveTextContent('1 timed out')
    expect(progress).not.toHaveTextContent('running')
    expect(progress).toHaveTextContent('1 completed')
    expect(screen.getByText('Timed out')).toBeVisible()
    expect(screen.queryByText(/Wait timed out/)).not.toBeInTheDocument()
    expect(screen.getByText('Active time limit reached after 120 seconds.')).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Report for / })).not.toBeInTheDocument()
    expect(screen.getByText(/6 steps used/)).toBeVisible()
    expect(screen.queryByText(/6 of 5/)).not.toBeInTheDocument()
    expect(screen.queryByText('Running')).not.toBeInTheDocument()
    expect(screen.getByText('Completed')).toBeVisible()
  })

  it('user waits for a worker when updates arrive, then sees plain text until the report replaces it', () => {
    render(
      <ToolTrace
        sessionId="session"
        part={{
          type: 'dynamic-tool',
          toolCallId: 'wait-one',
          toolName: 'WaitAgents',
          state: 'output-available',
          input: { runIds: ['b'] },
          output: {
            timedOut: true,
            pending: [{ runId: 'b', state: 'running' }],
            messages: [
              { runId: 'b', message: '**Found** a race' },
              { runId: 'b', message: 'Checking the fix' }
            ]
          }
        }}
      />
    )
    expect(screen.getByText(/Wait timed out/)).toBeVisible()
    expect(screen.getByText('**Found** a race')).toBeVisible()
    expect(screen.getByText('Checking the fix')).toBeVisible()
    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session',
        run: { ...timedOutRun, state: 'completed', error: undefined, summary: 'Race fixed' }
      })
    })
    expect(screen.getByText('Race fixed')).toBeVisible()
    expect(screen.queryByText(/Wait timed out|Found|Checking the fix/)).not.toBeInTheDocument()
  })

  it('user follows a worker when steps are unlimited, then usage never implies a zero limit', () => {
    const { runId, sessionId } = timedOutRun
    render(
      <ToolTrace
        sessionId={sessionId}
        part={{
          type: 'dynamic-tool',
          toolCallId: 'unlimited',
          toolName: 'WaitAgents',
          state: 'output-available',
          input: { runIds: [runId] },
          output: { pending: [{ runId, state: 'running', stepsUsed: 1 }] }
        }}
      />
    )
    expect(screen.getByText(/1 step used/)).toBeVisible()
    for (const [stepsUsed, label] of [
      [0, '0 steps used'],
      [1, '1 step used'],
      [6, '6 steps used']
    ] as const) {
      const run: SubagentRunRecord = {
        ...timedOutRun,
        state: 'running',
        budget: { ...timedOutRun.budget, stepsUsed, maxSteps: 0 },
        error: undefined,
        summary: undefined,
        updatedAt: Date.now()
      }
      act(() => applySubagentEvent({ type: 'subagent.upsert', sessionId, run }))
      expect(screen.queryByText(/\/0 steps|of 0 steps/)).not.toBeInTheDocument()
      expect(screen.getByText(/steps? used/)).toHaveTextContent(label)
    }
  })

  it('user follows parallel tools when one ends, then sees the active tool and paused duration', async () => {
    vi.useFakeTimers()
    const run: SubagentRunRecord = {
      ...timedOutRun,
      budget: { ...timedOutRun.budget, elapsedMs: 62_000, stepsUsed: 1 },
      state: 'running',
      updatedAt: Date.now(),
      error: undefined,
      summary: undefined
    }
    applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session', run })
    render(
      <ToolTrace
        sessionId="session"
        part={{
          type: 'dynamic-tool',
          toolCallId: 'spawn',
          toolName: 'SpawnAgent',
          state: 'output-available',
          input: { agents: [{ title: 'Coding' }, { title: 'Review' }] },
          output: {
            runs: [
              { runId: 'b', state: 'running' },
              { runId: 'c', state: 'queued' }
            ]
          }
        }}
      />
    )
    const progress = screen.getByRole('status', { name: 'Batch progress' })
    expect(progress).toHaveTextContent('1 queued')
    expect(screen.getByText(/1 of 5 steps used/)).toBeVisible()
    const tool = (toolName: string, phase: 'start' | 'end') => {
      applySubagentEvent({
        type: 'subagent.event',
        sessionId: 'session',
        event: {
          id: `${toolName}-${phase}`,
          kind: 'tool_call',
          runId: run.runId,
          workerId: run.workerId,
          role: run.role,
          sessionId: run.sessionId,
          toolCallId: toolName,
          toolName,
          payload: { phase, step: 2 },
          timestamp: Date.now()
        }
      })
    }
    act(() => {
      tool('Bash', 'start')
      tool('Read', 'start')
      tool('Read', 'end')
    })
    expect(screen.getByText('Using Bash')).toBeVisible()
    await act(() => vi.advanceTimersByTimeAsync(3_000))
    expect(screen.getByText('1m 5s')).toBeVisible()
    act(() => {
      tool('Bash', 'end')
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session',
        run: {
          ...run,
          state: 'waiting_approval',
          budget: { ...run.budget, elapsedMs: 65_000 },
          updatedAt: Date.now()
        }
      })
    })
    expect(screen.queryByText('Using Bash')).not.toBeInTheDocument()
    expect(progress).toHaveTextContent('1 waiting approval')
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    expect(screen.getByText('1m 5s')).toBeVisible()
  })

  it('user resumes a failed worker when its old report is saved, then sees only new results', () => {
    const failed = {
      ...timedOutRun,
      state: 'failed',
      error: 'Old failure',
      summary: 'Old report'
    } satisfies SubagentRunRecord
    render(
      <ToolTrace
        sessionId="session"
        part={{
          type: 'dynamic-tool',
          toolCallId: 'spawn',
          toolName: 'SpawnAgent',
          state: 'output-available',
          input: { role: 'coder' },
          output: failed
        }}
      />
    )
    expect(screen.getByText('Old failure')).toBeVisible()
    expect(screen.getByText('Old report')).toBeVisible()
    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session',
        run: { ...failed, state: 'running', updatedAt: 122_000 }
      })
    })
    expect(screen.getByText('Running')).toBeVisible()
    expect(screen.queryByText('Old failure')).not.toBeInTheDocument()
    expect(screen.queryByText('Old report')).not.toBeInTheDocument()
    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session',
        run: {
          ...timedOutRun,
          state: 'completed',
          error: undefined,
          summary: 'Verified changes',
          updatedAt: 123_000
        }
      })
    })
    expect(screen.getByText('Completed')).toBeVisible()
    expect(screen.getByText('Verified changes')).toBeVisible()
    expect(screen.queryByText('Old failure')).not.toBeInTheDocument()
  })
})
