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
    resetSubagentStoreForTests()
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
    expect(screen.getByText('Running')).toBeVisible()
    expect(screen.getByText('Wait timed out. Pending agents were left running.')).toBeVisible()
    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session',
        run: timedOutRun
      })
    })
    expect(screen.getByText('Timed out')).toBeVisible()
    expect(screen.getByText('Active time limit reached after 120 seconds.')).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Report for / })).not.toBeInTheDocument()
    expect(screen.getByText(/6 total steps/)).toBeVisible()
    expect(screen.queryByText('Running')).not.toBeInTheDocument()
    expect(screen.getByText('Completed')).toBeVisible()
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
