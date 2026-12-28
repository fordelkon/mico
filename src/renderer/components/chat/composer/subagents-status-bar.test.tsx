import type { SubagentRunRecord } from '@mico/protocol'
import { applySubagentEvent, resetSubagentStoreForTests } from '@renderer/stores'
import { stubWindowApi } from '@renderer/test/window-api'
import type { AgentsAPI } from '@shared/ipc/contracts'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SubagentsStatusBar } from './subagents-status-bar'

function createRun(overrides: Partial<SubagentRunRecord> & { runId: string }): SubagentRunRecord {
  const { runId, ...rest } = overrides
  return {
    runId,
    sessionId: 'session-bar',
    workerId: `worker-${runId}`,
    role: 'coder',
    title: `Task ${runId}`,
    task: `Complete ${runId}`,
    state: 'running',
    contextMode: 'isolated',
    isolationMode: 'shared-readonly',
    sandboxMode: 'read-only',
    approvalMode: 'ask',
    delegationDepth: 1,
    budget: {
      stepsUsed: 1,
      maxSteps: 6,
      toolCallsUsed: 2,
      maxToolCalls: 16,
      inputTokensUsed: 1_000,
      maxInputTokens: 32_000,
      elapsedMs: 14_000,
      timeoutMs: 120_000
    },
    usage: {
      inputTokens: 1_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 200,
      reasoningTokens: 0,
      totalTokens: 1_200,
      stepsWithUsage: 1
    },
    createdAt: 1_000,
    updatedAt: Date.now(),
    ...rest
  }
}

