import type { SubagentEventRecord, SubagentRunRecord, ToolPermissionData } from '@mico/protocol'
import {
  applySubagentEvent,
  resetSubagentStoreForTests,
  selectSubagent,
  syncBubbledSubagentApprovals
} from '@renderer/stores'
import { stubWindowApi } from '@renderer/test/window-api'
import type { AgentsAPI, ChatAPI, SessionsAPI } from '@shared/ipc/contracts'
import type { AgentsWorktreeDiffResponse } from '@shared/ipc/schemas/agents'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SubagentsStatusBar } from '../composer/subagents-status-bar'
import { AgentsTab } from './agents-tab'

function createRun(overrides: Partial<SubagentRunRecord> & { runId: string }): SubagentRunRecord {
  const { runId, ...rest } = overrides
  return {
    runId,
    sessionId: 'session-1',
    workerId: `worker-${runId}`,
    role: 'explorer',
    title: `Title ${runId}`,
    task: `Inspect module for ${runId}`,
    state: 'running',
    contextMode: 'isolated',
    isolationMode: 'shared-readonly',
    sandboxMode: 'read-only',
    approvalMode: 'ask',
    delegationDepth: 1,
    budget: {
      stepsUsed: 2,
      maxSteps: 6,
      toolCallsUsed: 4,
      maxToolCalls: 16,
      inputTokensUsed: 3_200,
      maxInputTokens: 48_000,
      elapsedMs: 4_000,
      timeoutMs: 120_000
    },
    usage: {
      inputTokens: 3_200,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 600,
      reasoningTokens: 0,
      totalTokens: 3_800,
      stepsWithUsage: 2
    },
    createdAt: 1_000,
    updatedAt: 2_000,
    ...rest
  }
}

function createEvent(
  overrides: Partial<SubagentEventRecord> & { id: string; runId: string }
): SubagentEventRecord {
  const { id, runId, ...rest } = overrides
  return {
    id,
    runId,
    sessionId: 'session-1',
    workerId: `worker-${runId}`,
    role: 'explorer',
    kind: 'tool_call',
    toolName: 'Read',
    message: 'Read src/index.ts',
    timestamp: 2_200,
    ...rest
  }
}

describe('AgentsTab', () => {
  beforeEach(() => {
    resetSubagentStoreForTests()
  })

  afterEach(() => {
    cleanup()
    resetSubagentStoreForTests()
  })

  it('user retries when the agent list fails to load, then sees the running worker', async () => {
    const user = userEvent.setup()
    const run = createRun({ runId: 'retry' })
    const listRuns = vi
      .fn<AgentsAPI['listRuns']>()
      .mockRejectedValueOnce(new Error('Session storage is busy.'))
      .mockResolvedValue([run])
    stubWindowApi({ agents: { listRuns } })
    render(<AgentsTab dockWidth={420} sessionId={run.sessionId} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Session storage is busy.')
    expect(screen.queryByText('No subagents in this session')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(run.title!)).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('user resumes when the worker fails immediately, then sees the failure and keeps the draft', async () => {
    const user = userEvent.setup()
    const run = createRun({ runId: 'resume', state: 'completed' })
    const resume = vi.fn<AgentsAPI['resume']>().mockResolvedValue({
      runId: run.runId,
      workerId: run.workerId,
      role: run.role,
      delivery: 'resumed',
      state: 'failed',
      error: 'The model is unavailable.'
    })
    stubWindowApi({
      agents: {
        listRuns: async () => [run],
        getRunDetail: async () => ({ run, events: [], hasHistory: true }),
        resume
      }
    })
    render(<AgentsTab dockWidth={680} sessionId={run.sessionId} />)
    const input = await screen.findByRole('textbox', { name: 'Resume agent with follow-up' })
    await user.type(input, 'Check again{Enter}')
    expect(await screen.findByText('The model is unavailable.')).toBeVisible()
    expect(input).toHaveValue('Check again')
    expect(screen.queryByText('Agent resumed.')).not.toBeInTheDocument()
  })

  it('user cancels when a resume acknowledgement is late, then the worker stays stopped', async () => {
    const user = userEvent.setup()
    const run = createRun({ runId: 'late', state: 'completed' })
    const { sessionId, runId, workerId, role } = run
    const running = createRun({ runId, state: 'running', updatedAt: 3000 })
    let current = run
    const pending = Promise.withResolvers<Awaited<ReturnType<AgentsAPI['resume']>>>()
    stubWindowApi({
      agents: {
        listRuns: async () => [run],
        getRunDetail: async () => ({ run: current, events: [], hasHistory: true }),
        resume: () => pending.promise,
        abort: async () => {
          current = createRun({ runId, state: 'aborted', updatedAt: 4000 })
          return { runId, workerId, mode: 'abort', state: 'aborted' }
        }
      }
    })
    render(<AgentsTab dockWidth={680} sessionId={sessionId} />)
    const input = await screen.findByRole('textbox', { name: 'Resume agent with follow-up' })
    await user.type(input, 'Check release{Enter}')
    current = running
    act(() => applySubagentEvent({ type: 'subagent.upsert', sessionId, run: running }))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByText('Agent cancelled.')).toBeVisible()
    await act(async () => {
      pending.resolve({
        runId,
        workerId,
        role,
        delivery: 'resumed',
        state: 'running',
        run: running
      })
      await pending.promise
    })
    expect(screen.getByRole('treeitem')).toHaveTextContent('Aborted')
    expect(screen.queryByText('Agent resumed.')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Resume agent with follow-up' })).toHaveValue(
      'Check release'
    )
  })

  it('user cancels during wrap-up when a report stalls, then a late receipt cannot restart the worker', async () => {
    const user = userEvent.setup()
    let run = createRun({ runId: 'slow', state: 'running' })
    const { runId, sessionId, workerId } = run
    const pending = Promise.withResolvers<Awaited<ReturnType<AgentsAPI['wrapUp']>>>()
    stubWindowApi({
      agents: {
        listRuns: async () => [run],
        getRunDetail: async () => ({ run, events: [], hasHistory: true }),
        wrapUp: () => pending.promise,
        abort: async () => {
          run = { ...run, state: 'aborted', updatedAt: 3000 }
          return { runId, workerId, mode: 'abort', state: 'aborted' }
        }
      }
    })
    render(<AgentsTab dockWidth={680} sessionId={sessionId} />)
    const wrap = await screen.findByRole('button', { name: 'Force Wrap-Up' })
    await user.click(wrap)
    expect(wrap).toBeDisabled()
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toBeEnabled()
    await user.click(cancel)
    expect(await screen.findByText('Agent cancelled.')).toBeVisible()
    await act(async () => {
      pending.resolve({ runId, workerId, mode: 'wrap_up', state: 'wrapping_up' })
      await pending.promise
    })
    expect(screen.getByRole('treeitem')).toHaveTextContent('Aborted')
    expect(screen.getByText('Agent cancelled.')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  it('user resumes when a worker starts, then sees a later failure replace the launch notice', async () => {
    const user = userEvent.setup()
    let run = createRun({ runId: 'follow-up', state: 'completed' })
    const { sessionId, runId, workerId, role } = run
    stubWindowApi({
      agents: {
        listRuns: async () => [run],
        getRunDetail: async () => ({ run, events: [], hasHistory: true }),
        resume: async () => {
          run = { ...run, state: 'running', updatedAt: 3000 }
          return { runId, workerId, role, delivery: 'resumed', state: run.state, run }
        }
      }
    })
    render(<AgentsTab dockWidth={680} sessionId={sessionId} />)
    const input = await screen.findByRole('textbox', { name: 'Resume agent with follow-up' })
    await user.type(input, 'Continue{Enter}')
    expect(await screen.findByText('Agent resumed.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled()
    run = { ...run, state: 'failed', error: 'Connection lost.', updatedAt: 4000 }
    act(() => applySubagentEvent({ type: 'subagent.upsert', sessionId, run }))
    expect(await screen.findByText('Connection lost.')).toBeVisible()
    expect(screen.queryByText('Agent resumed.')).not.toBeInTheDocument()
  })

  it('user opens a saved run when the coordinator is offline, then can resume after a new chat turn', async () => {
    const run = createRun({ runId: 'saved', state: 'completed' })
    const detail = { run, events: [], hasHistory: true }
    const reason = 'Start a new chat turn to resume this worker.'
    const getRunDetail = vi
      .fn<AgentsAPI['getRunDetail']>()
      .mockResolvedValueOnce({ ...detail, resumeUnavailableReason: reason })
      .mockResolvedValue(detail)
    stubWindowApi({ agents: { listRuns: async () => [run], getRunDetail } })
    const { rerender } = render(<AgentsTab dockWidth={680} sessionId={run.sessionId} />)
    expect(await screen.findByText(reason)).toBeVisible()
    expect(screen.getByRole('textbox', { name: 'Resume agent with follow-up' })).toBeDisabled()
    rerender(<AgentsTab dockWidth={680} sessionId={run.sessionId} isResponding />)
    await waitFor(() => expect(screen.queryByText(reason)).not.toBeInTheDocument())
    expect(screen.getByRole('textbox', { name: 'Resume agent with follow-up' })).toBeEnabled()
  })

  it('user opens the queue when workers start, then sees the oldest waiting task', async () => {
    const user = userEvent.setup()
    const older = createRun({ runId: 'older', state: 'queued', createdAt: 1_000 })
    const newer = createRun({ runId: 'newer', state: 'queued', createdAt: 2_000 })
    const { sessionId } = older
    for (const run of [newer, older]) {
      applySubagentEvent({ type: 'subagent.upsert', sessionId, run })
    }
    render(
      <>
        <SubagentsStatusBar
          conversationId={sessionId}
          onOpenAgent={(id) => selectSubagent(sessionId, id)}
          onOpenAgentsTab={vi.fn<() => void>()}
        />
        <AgentsTab dockWidth={420} sessionId={sessionId} />
      </>
    )

    const status = within(screen.getByRole('region', { name: 'Subagent activity' }))
    expect(status.queryByText(/running/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /^Active\s*2$/ }))
    expect(screen.getAllByRole('treeitem')).toHaveLength(2)
    await user.click(status.getByRole('button', { name: '2 agents queued' }))
    expect(screen.getByText('Inspect module for older')).toBeVisible()

    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId,
        run: { ...older, state: 'running', updatedAt: 3_000 }
      })
    })
    expect(status.getByRole('button', { name: '1 agent running' })).toBeVisible()
    await user.click(status.getByRole('button', { name: '1 agent queued' }))
    expect(screen.getByText('Inspect module for newer')).toBeVisible()
  })

  it('user replies when an agent asks a question, then the answer targets that question once', async () => {
    const user = userEvent.setup()
    let run = createRun({ runId: 'blocked', state: 'waiting_parent' })
    const { runId, sessionId, workerId, role } = run
    const question = createEvent({
      id: 'ask-1',
      runId,
      kind: 'progress',
      toolCallId: 'ask-tool',
      message: 'Which baseline?',
      payload: { source: 'MessageParent', waitForReply: true }
    })
    const reply = createEvent({
      id: 'answer-1',
      runId,
      kind: 'message_sent',
      message: 'Use stable.',
      payload: { replyTo: question.id }
    })
    const steer = vi.fn<AgentsAPI['steer']>().mockImplementation(async () => {
      run = { ...run, state: 'running', updatedAt: 3000 }
      applySubagentEvent({ type: 'subagent.event', sessionId, event: reply })
      return { runId, workerId, role, delivery: 'steered', state: run.state, run }
    })
    stubWindowApi({
      agents: {
        listRuns: async () => [run],
        getRunDetail: async () => ({
          run,
          hasHistory: true,
          events: run.state === 'waiting_parent' ? [question] : [question, reply],
          transcript:
            run.state === 'waiting_parent'
              ? []
              : [
                  { kind: 'tool', text: 'MessageParent', toolCallId: 'ask-tool' },
                  { kind: 'instruction', text: 'Use stable.' },
                  { kind: 'text', text: 'Checked.' }
                ]
        }),
        steer
      }
    })
    render(
      <>
        <SubagentsStatusBar
          conversationId={sessionId}
          onOpenAgent={(id) => selectSubagent(sessionId, id)}
          onOpenAgentsTab={vi.fn<() => void>()}
        />
        <AgentsTab sessionId={sessionId} dockWidth={420} />
      </>
    )
    const open = await screen.findByRole('button', { name: '1 agent waiting for reply' })
    await user.click(open)
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))
    expect(await chat.findByText('Which baseline?')).toBeVisible()
    const input = screen.getByRole('textbox', { name: 'Reply to agent' })
    await user.type(input, 'Use stable.{Enter}')
    expect(steer).toHaveBeenCalledWith({
      sessionId,
      runId,
      message: 'Use stable.',
      replyTo: 'ask-1'
    })
    expect(await chat.findByText('Use stable.')).toBeVisible()
    expect(
      screen.queryByRole('button', { name: '1 agent waiting for reply' })
    ).not.toBeInTheDocument()
    run = { ...run, state: 'completed', updatedAt: 4000 }
    act(() => applySubagentEvent({ type: 'subagent.upsert', sessionId, run }))
    await chat.findByText('Checked.')
    expect(chat.getAllByText('Use stable.')).toHaveLength(1)
    expect(chat.getByText('Reply')).toBeVisible()
    expect(chat.getByText('Question for parent')).toBeVisible()
  })

  it('user replies when a worker blocks, then only the current assignment receives it', async () => {
    const user = userEvent.setup()
    const assignmentId = 'second'
    const run = createRun({ runId: 'choice', assignmentId, state: 'waiting_parent' })
    const { runId, sessionId } = run
    const question = createEvent({
      id: 'question-event',
      runId,
      kind: 'progress',
      message: 'Which build?',
      payload: { source: 'MessageParent', kind: 'question', assignmentId, messageId: 'build' }
    })
    const blocked = createEvent({
      ...question,
      id: 'blocked-event',
      payload: { ...question.payload, kind: 'blocked', waitForReply: true }
    })
    const steer = vi.fn<AgentsAPI['steer']>().mockResolvedValue({
      runId,
      workerId: run.workerId,
      role: run.role,
      delivery: 'steered',
      state: 'running'
    })
    stubWindowApi({
      agents: {
        listRuns: async () => [run],
        getRunDetail: async () => ({ run, hasHistory: true, events: [question, blocked] }),
        steer
      }
    })
    render(<AgentsTab sessionId={sessionId} dockWidth={680} />)
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))
    expect(await chat.findByText('Blocked on a decision')).toBeVisible()
    expect(chat.getAllByText('Which build?')).toHaveLength(1)
    act(() =>
      applySubagentEvent({
        type: 'subagent.event',
        sessionId,
        event: {
          ...blocked,
          id: 'previous',
          payload: { ...blocked.payload, assignmentId: 'first', messageId: 'previous' }
        }
      })
    )
    await user.type(screen.getByRole('textbox', { name: 'Reply to agent' }), 'Release{Enter}')
    expect(steer).toHaveBeenCalledWith({
      sessionId,
      runId,
      assignmentId,
      replyTo: 'build',
      message: 'Release'
    })
    expect(await screen.findByText('Reply queued.')).toBeVisible()
  })

  it('user opens a handoff when receipts arrive, then sees the source and delivery state', async () => {
    const assignmentId = 'check'
    const run = createRun({ runId: 'review', assignmentId })
    const { runId, sessionId } = run
    const handoff = createEvent({
      id: 'inbound',
      runId,
      kind: 'progress',
      message: 'The regression starts in the parser.',
      payload: {
        source: 'AgentCoordination',
        kind: 'finding',
        status: 'queued',
        fromKey: 'investigator',
        fromRunId: 'investigation',
        messageId: 'finding',
        references: ['parser.ts:18'],
        assignmentId
      }
    })
    const followUp = createEvent({
      id: 'ask',
      runId,
      kind: 'message_sent',
      message: 'Does this affect old projects?',
      payload: { source: 'parent', intent: 'ask', messageId: 'old-projects', assignmentId }
    })
    stubWindowApi({
      agents: {
        listRuns: async () => [run],
        getRunDetail: async () => ({
          run,
          hasHistory: true,
          events: [handoff, followUp]
        })
      }
    })
    render(<AgentsTab sessionId={sessionId} dockWidth={680} />)
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))
    expect(await chat.findByText('Finding from investigator')).toBeVisible()
    expect(chat.getByText('parser.ts:18')).toBeVisible()
    expect(chat.getByText('Question from parent')).toBeVisible()
    expect(chat.getAllByText('Queued')).toHaveLength(2)
    act(() => {
      for (const target of ['previous', assignmentId]) {
        applySubagentEvent({
          type: 'subagent.event',
          sessionId,
          event: createEvent({
            id: 'receipt-' + target,
            runId,
            kind: 'progress',
            payload: {
              source: 'AgentCoordination',
              status: 'included',
              assignmentId: target,
              messageIds: target === 'previous' ? ['old-projects'] : ['finding']
            }
          })
        })
      }
    })
    expect(chat.getByText('Included in model input')).toBeVisible()
    expect(chat.getByText('Queued')).toBeVisible()
    expect(chat.getAllByText(handoff.message!)).toHaveLength(1)
    act(() =>
      applySubagentEvent({
        type: 'subagent.event',
        sessionId,
        event: createEvent({
          id: 'expiry',
          runId,
          kind: 'progress',
          payload: {
            source: 'AgentCoordination',
            status: 'expired',
            assignmentId,
            messageIds: ['old-projects']
          }
        })
      })
    )
    expect(chat.getByText('Expired')).toBeVisible()
    expect(chat.queryByText('Queued')).not.toBeInTheDocument()
    const timeline = chat.getByLabelText('Agent timeline')
    await userEvent.setup().click(within(timeline).getByText(/^Timeline/))
    expect(await within(timeline).findByText('1 message expired')).toBeVisible()
    expect(within(timeline).getByText('Finding from investigator')).toBeVisible()
  })

  it('user reopens a worker when peers shared evidence, then sees the exchange before its report', async () => {
    const assignmentId = 'archived'
    const run = createRun({ runId: 'archived', state: 'completed', assignmentId, summary: 'Done.' })
    const { runId, sessionId } = run
    const events = [
      createEvent({
        id: 'request',
        runId,
        kind: 'message_sent',
        message: 'Report after verification.',
        payload: { assignmentId, messageId: 'ask', intent: 'ask', followUp: true, source: 'parent' }
      }),
      createEvent({
        id: 'finding',
        runId,
        kind: 'progress',
        message: 'One legacy reader remains.',
        payload: {
          assignmentId,
          messageId: 'found',
          source: 'AgentCoordination',
          kind: 'finding',
          fromKey: 'reader',
          status: 'queued'
        }
      }),
      createEvent({
        id: 'included',
        runId,
        kind: 'progress',
        payload: {
          assignmentId,
          source: 'AgentCoordination',
          status: 'included',
          messageIds: ['ask', 'found']
        }
      }),
      createEvent({
        id: 'answer',
        runId,
        kind: 'progress',
        message: 'Verified compatibility.',
        toolCallId: 'reply',
        payload: {
          assignmentId,
          messageId: 'answer',
          source: 'MessageParent',
          kind: 'finding',
          replyTo: 'ask'
        }
      })
    ]
    stubWindowApi({
      agents: {
        listRuns: async () => [run],
        getRunDetail: async () => ({
          run,
          hasHistory: true,
          events,
          transcript: [
            { kind: 'tool', text: 'MessageParent', toolCallId: 'reply' },
            { kind: 'text', text: 'Done.' }
          ]
        })
      }
    })
    render(<AgentsTab sessionId={sessionId} dockWidth={680} />)
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))
    expect(await chat.findByText('Follow-up to parent')).toBeVisible()
    expect(chat.getByText('Follow-up requested by parent')).toBeVisible()
    expect(chat.getByText('In reply to “Report after verification.”')).toBeVisible()
    expect(chat.getAllByTestId('answer-content').map((item) => item.textContent)).toEqual([
      run.task,
      'Report after verification.',
      'One legacy reader remains.',
      'Verified compatibility.',
      'Done.'
    ])
  })

  it('user redirects a worker when it asks in passing, then can answer separately', async () => {
    const user = userEvent.setup()
    const assignmentId = 'review-windows'
    const run = createRun({ runId: 'working', assignmentId })
    const { runId, sessionId } = run
    const question = createEvent({
      id: 'prompt',
      runId,
      kind: 'progress',
      message: 'Which Windows release?',
      payload: { source: 'MessageParent', kind: 'question', assignmentId, messageId: 'version' }
    })
    const steer = vi.fn<AgentsAPI['steer']>().mockResolvedValue({
      runId,
      workerId: run.workerId,
      role: run.role,
      delivery: 'steered',
      state: 'running'
    })
    stubWindowApi({
      agents: {
        listRuns: async () => [run],
        getRunDetail: async () => ({ run, hasHistory: true, events: [question] }),
        steer
      }
    })
    render(<AgentsTab sessionId={sessionId} dockWidth={680} />)
    await screen.findByText(question.message!)
    await user.type(screen.getByRole('textbox', { name: 'Steer agent' }), 'Skip Linux.{Enter}')
    expect(steer).toHaveBeenNthCalledWith(1, {
      runId,
      sessionId,
      assignmentId,
      message: 'Skip Linux.'
    })
    await user.click(screen.getByRole('button', { name: 'Reply to question' }))
    const input = screen.getByRole('textbox', { name: 'Reply to agent' })
    expect(input).toHaveValue('')
    await user.type(input, 'Windows 11.{Enter}')
    expect(steer).toHaveBeenNthCalledWith(2, {
      runId,
      sessionId,
      assignmentId,
      message: 'Windows 11.',
      replyTo: 'version'
    })
  })

  it('user opens an agent when a decision is needed, then can resume with a follow-up', async () => {
    const user = userEvent.setup()
    const run = createRun({
      runId: 'paused',
      state: 'needs_decision',
      assignmentId: 'initial',
      role: 'coder',
      isolationMode: 'worktree',
      worktree: { state: 'ready_for_merge', mergePolicy: 'manual' }
    })
    const { runId, sessionId, assignmentId } = run
    const resume = vi.fn<AgentsAPI['resume']>().mockResolvedValue({
      runId,
      workerId: run.workerId,
      role: run.role,
      delivery: 'resumed',
      state: 'running'
    })
    stubWindowApi({
      agents: {
        listRuns: async () => [run],
        getRunDetail: async () => ({ run, hasHistory: true, events: [] }),
        resume
      }
    })
    render(
      <>
        <SubagentsStatusBar
          conversationId={sessionId}
          onOpenAgent={(id) => selectSubagent(sessionId, id)}
          onOpenAgentsTab={vi.fn<() => void>()}
        />
        <AgentsTab sessionId={sessionId} dockWidth={420} />
      </>
    )
    await user.click(await screen.findByRole('button', { name: '1 agent needs a decision' }))
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Reply to agent' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '1 worktree ready' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: /Changes/ }))
    expect(screen.getByRole('button', { name: 'Merge worktree' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled()
    const input = await screen.findByRole('textbox', { name: 'Resume agent with follow-up' })
    await waitFor(() => expect(input).toBeEnabled())
    await user.type(input, 'Use stable.{Enter}')
    expect(resume).toHaveBeenCalledWith({
      runId,
      sessionId,
      assignmentId,
      message: 'Use stable.',
      wait: false
    })
  })

  it('user drafts a reply when the parent answers first, then the next question starts empty', async () => {
    const user = userEvent.setup()
    const run = createRun({ runId: 'changing', state: 'waiting_parent' })
    const { runId, sessionId } = run
    const question = createEvent({
      id: 'first',
      runId,
      kind: 'progress',
      message: 'Which build?',
      payload: { source: 'MessageParent', waitForReply: true }
    })
    const steer = vi.fn<AgentsAPI['steer']>()
    stubWindowApi({
      agents: {
        listRuns: async () => [run],
        getRunDetail: async () => ({ run, hasHistory: true, events: [question] }),
        steer
      }
    })
    render(<AgentsTab sessionId={sessionId} dockWidth={680} />)
    await screen.findByText('Which build?')
    const input = screen.getByRole('textbox', { name: 'Reply to agent' })
    await user.type(input, 'Debug')
    act(() =>
      applySubagentEvent({
        type: 'subagent.event',
        sessionId,
        event: createEvent({
          id: 'answer',
          runId,
          kind: 'message_sent',
          message: 'Release',
          payload: { replyTo: question.id }
        })
      })
    )
    expect(input).toBeDisabled()
    act(() =>
      applySubagentEvent({
        type: 'subagent.event',
        sessionId,
        event: { ...question, id: 'next', message: 'Which target?' }
      })
    )
    expect(input).toBeEnabled()
    expect(input).toHaveValue('')
    await user.type(input, '{Enter}')
    expect(steer).not.toHaveBeenCalled()
  })

  it('user reopens a worker when a transcript exists, then chat formatting and thought controls replay without duplicating the report', async () => {
    const user = userEvent.setup()
    const run = createRun({ runId: 'replay', state: 'completed', summary: '**Ready**' })
    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([run]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
          run,
          events: [],
          hasHistory: true,
          transcript: [
            { kind: 'reasoning', text: 'Checking the result' },
            { kind: 'tool', text: 'Read' },
            { kind: 'text', text: '**Ready**' }
          ]
        })
      }
    })
    render(<AgentsTab dockWidth={680} sessionId="session-1" />)
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))
    const activity = within(await chat.findByRole('region', { name: 'Agent activity' }))
    expect(activity.getByText('Read')).toBeVisible()
    expect(activity.queryByText('0L')).not.toBeInTheDocument()
    expect(chat.getAllByText('Ready')).toHaveLength(1)
    const copyButtons = chat.getAllByRole('button', { name: 'Copy message' })
    await user.click(copyButtons[copyButtons.length - 1])
    expect(await navigator.clipboard.readText()).toBe('**Ready**')
    const thought = chat.getByRole('button', { name: 'Thought' })
    await user.click(thought)
    expect(thought).toHaveAttribute('aria-expanded', 'true')
  })

  it('user follows a worker when messages cross a checkpoint, then sees each exchange once in order', async () => {
    let run = createRun({ runId: 'exchange' })
    const { runId, sessionId } = run
    const events = [
      createEvent({
        id: 'update',
        runId,
        kind: 'progress',
        payload: { source: 'MessageParent' },
        toolCallId: 'report-1',
        message: 'Which branch?'
      }),
      createEvent({ id: 'send', runId, kind: 'message_sent', message: 'Use main.' }),
      createEvent({
        id: 'legacy-start',
        runId,
        kind: 'tool_call',
        toolName: 'MessageParent',
        // Providers may reuse a call ID across steps in the same conversation.
        toolCallId: 'report-1',
        payload: { phase: 'start', step: 2 }
      }),
      createEvent({ id: 'legacy-update', runId, kind: 'progress', message: 'Which base?' }),
      createEvent({ id: 'repeat', runId, kind: 'message_sent', message: 'Use main.' })
    ]
    stubWindowApi({
      agents: {
        listRuns: async () => [run],
        getRunDetail: async () => ({
          run,
          events: run.state === 'running' ? [] : events,
          hasHistory: true,
          transcript:
            run.state === 'running'
              ? []
              : [
                  { kind: 'tool', toolCallId: 'report-1', text: 'MessageParent' },
                  { kind: 'instruction', text: 'Use main.' },
                  { kind: 'tool', toolCallId: 'report-1', text: 'MessageParent' },
                  { kind: 'instruction', text: 'Use main.' },
                  { kind: 'text', text: 'Finished.' }
                ]
        })
      }
    })
    render(<AgentsTab dockWidth={680} sessionId={sessionId} />)
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))
    act(() => {
      for (const event of events) applySubagentEvent({ type: 'subagent.event', sessionId, event })
    })
    expect(chat.getAllByText('To parent')).toHaveLength(2)
    expect(chat.getByText('Which branch?')).toBeVisible()
    expect(chat.getAllByText('Use main.')).toHaveLength(2)
    run = { ...run, state: 'completed', updatedAt: 4000 }
    act(() => applySubagentEvent({ type: 'subagent.upsert', sessionId, run }))
    await chat.findByText('Finished.')
    expect(chat.getAllByTestId('answer-content').map((item) => item.textContent)).toEqual([
      run.task,
      'Which branch?',
      'Use main.',
      'Which base?',
      'Use main.',
      'Finished.'
    ])
  })

  it('user watches a resumed worker when a tool fails, then only the current status appears', async () => {
    const run = createRun({
      runId: 'tool-progress',
      error: 'Previous timeout',
      summary: 'Previous summary'
    })
    const tool = createEvent({
      id: 'start',
      runId: run.runId,
      toolCallId: 'write-call',
      toolName: 'Write',
      payload: { phase: 'start', step: 3, input: 'private tool content' }
    })
    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([run]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
          run,
          events: [
            createEvent({
              id: 'previous-tool',
              runId: run.runId,
              toolCallId: 'old-call',
              payload: { phase: 'start', step: 6 }
            }),
            createEvent({
              id: 'resumed',
              runId: run.runId,
              kind: 'state_changed',
              state: 'running'
            }),
            createEvent({
              id: 'thinking',
              runId: run.runId,
              kind: 'progress',
              payload: { phase: 'thinking', step: 3 }
            })
          ],
          hasHistory: true,
          transcript: [{ kind: 'reasoning', text: 'Preparing the change' }]
        })
      }
    })

    render(<AgentsTab dockWidth={680} sessionId="session-1" />)
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))
    expect(screen.queryByText('Previous timeout')).not.toBeInTheDocument()
    expect(chat.queryByText('Previous summary')).not.toBeInTheDocument()
    expect(await chat.findByText('Thinking')).toBeVisible()
    expect(chat.queryByRole('button', { name: 'Thinking' })).not.toBeInTheDocument()
    act(() => {
      applySubagentEvent({ type: 'subagent.event', sessionId: run.sessionId, event: tool })
    })
    expect(chat.queryByText('Thinking')).not.toBeInTheDocument()
    expect(chat.getByText('Write')).toBeVisible()
    expect(chat.getByText('Running')).toBeVisible()
    act(() => {
      applySubagentEvent({
        type: 'subagent.event',
        sessionId: run.sessionId,
        event: { ...tool, id: 'end', payload: { phase: 'end', step: 3, isError: true } }
      })
    })
    expect(chat.getAllByText('Write')).toHaveLength(1)
    expect(chat.getByText('Failed')).toBeVisible()
    expect(chat.queryByText('Running')).not.toBeInTheDocument()
    expect(chat.queryByText('private tool content')).not.toBeInTheDocument()
  })

  it('user reviews partial work when the report differs from the last update, then can inspect retained edits', async () => {
    const user = userEvent.setup()
    const run = createRun({
      runId: 'partial',
      state: 'partial_budget',
      summary: '**Final report**',
      isolationMode: 'worktree',
      role: 'coder',
      worktree: {
        state: 'ready_for_merge',
        mergePolicy: 'manual',
        diffStat: { filesChanged: 1, insertions: 3, deletions: 0, paths: ['src/lib.rs'] }
      }
    })
    run.budget = { ...run.budget, stepsUsed: 6, maxSteps: 5 }
    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([run]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
          run,
          events: [
            createEvent({
              id: 'wrap',
              runId: run.runId,
              kind: 'state_changed',
              state: 'wrapping_up',
              payload: { reason: 'step_limit' }
            })
          ],
          hasHistory: true,
          transcript: [{ kind: 'text', text: 'Interim update' }]
        })
      }
    })

    render(<AgentsTab dockWidth={680} sessionId="session-1" />)
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))
    expect(await chat.findByText('Interim update')).toBeVisible()
    expect(chat.getByText('Final report')).toBeVisible()
    expect(screen.getByText(/5 work steps/)).toHaveTextContent(/report.*tools disabled/)
    expect(screen.getByText(/before quitting Mico/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Review unmerged changes' }))
    expect(screen.getByRole('tab', { name: /Changes/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Manual merge')).toBeVisible()
  })

  it('user reviews a timeout when the worker has no saved history, then the time limit is readable and resuming is disabled', async () => {
    const run = createRun({
      runId: 'timeout',
      state: 'timeout',
      error: 'Timed out after 120000ms.'
    })
    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([run]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
          run,
          events: [],
          hasHistory: false
        })
      }
    })
    render(<AgentsTab dockWidth={680} sessionId="session-1" />)
    expect(await screen.findByText('The agent reached its 2m active time limit.')).toBeVisible()
    expect(screen.getByText('Timed out after 120000ms.')).not.toBeVisible()
    expect(screen.getByRole('button', { name: 'Resume' })).toBeDisabled()
  })

  it('user opens Agents tab when dock is wide versus narrow, then adaptive Split View and Push Mode navigation work', async () => {
    const user = userEvent.setup()
    const explorerRun = createRun({ runId: 'run-1', title: 'Audit router', state: 'running' })
    const plannerRun = createRun({
      runId: 'run-2',
      role: 'planner',
      title: 'Draft plan',
      state: 'completed',
      approvalMode: 'plan',
      summary: 'Plan ready.'
    })

    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([explorerRun, plannerRun]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>(async ({ runId }) => ({
          run: runId === 'run-1' ? explorerRun : plannerRun,
          events: [createEvent({ id: `ev-${runId}`, runId })],
          hasHistory: true
        }))
      }
    })

    const { container, rerender } = render(<AgentsTab dockWidth={680} sessionId="session-1" />)

    const rootSplit = container.querySelector('[data-layout="split"]')
    expect(rootSplit).not.toBeNull()
    expect(await screen.findByRole('tree', { name: 'Subagents' })).toBeVisible()
    // Split view auto-selects the top attention/active worker and renders the right inspector pane.
    expect(await screen.findByText('Inspect module for run-1')).toBeVisible()
    expect(screen.getByRole('group', { name: 'Agent permissions' })).toHaveTextContent(
      'Shared workspace · Read-only · Request'
    )
    await user.type(screen.getByRole('textbox', { name: 'Steer agent' }), 'Check routes')

    // Switch to narrow Push Mode (< 600px): shows list when selection is cleared, then pushes detail with Back button.
    act(() => {
      selectSubagent('session-1', null)
    })
    rerender(<AgentsTab dockWidth={420} sessionId="session-1" />)
    expect(container.querySelector('[data-layout="push"]')).not.toBeNull()
    expect(screen.getByRole('tree', { name: 'Subagents' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: /Draft plan/ }))
    expect(await screen.findByText('Plan ready.')).toBeVisible()
    expect(screen.getByRole('group', { name: 'Agent permissions' })).toHaveTextContent(
      'Shared workspace · Read-only · Plan'
    )
    expect(screen.getByRole('textbox', { name: 'Resume agent with follow-up' })).toHaveValue('')
    const backButton = screen.getByRole('button', { name: 'Back to agents list' })
    expect(backButton).toBeVisible()
    await user.click(backButton)
    expect(screen.getByRole('tree', { name: 'Subagents' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: /Audit router/ }))
    expect(screen.getByRole('textbox', { name: 'Steer agent' })).toHaveValue('Check routes')
  })

  it('user filters attention items and cycles siblings when depth-2 workers exist, then ordering and [ / ] shortcuts switch selection', async () => {
    const user = userEvent.setup()
    const parentRun = createRun({
      runId: 'parent-1',
      role: 'planner',
      title: 'Coordinate edits',
      state: 'running',
      updatedAt: 3_000
    })
    const childApproval = createRun({
      runId: 'child-1',
      parentRunId: 'parent-1',
      delegationDepth: 2,
      role: 'coder',
      title: 'Apply patch',
      state: 'waiting_approval',
      updatedAt: 2_500
    })
    const completedRun = createRun({
      runId: 'done-1',
      role: 'verifier',
      title: 'Verify build',
      state: 'completed',
      updatedAt: 5_000
    })

    stubWindowApi({
      agents: {
        listRuns: vi
          .fn<AgentsAPI['listRuns']>()
          .mockResolvedValue([completedRun, parentRun, childApproval]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>(async ({ runId }) => ({
          run:
            runId === 'parent-1' ? parentRun : runId === 'child-1' ? childApproval : completedRun,
          events: [],
          hasHistory: true
        }))
      }
    })

    render(<AgentsTab dockWidth={680} sessionId="session-1" />)

    const tree = await screen.findByRole('tree', { name: 'Subagents' })
    const items = within(tree).getAllByRole('treeitem')
    // Parent with waiting_approval depth-2 child bubbles ahead of completed run.
    expect(items[0]).toHaveTextContent('Coordinate edits')
    expect(items[1]).toHaveTextContent('Apply patch')
    expect(items[1]).toHaveAttribute('aria-level', '2')
    expect(items[2]).toHaveTextContent('Verify build')

    // Press `]` to move selection from parent-1 to child-1, then verify parent breadcrumb jumps back.
    fireEvent.keyDown(window, { key: ']' })
    expect(await screen.findByText('Inspect module for child-1')).toBeVisible()
    await user.click(screen.getByRole('button', { name: /Parent: Coordinate edits/ }))
    expect(await screen.findByText('Inspect module for parent-1')).toBeVisible()

    // Filter to "Needs attention" shows only child-1.
    await user.click(screen.getByRole('button', { name: /Needs attention/ }))
    const attentionItems = within(screen.getByRole('tree', { name: 'Subagents' })).getAllByRole(
      'treeitem'
    )
    expect(attentionItems).toHaveLength(1)
    expect(attentionItems[0]).toHaveTextContent('Apply patch')
  })

  it('user inspects a running worker when deltas stream, then live output, artifact preview, steer, wrap-up, and cancel work', async () => {
    const user = userEvent.setup()
    const runningWorker = createRun({
      runId: 'run-live',
      title: 'Inspect API',
      state: 'running',
      artifactHandle: '0123456789abcdef01234567'
    })
    const steer = vi.fn<AgentsAPI['steer']>().mockResolvedValue({
      runId: 'run-live',
      workerId: runningWorker.workerId,
      role: 'explorer',
      delivery: 'steered',
      state: 'running'
    })
    const wrapUp = vi.fn<AgentsAPI['wrapUp']>().mockResolvedValue({
      runId: 'run-live',
      workerId: runningWorker.workerId,
      mode: 'wrap_up',
      state: 'wrapping_up'
    })
    const abort = vi.fn<AgentsAPI['abort']>().mockResolvedValue({
      runId: 'run-live',
      workerId: runningWorker.workerId,
      mode: 'abort',
      state: 'aborted'
    })
    const readArtifactPreview = vi.fn<SessionsAPI['readArtifactPreview']>().mockResolvedValue({
      handle: '0123456789abcdef01234567',
      text: 'Full spilled report body from CAS.',
      rawBytes: 12_000,
      truncated: false,
      redactedSecretsCount: 0
    })

    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([runningWorker]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
          run: runningWorker,
          events: [
            createEvent({ id: 'ev-live-1', runId: 'run-live', message: 'Opened contracts' })
          ],
          hasHistory: true
        }),
        steer,
        wrapUp,
        abort
      },
      sessions: {
        readArtifactPreview
      }
    })

    render(<AgentsTab dockWidth={680} sessionId="session-1" />)
    expect(await screen.findByText('Opened contracts')).toBeVisible()

    // Stream live deltas onto the hydrated worker.
    act(() => {
      applySubagentEvent({
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'run-live',
        stream: 'text',
        step: 3,
        delta: 'Streaming live findings now.',
        timestamp: 2_800
      })
    })
    expect(await screen.findByText('Streaming live findings now.')).toBeVisible()

    // Load spilled CAS artifact preview.
    await user.click(screen.getByRole('button', { name: 'Load full output' }))
    expect(await screen.findByText('Full spilled report body from CAS.')).toBeVisible()
    expect(readArtifactPreview).toHaveBeenCalledWith({
      sessionId: 'session-1',
      handle: '0123456789abcdef01234567'
    })

    // Steer the running worker.
    const input = screen.getByRole('textbox', { name: 'Steer agent' })
    await user.type(input, 'Check edge cases{Shift>}{Enter}{/Shift}')
    expect(steer).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    expect(steer).toHaveBeenCalledWith({
      sessionId: 'session-1',
      runId: 'run-live',
      message: 'Check edge cases'
    })

    // Trigger Force Wrap-Up and Cancel.
    await user.click(screen.getByRole('button', { name: 'Force Wrap-Up' }))
    expect(wrapUp).toHaveBeenCalledWith({ sessionId: 'session-1', runId: 'run-live' })

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(abort).toHaveBeenCalledWith({ sessionId: 'session-1', runId: 'run-live' })
  })

  it('user resumes a settled worker and manages worktree diffs when changes are ready, then merge and 2-step discard work', async () => {
    const user = userEvent.setup()
    const coderRun = createRun({
      runId: 'coder-1',
      role: 'coder',
      title: 'Refactor auth',
      state: 'waiting_merge',
      isolationMode: 'worktree',
      summary: 'Updated auth middleware.',
      worktree: {
        state: 'ready_for_merge',
        branchName: 'mico/coder-1',
        ownedPaths: ['src/auth.ts'],
        diffStat: { filesChanged: 1, insertions: 2, deletions: 1, paths: ['src/auth.ts'] },
        mergePolicy: 'manual'
      }
    })
    const diffPayload: AgentsWorktreeDiffResponse = {
      runId: 'coder-1',
      workerId: coderRun.workerId,
      files: [
        { path: 'src/auth.ts', status: 'modified', insertions: 2, deletions: 1, binary: false }
      ],
      diffStat: { filesChanged: 1, insertions: 2, deletions: 1, paths: ['src/auth.ts'] },
      diffText:
        'diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,1 +1,2 @@\n-const ok = false\n+const ok = true\n+export { ok }\n'
    }
    const resume = vi.fn<AgentsAPI['resume']>().mockResolvedValue({
      runId: 'coder-1',
      workerId: coderRun.workerId,
      role: 'coder',
      delivery: 'resumed',
      state: 'waiting_merge',
      run: coderRun
    })
    const mergeWorktree = vi.fn<AgentsAPI['mergeWorktree']>().mockResolvedValue({
      runId: 'coder-1',
      workerId: coderRun.workerId,
      committed: true,
      rolledBack: false,
      stage: 'committed',
      appliedFiles: ['src/auth.ts'],
      run: {
        ...coderRun,
        state: 'merged',
        worktree: { ...coderRun.worktree!, state: 'merged' }
      }
    })
    const discardWorktree = vi.fn<AgentsAPI['discardWorktree']>().mockResolvedValue({
      runId: 'coder-1',
      workerId: coderRun.workerId,
      discarded: true,
      run: {
        ...coderRun,
        state: 'discarded',
        worktree: { ...coderRun.worktree!, state: 'discarded' }
      }
    })

    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([coderRun]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
          run: coderRun,
          events: [],
          hasHistory: true
        }),
        resume,
        worktreeDiff: vi.fn<AgentsAPI['worktreeDiff']>().mockResolvedValue(diffPayload),
        mergeWorktree,
        discardWorktree
      }
    })

    render(<AgentsTab dockWidth={680} sessionId="session-1" />)
    expect(await screen.findByText('Updated auth middleware.')).toBeVisible()

    // Send a follow-up resume message.
    await user.type(
      screen.getByRole('textbox', { name: 'Resume agent with follow-up' }),
      'Add unit tests'
    )
    await user.click(screen.getByRole('button', { name: 'Resume' }))
    expect(resume).toHaveBeenCalledWith({
      sessionId: 'session-1',
      runId: 'coder-1',
      wait: false,
      message: 'Add unit tests'
    })

    // Switch to Changes sub-tab and inspect diff + ownedPaths + 2-step discard cancel + merge.
    await user.click(screen.getByRole('tab', { name: /Changes/ }))
    expect(await screen.findByText('src/auth.ts')).toBeVisible()
    expect(await screen.findByRole('region', { name: 'Git diff for src/auth.ts' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.getByRole('button', { name: 'Confirm discard' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(discardWorktree).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Merge worktree' }))
    await waitFor(() =>
      expect(mergeWorktree).toHaveBeenCalledWith({ sessionId: 'session-1', runId: 'coder-1' })
    )
    expect(await screen.findByText('Verified & merged')).toBeVisible()
  })

  it('user approves a bubbled subagent permission when inspecting a waiting worker, then ToolPermissionCard responds cleanly', async () => {
    const user = userEvent.setup()
    const waitingRun = createRun({
      runId: 'coder-approval',
      role: 'coder',
      title: 'Run migration',
      state: 'waiting_approval',
      pendingApprovalId: '00000000-0000-4000-8000-000000000099'
    })
    const pendingPermission: ToolPermissionData = {
      approvalId: '00000000-0000-4000-8000-000000000099',
      toolCallId: 'tc-sub-1',
      toolName: 'Bash',
      cwd: '/workspace',
      reason: 'Run migration check',
      input: { command: 'pnpm db:check' },
      sourceSubagent: {
        subagentRunId: 'coder-approval',
        workerId: waitingRun.workerId,
        role: 'coder'
      },
      state: 'pending'
    }
    const onRespond = vi.fn<ChatAPI['respondToPermission']>().mockResolvedValue(undefined)

    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([waitingRun]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
          run: waitingRun,
          events: [],
          hasHistory: true
        })
      }
    })

    act(() => {
      syncBubbledSubagentApprovals('session-1', [pendingPermission])
    })

    render(<AgentsTab dockWidth={680} sessionId="session-1" onRespondApproval={onRespond} />)

    const approvalGroup = await screen.findByRole('group', {
      name: 'Pending subagent tool approval'
    })
    expect(within(approvalGroup).getByText('Run migration')).toBeVisible()
    await user.click(within(approvalGroup).getByRole('button', { name: 'Allow once' }))
    expect(onRespond).toHaveBeenCalledWith({
      approvalId: '00000000-0000-4000-8000-000000000099',
      decision: 'allow'
    })
  })

  it('user views the agents tree when workers run, then live action, live duration, active rail, and working dots render without spinners', async () => {
    const runningRun = createRun({
      runId: 'tree-live',
      title: 'Inspect workspace',
      state: 'running',
      updatedAt: Date.now()
    })
    const settledRun = createRun({
      runId: 'tree-done',
      title: 'Finished audit',
      state: 'completed',
      updatedAt: Date.now() - 5_000
    })

    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([runningRun, settledRun]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>(async ({ runId }) => ({
          run: runId === 'tree-live' ? runningRun : settledRun,
          events: [],
          hasHistory: true
        }))
      }
    })

    render(<AgentsTab dockWidth={680} sessionId="session-1" />)

    const tree = await screen.findByRole('tree', { name: 'Subagents' })
    const items = within(tree).getAllByRole('treeitem')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveAttribute('data-active', 'true')
    expect(items[1]).not.toHaveAttribute('data-active')

    act(() => {
      applySubagentEvent({
        type: 'subagent.event',
        sessionId: 'session-1',
        event: createEvent({
          id: 'ev-read-start',
          runId: 'tree-live',
          kind: 'tool_call',
          toolCallId: 'tc-read-1',
          toolName: 'Read',
          message: undefined,
          payload: { phase: 'start', step: 3, target: 'src/index.ts' }
        })
      })
    })

    expect(await within(items[0]).findByText('Reading src/index.ts')).toBeVisible()
    expect(within(items[0]).getByTitle('Active time')).toBeVisible()
    expect(items[0].querySelector('[data-slot="subagent-working-dots"]')).not.toBeNull()
    expect(tree.querySelectorAll('svg[data-slot="spinner"]')).toHaveLength(0)
  })

  it('user inspects a worker transcript when persisted tool metadata and legacy bare tools exist, then rich traces expand without bogus 0L', async () => {
    const user = userEvent.setup()
    const run = createRun({
      runId: 'rich-tools',
      state: 'completed',
      summary: 'Inspected files.'
    })

    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([run]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
          run,
          events: [],
          hasHistory: true,
          transcript: [
            {
              kind: 'tool',
              text: 'Bash',
              toolCallId: 'tc-bash-1',
              toolInput: { command: 'pnpm test:unit' },
              toolOutput: 'All 12 unit tests passed.\n',
              toolDetail: 'pnpm test:unit',
              toolSummary: 'All 12 unit tests passed.',
              durationMs: 420
            },
            {
              kind: 'tool',
              text: 'Read'
            },
            {
              kind: 'text',
              text: 'Inspected files.'
            }
          ]
        })
      }
    })

    render(<AgentsTab dockWidth={680} sessionId="session-1" />)
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))
    const bashToggle = await chat.findByRole('button', { name: /pnpm test:unit/ })
    expect(bashToggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(bashToggle)
    expect(bashToggle).toHaveAttribute('aria-expanded', 'true')
    expect(await chat.findByText(/All 12 unit tests passed\./)).toBeVisible()

    // Legacy bare Read tool renders without bogus 0L line count.
    expect(chat.getByText('Read')).toBeVisible()
    expect(chat.queryByText('0L')).not.toBeInTheDocument()
  })

  it('user watches a worker when a step checkpoint advances early, then tools stay visible and deduplicate', async () => {
    let run = createRun({
      runId: 'anti-flicker',
      state: 'running',
      budget: {
        stepsUsed: 1,
        maxSteps: 6,
        toolCallsUsed: 1,
        maxToolCalls: 16,
        inputTokensUsed: 1_200,
        maxInputTokens: 48_000,
        elapsedMs: 2_000,
        timeoutMs: 120_000
      }
    })
    const secondHydration = Promise.withResolvers<Awaited<ReturnType<AgentsAPI['getRunDetail']>>>()
    const getRunDetail = vi
      .fn<AgentsAPI['getRunDetail']>()
      .mockResolvedValueOnce({
        run,
        events: [],
        transcript: [],
        hasHistory: true
      })
      .mockImplementationOnce(() => secondHydration.promise)

    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([run]),
        getRunDetail
      }
    })

    render(<AgentsTab dockWidth={680} sessionId="session-1" />)
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))
    await waitFor(() => expect(getRunDetail).toHaveBeenCalledTimes(1))

    // Step 2 tool runs and finishes before the checkpoint upsert.
    act(() => {
      applySubagentEvent({
        type: 'subagent.event',
        sessionId: 'session-1',
        event: createEvent({
          id: 'ev-step2-start',
          runId: run.runId,
          kind: 'tool_call',
          toolCallId: 'tc-step-2',
          toolName: 'Bash',
          message: undefined,
          payload: {
            phase: 'start',
            step: 2,
            input: { command: 'echo hello' },
            target: 'echo hello'
          }
        })
      })
      applySubagentEvent({
        type: 'subagent.event',
        sessionId: 'session-1',
        event: createEvent({
          id: 'ev-step2-end',
          runId: run.runId,
          kind: 'tool_call',
          toolCallId: 'tc-step-2',
          toolName: 'Bash',
          message: undefined,
          payload: {
            phase: 'end',
            step: 2,
            input: { command: 'echo hello' },
            target: 'echo hello',
            summary: 'hello'
          }
        })
      })
    })
    const activity = within(await chat.findByRole('region', { name: 'Agent activity' }))
    expect(activity.getByText('echo hello')).toBeVisible()

    // Checkpoint advances stepsUsed to 2 while getRunDetail is still in-flight.
    run = {
      ...run,
      budget: { ...run.budget, stepsUsed: 2 },
      updatedAt: 3_000
    }
    act(() => {
      applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-1', run })
    })
    await waitFor(() => expect(getRunDetail).toHaveBeenCalledTimes(2))
    // Tool stays visible during the hydration gap instead of flickering away.
    expect(activity.getByText('echo hello')).toBeVisible()

    // Once getRunDetail returns the persisted transcript part, it deduplicates cleanly.
    await act(async () => {
      secondHydration.resolve({
        run,
        events: [],
        transcript: [
          {
            kind: 'tool',
            text: 'Bash',
            toolCallId: 'tc-step-2',
            toolInput: { command: 'echo hello' },
            toolOutput: 'hello\n',
            toolDetail: 'echo hello',
            toolSummary: 'hello'
          }
        ],
        hasHistory: true
      })
      await secondHydration.promise
    })

    const hydratedActivity = within(chat.getByTestId('agent-activity-event'))
    expect(hydratedActivity.getAllByText('echo hello')).toHaveLength(1)
    expect(chat.getAllByRole('button', { name: /Bash echo hello/ })).toHaveLength(1)
  })

  it('user watches tool stdout when a worker streams and settles, then output stays inside ToolTrace without flashing blank', async () => {
    let run = createRun({
      runId: 'tool-stream',
      state: 'running',
      updatedAt: 2_000
    })
    const settledHydration = Promise.withResolvers<Awaited<ReturnType<AgentsAPI['getRunDetail']>>>()
    const getRunDetail = vi
      .fn<AgentsAPI['getRunDetail']>()
      .mockResolvedValueOnce({
        run,
        events: [],
        transcript: [],
        hasHistory: true
      })
      .mockImplementationOnce(() => settledHydration.promise)

    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([run]),
        getRunDetail
      }
    })

    const { container } = render(<AgentsTab dockWidth={680} sessionId="session-1" />)
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))
    await waitFor(() => expect(getRunDetail).toHaveBeenCalledTimes(1))

    act(() => {
      applySubagentEvent({
        type: 'subagent.event',
        sessionId: 'session-1',
        event: createEvent({
          id: 'ev-bash-start',
          runId: run.runId,
          kind: 'tool_call',
          toolCallId: 'tc-bash-stream',
          toolName: 'Bash',
          message: undefined,
          timestamp: 2_100,
          payload: { phase: 'start', step: 3, input: { command: 'pnpm test' } }
        })
      })
      applySubagentEvent({
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: run.runId,
        toolCallId: 'tc-bash-stream',
        stream: 'stdout',
        step: 3,
        delta: 'PASS suite-1\n',
        timestamp: 2_200
      })
    })

    const activity = within(await chat.findByRole('region', { name: 'Agent activity' }))
    expect(await activity.findByText('PASS suite-1')).toBeVisible()
    // No orphaned bottom <pre> terminal dump outside ToolTrace when output is tool-scoped.
    expect(container.querySelectorAll('pre.bg-code-body')).toHaveLength(0)

    // Stream live report text, then settle before final getRunDetail returns.
    act(() => {
      applySubagentEvent({
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: run.runId,
        stream: 'text',
        step: 3,
        delta: 'Full streamed findings without flash.',
        timestamp: 2_300
      })
    })
    expect(await chat.findByText('Full streamed findings without flash.')).toBeVisible()

    run = { ...run, state: 'completed', summary: undefined, updatedAt: 2_500 }
    act(() => {
      applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-1', run })
    })
    // Settled deltas fallback stays visible until final transcript hydrates.
    expect(chat.getByText('Full streamed findings without flash.')).toBeVisible()

    await act(async () => {
      settledHydration.resolve({
        run,
        events: [],
        transcript: [{ kind: 'text', text: 'Full streamed findings without flash.' }],
        hasHistory: true
      })
      await settledHydration.promise
    })
    expect(chat.getAllByText('Full streamed findings without flash.')).toHaveLength(1)
  })

  it('user watches a worker when preparing worktree, compacting context, and retrying occur, then phase-aware pending labels appear', async () => {
    let run = createRun({
      runId: 'phase-labels',
      state: 'queued',
      updatedAt: 2_000
    })

    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([run]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>(async () => ({
          run,
          events: [],
          transcript: [],
          hasHistory: true
        }))
      }
    })

    render(<AgentsTab dockWidth={680} sessionId="session-1" />)
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))

    act(() => {
      applySubagentEvent({
        type: 'subagent.event',
        sessionId: 'session-1',
        event: createEvent({
          id: 'ev-worktree',
          runId: run.runId,
          kind: 'progress',
          toolName: undefined,
          message: undefined,
          timestamp: 2_100,
          payload: { phase: 'preparing_worktree' }
        })
      })
    })
    expect(await chat.findByText('Preparing isolated worktree')).toBeVisible()

    run = { ...run, state: 'running', updatedAt: 2_200 }
    act(() => {
      applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-1', run })
      applySubagentEvent({
        type: 'subagent.event',
        sessionId: 'session-1',
        event: createEvent({
          id: 'ev-compact',
          runId: run.runId,
          kind: 'progress',
          toolName: undefined,
          message: undefined,
          timestamp: 2_300,
          payload: { phase: 'compacting' }
        })
      })
    })
    expect(await chat.findByText('Compacting context')).toBeVisible()

    act(() => {
      applySubagentEvent({
        type: 'subagent.event',
        sessionId: 'session-1',
        event: createEvent({
          id: 'ev-retry',
          runId: run.runId,
          kind: 'progress',
          toolName: undefined,
          message: undefined,
          timestamp: 2_400,
          payload: { phase: 'retrying', attempt: 2, maxAttempts: 3, retryDelayMs: 1_500 }
        })
      })
    })
    expect(await chat.findByText('Retrying (2/3)')).toBeVisible()
  })

  it('user clicks Back in narrow Push Mode when returning from the inspector, then keyboard focus returns to the previously inspected tree item', async () => {
    const user = userEvent.setup()
    const firstRun = createRun({ runId: 'push-1', title: 'First worker', state: 'running' })
    const secondRun = createRun({ runId: 'push-2', title: 'Second worker', state: 'completed' })

    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([firstRun, secondRun]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>(async ({ runId }) => ({
          run: runId === 'push-1' ? firstRun : secondRun,
          events: [],
          hasHistory: true
        }))
      }
    })

    render(<AgentsTab dockWidth={420} sessionId="session-1" />)
    await user.click(await screen.findByRole('button', { name: /Second worker/ }))
    await user.click(await screen.findByRole('button', { name: 'Back to agents list' }))

    await waitFor(() => {
      const returnedButton = screen.getByRole('button', { name: /Second worker/ })
      expect(returnedButton).toHaveFocus()
    })
  })

  it('user inspects a streaming worker when siblings exist, then sibling tree rows do not rerender on deltas', async () => {
    const selected = createRun({
      runId: 'stream-sel',
      title: 'Selected streamer',
      state: 'running'
    })
    let siblingTitleReads = 0
    const rawSibling = createRun({
      runId: 'stream-sib',
      title: 'Quiet sibling',
      state: 'running',
      updatedAt: 900
    })
    const trackedSibling = {
      ...rawSibling,
      get title() {
        siblingTitleReads += 1
        return 'Quiet sibling'
      }
    }

    stubWindowApi({
      agents: {
        listRuns: vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([selected, trackedSibling]),
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>(async ({ runId }) => ({
          run: runId === selected.runId ? selected : trackedSibling,
          events: [],
          transcript: [],
          hasHistory: true
        }))
      }
    })

    render(<AgentsTab dockWidth={680} sessionId="session-1" />)
    expect(await screen.findByRole('button', { name: /Quiet sibling/ })).toBeVisible()
    const chat = within(await screen.findByRole('region', { name: 'Agent conversation' }))

    // First delta flips hasLiveText from false -> true; subsequent deltas stay strictly inside AgentsConversation.
    act(() => {
      applySubagentEvent({
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: selected.runId,
        stream: 'text',
        step: 1,
        delta: 'Start ',
        timestamp: 2_000
      })
    })
    expect(await chat.findByText(/Start/)).toBeVisible()
    const readsBeforeBurst = siblingTitleReads

    act(() => {
      for (let i = 1; i <= 25; i += 1) {
        applySubagentEvent({
          type: 'subagent.delta',
          sessionId: 'session-1',
          subagentRunId: selected.runId,
          stream: 'text',
          step: 1,
          delta: `chunk-${i} `,
          timestamp: 2_000 + i
        })
      }
    })

    expect(await chat.findByText(/chunk-25/)).toBeVisible()
    expect(siblingTitleReads).toBe(readsBeforeBurst)
  })
})