describe('SubagentsStatusBar', () => {
  beforeEach(() => {
    resetSubagentStoreForTests()
  })

  afterEach(() => {
    cleanup()
    resetSubagentStoreForTests()
  })

  it('user opens the running popover when a worker runs, then can inspect, open, stop, or jump to Agents', async () => {
    const user = userEvent.setup()
    const onOpenAgent = vi.fn<(runId: string) => void>()
    const onOpenAgentsTab = vi.fn<() => void>()
    const now = Date.now()
    const runningRun = createRun({
      runId: 'run-alpha',
      role: 'coder',
      title: 'Update router',
      state: 'running',
      budget: {
        stepsUsed: 2,
        maxSteps: 6,
        toolCallsUsed: 3,
        maxToolCalls: 16,
        inputTokensUsed: 1_000,
        maxInputTokens: 32_000,
        elapsedMs: 65_000,
        timeoutMs: 120_000
      },
      updatedAt: now
    })
    const abort = vi.fn<AgentsAPI['abort']>().mockResolvedValue({
      runId: runningRun.runId,
      workerId: runningRun.workerId,
      mode: 'abort',
      state: 'aborted'
    })
    stubWindowApi({ agents: { abort } })

    applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-bar', run: runningRun })
    applySubagentEvent({
      type: 'subagent.event',
      sessionId: 'session-bar',
      event: {
        id: 'ev-edit',
        runId: runningRun.runId,
        sessionId: 'session-bar',
        workerId: runningRun.workerId,
        role: runningRun.role,
        kind: 'tool_call',
        toolCallId: 'tc-1',
        toolName: 'Edit',
        payload: { phase: 'start', target: 'src/router.ts' },
        timestamp: now
      }
    })
    applySubagentEvent({
      type: 'subagent.delta',
      sessionId: 'session-bar',
      subagentRunId: runningRun.runId,
      toolCallId: 'tc-1',
      stream: 'stdout',
      step: 2,
      delta: 'checking routes\nUpdated router.ts cleanly\n',
      timestamp: now + 50
    })

    const { container } = render(
      <SubagentsStatusBar
        conversationId="session-bar"
        onOpenAgent={onOpenAgent}
        onOpenAgentsTab={onOpenAgentsTab}
      />
    )

    expect(container.querySelector('svg[data-slot="spinner"]')).toBeNull()
    const trigger = screen.getByRole('button', { name: '1 agent running' })
    expect(trigger.querySelector('[data-slot="subagent-working-dots"]')).not.toBeNull()

    await user.click(trigger)

    const list = await screen.findByRole('list', { name: 'Active agents' })
    expect(within(list).getByText('Coder')).toBeVisible()
    expect(within(list).getByText('Update router')).toBeVisible()
    expect(within(list).getByText('Editing src/router.ts')).toBeVisible()
    expect(within(list).getByText('Updated router.ts cleanly')).toBeVisible()
    expect(within(list).getByText(/1m \d+s/)).toBeVisible()

    // Open individual worker closes popover and calls onOpenAgent.
    await user.click(within(list).getByRole('button', { name: 'Open Update router' }))
    expect(onOpenAgent).toHaveBeenCalledWith('run-alpha')
    expect(screen.queryByRole('list', { name: 'Active agents' })).not.toBeInTheDocument()

    // Reopen and click Open Agents panel footer button.
    await user.click(trigger)
    await user.click(await screen.findByRole('button', { name: 'Open Agents panel' }))
    expect(onOpenAgentsTab).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('list', { name: 'Active agents' })).not.toBeInTheDocument()

    // Reopen and click Stop to abort the worker.
    await user.click(trigger)
    const reopenedList = await screen.findByRole('list', { name: 'Active agents' })
    await user.click(within(reopenedList).getByRole('button', { name: 'Stop Update router' }))
    expect(abort).toHaveBeenCalledWith({ sessionId: 'session-bar', runId: 'run-alpha' })
  })

  it('user clicks queued and attention pills when subagents wait, then each opens its exact target run or Agents panel', async () => {
    const user = userEvent.setup()
    const onOpenAgent = vi.fn<(runId: string) => void>()
    const onOpenAgentsTab = vi.fn<() => void>()

    const approvalRun = createRun({
      runId: 'run-approval',
      state: 'waiting_approval',
      updatedAt: 5_000
    })
    const parentRun = createRun({
      runId: 'run-parent',
      state: 'waiting_parent',
      updatedAt: 4_000
    })
    const conflictRun = createRun({
      runId: 'run-conflict',
      state: 'waiting_merge',
      worktree: { state: 'conflict', mergePolicy: 'manual' },
      updatedAt: 3_000
    })
    const readyMergeRun = createRun({
      runId: 'run-merge',
      state: 'waiting_merge',
      worktree: { state: 'ready_for_merge', mergePolicy: 'manual' },
      updatedAt: 2_500
    })
    const queuedOlder = createRun({
      runId: 'run-queued-old',
      state: 'queued',
      createdAt: 1_000,
      updatedAt: 1_000
    })
    const queuedNewer = createRun({
      runId: 'run-queued-new',
      state: 'queued',
      createdAt: 2_000,
      updatedAt: 2_000
    })
    const failedRun = createRun({
      runId: 'run-failed',
      state: 'failed',
      error: 'Build failed',
      updatedAt: 1_500
    })

    act(() => {
      for (const run of [
        approvalRun,
        parentRun,
        conflictRun,
        readyMergeRun,
        queuedNewer,
        queuedOlder,
        failedRun
      ]) {
        applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-bar', run })
      }
    })

    render(
      <SubagentsStatusBar
        conversationId="session-bar"
        onOpenAgent={onOpenAgent}
        onOpenAgentsTab={onOpenAgentsTab}
      />
    )

    const bar = within(screen.getByRole('region', { name: 'Subagent activity' }))

    await user.click(bar.getByRole('button', { name: '1 agent needs approval' }))
    expect(onOpenAgent).toHaveBeenLastCalledWith('run-approval')

    await user.click(bar.getByRole('button', { name: '1 agent waiting for reply' }))
    expect(onOpenAgent).toHaveBeenLastCalledWith('run-parent')

    await user.click(bar.getByRole('button', { name: '1 merge conflict' }))
    expect(onOpenAgent).toHaveBeenLastCalledWith('run-conflict')

    await user.click(bar.getByRole('button', { name: '2 agents queued' }))
    expect(onOpenAgent).toHaveBeenLastCalledWith('run-queued-old')

    await user.click(bar.getByRole('button', { name: '1 worktree ready' }))
    expect(onOpenAgent).toHaveBeenLastCalledWith('run-merge')

    await user.click(bar.getByRole('button', { name: '1 agent needs review' }))
    expect(onOpenAgent).toHaveBeenLastCalledWith('run-failed')

    await user.click(bar.getByRole('button', { name: 'Agents' }))
    expect(onOpenAgentsTab).toHaveBeenCalledTimes(1)
  })
})
