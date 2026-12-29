import type { SubagentEventRecord, SubagentRunRecord, ToolPermissionData } from '@mico/protocol'
import { stubWindowApi } from '@renderer/test/window-api'
import type { AgentsAPI } from '@shared/ipc/contracts'
import type { AgentsWorktreeDiffResponse, SubagentIpcEvent } from '@shared/ipc/schemas/agents'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  abortSubagent,
  applySubagentEvent,
  discardSubagentWorktree,
  EMPTY_SUBAGENT_LIVE_ACTIVITY,
  flushSubagentDeltaNotifications,
  getSelectedSubagentId,
  getSessionActiveSubagents,
  getSessionBubbledApprovals,
  getSessionSubagentTree,
  getSubagentDetail,
  getSubagentLiveActivity,
  getSubagentRun,
  getSubagentTailPreview,
  hydrateSubagentDetail,
  isRunActive,
  loadSessionSubagents,
  loadSubagentWorktreeDiff,
  MAX_HYDRATED_DETAILS,
  MAX_LIVE_TOOL_OUTPUT_ENTRIES,
  MAX_TOOL_DELTA_STREAM_CHARS,
  mergeSubagentWorktree,
  resetSubagentStoreForTests,
  resumeSubagent,
  selectSubagent,
  steerSubagent,
  syncBubbledSubagentApprovals,
  useSelectedSubagentId,
  useSessionActiveSubagents,
  useSessionSubagentSummary,
  useSessionSubagentTree,
  useSubagentAwaitingApprovalSessionIds,
  useSubagentByToolCall,
  useSubagentDeltas,
  useSubagentDetail,
  useSubagentDetailMeta,
  useSubagentEventSync,
  useSubagentEvents,
  useSubagentLiveActivity,
  useSubagentRunsByIds,
  useSubagentsByToolCall,
  useSubagentTailPreview,
  useSubagentThinking,
  wrapUpSubagent
} from './subagent-store'

function createRun(overrides: Partial<SubagentRunRecord> & { runId: string }): SubagentRunRecord {
  const { runId, ...rest } = overrides
  return {
    runId,
    sessionId: 'session-1',
    workerId: `worker-${runId}`,
    role: 'explorer',
    title: `Task ${runId}`,
    task: `Investigate ${runId}`,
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
      inputTokensUsed: 1_200,
      maxInputTokens: 48_000,
      elapsedMs: 1_500,
      timeoutMs: 120_000
    },
    usage: {
      inputTokens: 1_200,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 300,
      reasoningTokens: 0,
      totalTokens: 1_500,
      stepsWithUsage: 1
    },
    createdAt: 1_000,
    updatedAt: 2_000,
    ...rest
  }
}

function createEventRecord(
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
    message: 'Read src/app.ts',
    timestamp: 2_100,
    ...rest
  }
}

describe('subagent-store', () => {
  beforeEach(() => {
    resetSubagentStoreForTests()
  })

  afterEach(() => {
    resetSubagentStoreForTests()
  })

  it('user receives a terminal update when an old checkpoint is loading, then both readers see the final reply and events', async () => {
    const run = createRun({ runId: 'race' })
    const done = { ...run, state: 'completed' as const, updatedAt: 3_000 }
    const pending = Promise.withResolvers<Awaited<ReturnType<AgentsAPI['getRunDetail']>>>()
    const finalEvent = createEventRecord({ id: 'done', runId: run.runId })
    const getRunDetail = vi
      .fn<AgentsAPI['getRunDetail']>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({
        run: done,
        events: [finalEvent],
        hasHistory: true,
        transcript: [{ kind: 'text', text: 'Final result' }]
      })
    stubWindowApi({ agents: { getRunDetail } })
    applySubagentEvent({ type: 'subagent.upsert', sessionId: run.sessionId, run })
    const first = hydrateSubagentDetail(run.sessionId, run.runId)
    applySubagentEvent({ type: 'subagent.upsert', sessionId: run.sessionId, run: done })
    const second = hydrateSubagentDetail(run.sessionId, run.runId, { force: true })
    pending.resolve({
      run,
      events: [],
      hasHistory: true,
      transcript: [{ kind: 'text', text: 'Old' }]
    })
    expect(await first).toEqual(await second)
    expect(getRunDetail).toHaveBeenCalledTimes(2)
    expect(getSubagentDetail(run.sessionId, run.runId)).toMatchObject({
      run: done,
      events: [finalEvent],
      transcript: [{ kind: 'text', text: 'Final result' }]
    })
  })

  it('user opens a worker when tools start, then early output and tools survive replay', async () => {
    const run = createRun({ runId: 'busy' })
    const { runId, sessionId } = run
    const pending = Promise.withResolvers<Awaited<ReturnType<AgentsAPI['getRunDetail']>>>()
    stubWindowApi({ agents: { getRunDetail: () => pending.promise } })
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run })
    const thinking = createEventRecord({
      id: 'thinking',
      kind: 'progress',
      payload: { phase: 'thinking', step: 2 },
      runId
    })
    applySubagentEvent({ type: 'subagent.event', sessionId, event: thinking })
    expect(getSubagentDetail(sessionId, runId)?.thinking).toBe(true)
    applySubagentEvent({
      type: 'subagent.delta',
      stream: 'output',
      sessionId,
      subagentRunId: runId,
      step: 1,
      delta: 'Checking',
      timestamp: 2_200
    })
    expect(getSubagentDetail(sessionId, runId)?.thinking).toBe(false)
    const hydration = hydrateSubagentDetail(sessionId, runId)
    const tool = createEventRecord({ id: 'read', runId, timestamp: 2_300 })
    applySubagentEvent({ type: 'subagent.event', sessionId, event: tool })
    pending.resolve({ run, events: [thinking], hasHistory: false })
    expect(await hydration).toMatchObject({
      events: [thinking, tool],
      deltas: { output: 'Checking' },
      thinking: false
    })
  })

  it('user resumes when a worker times out, then the new reply starts cleanly', () => {
    const run = createRun({ runId: 'retry' })
    const sessionId = run.sessionId
    const delta = {
      type: 'subagent.delta',
      sessionId,
      subagentRunId: run.runId,
      stream: 'output',
      step: 0,
      delta: 'Interrupted',
      timestamp: 2_100
    } as const
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run })
    applySubagentEvent(delta)
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run: { ...run, state: 'timeout' } })
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run })
    applySubagentEvent({ ...delta, timestamp: 2_200, delta: 'New answer' })
    expect(getSubagentDetail(sessionId, run.runId)?.deltas.output).toBe('New answer')
  })

  it('user refreshes when runs change, then late results preserve live updates', async () => {
    const first = createRun({ runId: 'first' })
    const second = createRun({ runId: 'second' })
    const removed = createRun({ runId: 'removed' })
    const { sessionId } = first
    const pending = Promise.withResolvers<Awaited<ReturnType<AgentsAPI['listRuns']>>>()
    stubWindowApi({ agents: { listRuns: () => pending.promise } })
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run: first })
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run: removed })
    const loading = loadSessionSubagents(sessionId)
    const done = { ...first, state: 'completed' as const, updatedAt: 3_000 }
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run: done })
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run: second })
    applySubagentEvent({ type: 'subagent.removed', sessionId, subagentRunId: removed.runId })
    pending.resolve([first, removed])
    expect(await loading).toEqual([done, second])
    expect(getSubagentRun(sessionId, first.runId)?.state).toBe('completed')
    expect(getSubagentRun(sessionId, second.runId)).toEqual(second)
    expect(getSubagentRun(sessionId, removed.runId)).toBeNull()
  })

  it('user reads a checkpoint when streaming overlaps replay, then only the already displayed output is cleared', async () => {
    const run = createRun({ runId: 'stream' })
    const getRunDetail = vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
      run,
      events: [],
      hasHistory: true,
      transcript: [{ kind: 'text', text: 'Result' }]
    })
    stubWindowApi({ agents: { getRunDetail } })
    const delta = {
      type: 'subagent.delta',
      stream: 'output',
      sessionId: run.sessionId,
      subagentRunId: run.runId,
      step: 1,
      delta: 'Result',
      timestamp: 1_900
    } as const
    const first = hydrateSubagentDetail(run.sessionId, run.runId)
    applySubagentEvent(delta)
    expect((await first)?.deltas.output).toBe('')
    const next = hydrateSubagentDetail(run.sessionId, run.runId, { force: true })
    applySubagentEvent({ ...delta, timestamp: 2_100 })
    expect((await next)?.deltas.output).toBe('Result')
  })

  it('user streams coalesced subagent events when a worker runs, then summary avoids rerendering on text deltas', async () => {
    let emitEvent: ((event: SubagentIpcEvent) => void) | null = null
    const onEvent = vi.fn<AgentsAPI['onEvent']>((listener) => {
      emitEvent = listener
      return () => {
        emitEvent = null
      }
    })
    const getRunDetail = vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
      run: createRun({ runId: 'run-1', parentToolCallId: 'tc-1' }),
      events: [createEventRecord({ id: 'ev-1', runId: 'run-1' })],
      hasHistory: true
    })
    stubWindowApi({ agents: { onEvent, getRunDetail } })

    let summaryRenders = 0
    const { result } = renderHook(() => {
      useSubagentEventSync()
      summaryRenders += 1
      const summary = useSessionSubagentSummary('session-1')
      const byToolCall = useSubagentByToolCall('session-1', 'tc-1')
      return { summary, byToolCall }
    })
    const detailHook = renderHook(() => useSubagentDetail('session-1', 'run-1'))

    await act(async () => {
      emitEvent?.({
        type: 'subagent.upsert',
        sessionId: 'session-1',
        run: createRun({ runId: 'run-1', parentToolCallId: 'tc-1', state: 'running' })
      })
    })
    expect(result.current.summary.runningCount).toBe(1)
    expect(result.current.byToolCall?.runId).toBe('run-1')

    await act(async () => {
      await hydrateSubagentDetail('session-1', 'run-1')
    })
    const rendersBeforeDeltas = summaryRenders

    await act(async () => {
      emitEvent?.({
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'run-1',
        stream: 'text',
        step: 2,
        delta: 'Hello ',
        timestamp: 2_500
      })
      emitEvent?.({
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'run-1',
        stream: 'text',
        step: 2,
        delta: 'world',
        timestamp: 2_600
      })
      emitEvent?.({
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'run-1',
        stream: 'reasoning',
        step: 2,
        delta: 'Checking imports',
        timestamp: 2_650
      })
      emitEvent?.({
        type: 'subagent.event',
        sessionId: 'session-1',
        event: createEventRecord({ id: 'ev-2', runId: 'run-1', message: 'Searched files' })
      })
    })

    expect(summaryRenders).toBe(rendersBeforeDeltas)
    expect(detailHook.result.current?.deltas.text).toBe('Hello world')
    expect(detailHook.result.current?.deltas.reasoning).toBe('Checking imports')
    expect(detailHook.result.current?.events).toHaveLength(2)
  })

  it('user hydrates more than 24 subagent workers when browsing history, then LRU evicts oldest unselected details', async () => {
    const getRunDetail = vi.fn<AgentsAPI['getRunDetail']>(async ({ runId }) => ({
      run: createRun({ runId, state: 'completed' }),
      events: [],
      hasHistory: true
    }))
    stubWindowApi({ agents: { getRunDetail } })

    // Select run-0 so LRU protects the actively inspected worker from eviction.
    selectSubagent('session-1', 'run-0')
    for (let index = 0; index < MAX_HYDRATED_DETAILS + 2; index += 1) {
      await hydrateSubagentDetail('session-1', `run-${index}`)
    }

    expect(getSubagentDetail('session-1', 'run-0')).not.toBeNull()
    expect(getSubagentDetail('session-1', 'run-1')).toBeNull()
    expect(getSubagentDetail('session-1', 'run-2')).toBeNull()
    expect(getSubagentDetail('session-1', `run-${MAX_HYDRATED_DETAILS + 1}`)).not.toBeNull()
  })

  it('user views subagents across lifecycle states when nested depth-2 workers exist, then tree triages by attention priority', () => {
    const { result } = renderHook(() => ({
      tree: useSessionSubagentTree('session-1'),
      summary: useSessionSubagentSummary('session-1')
    }))

    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session-1',
        run: createRun({ runId: 'question', state: 'waiting_parent', updatedAt: 10_000 })
      })
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session-1',
        run: createRun({ runId: 'completed-1', state: 'completed', updatedAt: 9_000 })
      })
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session-1',
        run: createRun({ runId: 'failed-1', state: 'partial_budget', updatedAt: 8_000 })
      })
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session-1',
        run: createRun({
          runId: 'merge-1',
          role: 'coder',
          state: 'waiting_merge',
          isolationMode: 'worktree',
          worktree: { state: 'ready_for_merge', mergePolicy: 'manual' },
          updatedAt: 7_000
        })
      })
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session-1',
        run: createRun({ runId: 'parent-1', role: 'planner', state: 'running', updatedAt: 6_000 })
      })
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session-1',
        run: createRun({
          runId: 'child-approval',
          parentRunId: 'parent-1',
          delegationDepth: 2,
          role: 'coder',
          state: 'waiting_approval',
          pendingApprovalId: 'appr-1',
          updatedAt: 5_000
        })
      })
    })

    // parent-1 bubbles to top because its depth-2 child needs approval!
    expect(result.current.tree.map((node) => node.run.runId)).toEqual([
      'parent-1',
      'question',
      'merge-1',
      'failed-1',
      'completed-1'
    ])
    expect(result.current.tree[0].children).toHaveLength(1)
    expect(result.current.tree[0].children[0].run.runId).toBe('child-approval')
    expect(result.current.tree[0].children[0].depth).toBe(1)

    expect(result.current.summary).toEqual({
      totalCount: 6,
      queuedCount: 0,
      firstQueuedRunId: null,
      runningCount: 1,
      wrappingUpCount: 0,
      waitingApprovalCount: 1,
      waitingParentCount: 1,
      firstWaitingParentRunId: 'question',
      needsDecisionCount: 0,
      firstDecisionRunId: null,
      failedOrPartialCount: 1,
      waitingMergeCount: 1,
      mergeConflictCount: 0,
      firstConflictRunId: null,
      firstMergeRunId: 'merge-1',
      firstReviewRunId: 'failed-1',
      firstAttentionRunId: 'child-approval'
    })
  })

  it('user reopens chat when a worker needs a reply, then sees the active question without an approval', async () => {
    const run = createRun({ runId: 'question', state: 'waiting_parent' })
    const { runId, sessionId } = run
    const event = createEventRecord({
      id: 'ask',
      runId,
      kind: 'progress',
      message: 'Which source?',
      payload: { source: 'MessageParent', waitForReply: true }
    })
    const getRunDetail = vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
      run,
      events: [event],
      hasHistory: true
    })
    stubWindowApi({
      agents: { listRuns: async () => [run, createRun({ runId: 'working' })], getRunDetail }
    })
    const { result } = renderHook(() => useSessionSubagentSummary(sessionId))
    await act(async () => {
      await loadSessionSubagents(sessionId)
      await loadSessionSubagents(sessionId)
    })
    expect(isRunActive(run.state)).toBe(true)
    expect(getSubagentDetail(sessionId, runId)?.events).toEqual([event])
    expect(getRunDetail).toHaveBeenCalledTimes(1)
    expect(getSessionBubbledApprovals(sessionId)).toHaveLength(0)
    expect(result.current.firstAttentionRunId).toBe(runId)
    act(() =>
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId,
        run: { ...run, state: 'running', updatedAt: 3_000 }
      })
    )
    expect(result.current).toMatchObject({
      runningCount: 2,
      waitingParentCount: 0,
      firstWaitingParentRunId: null,
      firstAttentionRunId: null
    })
  })

  it('user reviews a patch when work resumes, then only the new diff remains', async () => {
    const run = createRun({
      runId: 'patch',
      state: 'waiting_merge',
      isolationMode: 'worktree',
      worktree: { state: 'ready_for_merge', mergePolicy: 'manual' }
    })
    const { sessionId, runId } = run
    const original: AgentsWorktreeDiffResponse = {
      runId,
      workerId: run.workerId,
      files: [],
      diffStat: { filesChanged: 1, insertions: 1, deletions: 0, paths: ['a.ts'] },
      diffText: '+First'
    }
    const pending = Promise.withResolvers<AgentsWorktreeDiffResponse>()
    const worktreeDiff = vi
      .fn<AgentsAPI['worktreeDiff']>()
      .mockResolvedValueOnce(original)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...original, diffText: '+Revised' })
    stubWindowApi({ agents: { worktreeDiff } })
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run })
    await loadSubagentWorktreeDiff(sessionId, runId)
    const late = loadSubagentWorktreeDiff(sessionId, runId, 'a.ts')
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run: { ...run, state: 'running' } })
    expect(getSubagentDetail(sessionId, runId)?.worktreeDiff).toBeNull()
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run })
    await loadSubagentWorktreeDiff(sessionId, runId)
    pending.resolve(original)
    expect(await late).toBeNull()
    expect(getSubagentDetail(sessionId, runId)?.worktreeDiff?.diffText).toBe('+Revised')
  })

  it('user executes steer, wrap-up, abort, resume, diff, merge, and discard actions when managing workers, then store reconciles results', async () => {
    const baseRun = createRun({
      runId: 'coder-1',
      role: 'coder',
      isolationMode: 'worktree',
      state: 'running',
      worktree: { state: 'active', branchName: 'mico/coder-1', mergePolicy: 'manual' }
    })
    const sampleDiff: AgentsWorktreeDiffResponse = {
      runId: 'coder-1',
      workerId: baseRun.workerId,
      files: [{ path: 'src/a.ts', status: 'modified', insertions: 2, deletions: 1, binary: false }],
      diffStat: { filesChanged: 1, insertions: 2, deletions: 1, paths: ['src/a.ts'] },
      diffText: 'diff --git a/src/a.ts b/src/a.ts\n@@ -1,1 +1,2 @@\n-a\n+a\n+b\n'
    }

    const listRuns = vi.fn<AgentsAPI['listRuns']>().mockResolvedValue([baseRun])
    const steer = vi.fn<AgentsAPI['steer']>().mockResolvedValue({
      runId: 'coder-1',
      workerId: baseRun.workerId,
      role: 'coder',
      delivery: 'steered',
      state: 'running',
      run: { ...baseRun, updatedAt: 3_000 }
    })
    const wrapUp = vi.fn<AgentsAPI['wrapUp']>().mockResolvedValue({
      runId: 'coder-1',
      workerId: baseRun.workerId,
      mode: 'wrap_up',
      state: 'wrapping_up'
    })
    const abort = vi.fn<AgentsAPI['abort']>().mockResolvedValue({
      runId: 'coder-1',
      workerId: baseRun.workerId,
      mode: 'abort',
      state: 'aborted'
    })
    const resume = vi.fn<AgentsAPI['resume']>().mockResolvedValue({
      runId: 'coder-1',
      workerId: baseRun.workerId,
      role: 'coder',
      delivery: 'resumed',
      state: 'waiting_merge',
      run: {
        ...baseRun,
        state: 'waiting_merge',
        worktree: { state: 'ready_for_merge', branchName: 'mico/coder-1', mergePolicy: 'manual' }
      }
    })
    const worktreeDiff = vi.fn<AgentsAPI['worktreeDiff']>().mockResolvedValue(sampleDiff)
    const mergeWorktree = vi.fn<AgentsAPI['mergeWorktree']>().mockResolvedValue({
      runId: 'coder-1',
      workerId: baseRun.workerId,
      committed: true,
      rolledBack: false,
      stage: 'committed',
      appliedFiles: ['src/a.ts'],
      run: {
        ...baseRun,
        state: 'merged',
        worktree: { state: 'merged', branchName: 'mico/coder-1', mergePolicy: 'manual' }
      }
    })
    const discardWorktree = vi.fn<AgentsAPI['discardWorktree']>().mockResolvedValue({
      runId: 'coder-1',
      workerId: baseRun.workerId,
      discarded: true,
      run: {
        ...baseRun,
        state: 'discarded',
        worktree: { state: 'discarded', branchName: 'mico/coder-1', mergePolicy: 'manual' }
      }
    })

    stubWindowApi({
      agents: {
        listRuns,
        steer,
        wrapUp,
        abort,
        resume,
        worktreeDiff,
        mergeWorktree,
        discardWorktree
      }
    })

    const runs = await loadSessionSubagents('session-1')
    expect(runs).toHaveLength(1)

    await steerSubagent('session-1', 'coder-1', 'Focus on tests')
    expect(steer).toHaveBeenCalledWith({
      sessionId: 'session-1',
      runId: 'coder-1',
      message: 'Focus on tests'
    })

    await wrapUpSubagent('session-1', 'coder-1')
    expect(wrapUp).toHaveBeenCalledWith({ sessionId: 'session-1', runId: 'coder-1' })

    await abortSubagent('session-1', 'coder-1')
    expect(abort).toHaveBeenCalledWith({ sessionId: 'session-1', runId: 'coder-1' })

    await resumeSubagent('session-1', 'coder-1', 'Finish implementing')
    expect(resume).toHaveBeenCalledWith({
      sessionId: 'session-1',
      runId: 'coder-1',
      wait: false,
      message: 'Finish implementing'
    })

    const loadedDiff = await loadSubagentWorktreeDiff('session-1', 'coder-1')
    expect(loadedDiff?.files).toHaveLength(1)
    expect(getSubagentDetail('session-1', 'coder-1')?.worktreeDiff?.files[0].path).toBe('src/a.ts')

    const merged = await mergeSubagentWorktree('session-1', 'coder-1')
    expect(merged.committed).toBe(true)

    const discarded = await discardSubagentWorktree('session-1', 'coder-1', 'Superseded')
    expect(discarded.discarded).toBe(true)
    expect(getSubagentDetail('session-1', 'coder-1')?.worktreeDiff).toBeNull()
  })

  it('user receives background subagent approvals and removals when sessions update, then awaiting IDs and selection stay accurate', () => {
    const approvalIdsHook = renderHook(() => useSubagentAwaitingApprovalSessionIds())
    const selectedHook = renderHook(() => useSelectedSubagentId('bg-session'))

    const pendingPermission: ToolPermissionData = {
      approvalId: 'appr-bg-1',
      toolCallId: 'tc-bg-1',
      toolName: 'Bash',
      cwd: '/workspace',
      reason: 'Run tests',
      input: { command: 'pnpm test' },
      sourceSubagent: { subagentRunId: 'bg-run-1', workerId: 'worker-bg-1', role: 'coder' },
      state: 'pending'
    }

    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'bg-session',
        run: createRun({
          runId: 'bg-run-1',
          sessionId: 'bg-session',
          state: 'waiting_approval',
          pendingApprovalId: 'appr-bg-1'
        })
      })
      syncBubbledSubagentApprovals('bg-session', [pendingPermission])
      selectSubagent('bg-session', 'bg-run-1')
    })

    expect(approvalIdsHook.result.current.has('bg-session')).toBe(true)
    expect(getSessionBubbledApprovals('bg-session')[0]?.permission?.approvalId).toBe('appr-bg-1')
    expect(selectedHook.result.current).toBe('bg-run-1')

    act(() => {
      syncBubbledSubagentApprovals('bg-session', [])
      applySubagentEvent({
        type: 'subagent.removed',
        sessionId: 'bg-session',
        subagentRunId: 'bg-run-1'
      })
    })

    expect(approvalIdsHook.result.current.has('bg-session')).toBe(false)
    expect(getSelectedSubagentId('bg-session')).toBeNull()
    expect(selectedHook.result.current).toBeNull()
  })

  it('user updates one subagent when sibling tool calls and granular subscribers exist, then unrelated hooks avoid rerendering', () => {
    const runA = createRun({ runId: 'run-a', parentToolCallId: 'tc-a' })
    const runB = createRun({ runId: 'run-b', parentToolCallId: 'tc-b' })
    const runC = createRun({ runId: 'run-c', parentToolCallId: 'tc-c' })

    act(() => {
      applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-1', run: runA })
      applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-1', run: runB })
      applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-1', run: runC })
      applySubagentEvent({
        type: 'subagent.event',
        sessionId: 'session-1',
        event: createEventRecord({
          id: 'ev-think',
          runId: 'run-a',
          kind: 'progress',
          payload: { phase: 'thinking', step: 1 }
        })
      })
    })

    let tcBRenders = 0
    let eventsRenders = 0
    let thinkingRenders = 0
    let runsByIdsRenders = 0

    const tcBHook = renderHook(() => {
      tcBRenders += 1
      return useSubagentsByToolCall('session-1', 'tc-b')
    })
    const eventsHook = renderHook(() => {
      eventsRenders += 1
      return useSubagentEvents('session-1', 'run-a')
    })
    const thinkingHook = renderHook(() => {
      thinkingRenders += 1
      return useSubagentThinking('session-1', 'run-a')
    })
    const runsByIdsHook = renderHook(() => {
      runsByIdsRenders += 1
      return useSubagentRunsByIds('session-1', ['run-a', 'run-b'])
    })

    const prevTcBRuns = tcBHook.result.current
    const prevRunsMap = runsByIdsHook.result.current
    expect(thinkingHook.result.current).toBe(true)
    expect(prevRunsMap.size).toBe(2)

    // Updating run-c must NOT rerender tc-b or runsByIds(['run-a', 'run-b']).
    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session-1',
        run: { ...runC, updatedAt: 3_000 }
      })
    })
    expect(tcBHook.result.current).toBe(prevTcBRuns)
    expect(tcBRenders).toBe(1)
    expect(runsByIdsHook.result.current).toBe(prevRunsMap)
    expect(runsByIdsRenders).toBe(1)

    // First delta flips thinking true -> false, but never notifies useSubagentEvents.
    act(() => {
      applySubagentEvent({
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'run-a',
        stream: 'text',
        step: 1,
        delta: 'Part 1',
        timestamp: 2_500
      })
      flushSubagentDeltaNotifications()
    })
    expect(thinkingHook.result.current).toBe(false)
    expect(thinkingRenders).toBe(2)
    expect(eventsRenders).toBe(1)

    // Subsequent deltas keep thinking=false and do not rerender thinking or events hooks.
    act(() => {
      applySubagentEvent({
        type: 'subagent.delta',
        sessionId: 'session-1',
        subagentRunId: 'run-a',
        stream: 'text',
        step: 1,
        delta: ' Part 2',
        timestamp: 2_600
      })
      flushSubagentDeltaNotifications()
    })
    expect(thinkingRenders).toBe(2)
    expect(eventsRenders).toBe(1)
    expect(eventsHook.result.current).toHaveLength(1)
  })

  it('user streams per-tool stdout, stderr, and preview deltas when tools execute, then store bounds streams and caps at 16 tool calls', () => {
    const run = createRun({ runId: 'stream-tools' })
    const { sessionId, runId } = run
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run })

    // Verify preview stream and per-toolCallId tracking alongside run-level accumulation.
    applySubagentEvent({
      type: 'subagent.delta',
      sessionId,
      subagentRunId: runId,
      toolCallId: 'tc-1',
      stream: 'stdout',
      step: 1,
      delta: 'line 1\n',
      timestamp: 2_100
    })
    applySubagentEvent({
      type: 'subagent.delta',
      sessionId,
      subagentRunId: runId,
      toolCallId: 'tc-1',
      stream: 'stderr',
      step: 1,
      delta: 'warn 1\n',
      timestamp: 2_110
    })
    applySubagentEvent({
      type: 'subagent.delta',
      sessionId,
      subagentRunId: runId,
      toolCallId: 'tc-1',
      stream: 'preview',
      step: 1,
      delta: 'preview 1',
      timestamp: 2_120
    })

    const detail = getSubagentDetail(sessionId, runId)
    expect(detail?.deltas.stdout).toBe('line 1\n')
    expect(detail?.deltas.stderr).toBe('warn 1\n')
    expect(detail?.deltas.preview).toBe('preview 1')
    expect(detail?.deltas.byToolCallId['tc-1']).toEqual({
      stdout: 'line 1\n',
      stderr: 'warn 1\n',
      preview: 'preview 1',
      lastStream: 'preview'
    })

    // Verify 32 KB per-tool stream cap keeps tail content.
    const oversized = `${'a'.repeat(MAX_TOOL_DELTA_STREAM_CHARS)}TAIL`
    applySubagentEvent({
      type: 'subagent.delta',
      sessionId,
      subagentRunId: runId,
      toolCallId: 'tc-1',
      stream: 'stdout',
      step: 1,
      delta: oversized,
      timestamp: 2_130
    })
    const bounded = getSubagentDetail(sessionId, runId)?.deltas.byToolCallId['tc-1']
    expect(bounded?.stdout.length).toBe(MAX_TOOL_DELTA_STREAM_CHARS)
    expect(bounded?.stdout.endsWith('TAIL')).toBe(true)
    expect(bounded?.lastStream).toBe('stdout')

    // Verify 16-entry map cap retains only the 16 most recent toolCallIds.
    for (let index = 2; index <= MAX_LIVE_TOOL_OUTPUT_ENTRIES + 4; index += 1) {
      applySubagentEvent({
        type: 'subagent.delta',
        sessionId,
        subagentRunId: runId,
        toolCallId: `tc-${index}`,
        stream: 'stdout',
        step: 1,
        delta: `out-${index}`,
        timestamp: 2_200 + index
      })
    }
    const keys = Object.keys(getSubagentDetail(sessionId, runId)?.deltas.byToolCallId ?? {})
    expect(keys).toHaveLength(MAX_LIVE_TOOL_OUTPUT_ENTRIES)
    expect(keys).not.toContain('tc-1')
    expect(keys).not.toContain('tc-4')
    expect(keys).toContain('tc-5')
    expect(keys).toContain(`tc-${MAX_LIVE_TOOL_OUTPUT_ENTRIES + 4}`)
  })

  it('user observes a worker when lifecycle phases advance, then liveActivity follows sticky priority without flickering', () => {
    const base = createRun({ runId: 'live-1', state: 'queued', updatedAt: 1_000 })
    const { sessionId, runId } = base

    // Fallback from SubagentRunRecord alone before detail entry exists.
    applySubagentEvent({ type: 'subagent.upsert', sessionId, run: base })
    expect(getSubagentDetail(sessionId, runId)).toBeNull()
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'queued',
      headline: 'Queued',
      tailPreview: null,
      activeToolCount: 0,
      recentTools: []
    })

    // Stagger wait and worktree preparation before running loop starts.
    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-stagger',
        runId,
        kind: 'progress',
        message: 'Waiting for shared cache warmup',
        payload: { phase: 'stagger_wait' },
        timestamp: 1_100
      })
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'stagger_wait',
      headline: 'Waiting for shared cache warmup'
    })

    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-wt',
        runId,
        kind: 'progress',
        message: 'Preparing isolated worktree',
        payload: { phase: 'preparing_worktree' },
        timestamp: 1_200
      })
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'preparing_worktree',
      headline: 'Preparing isolated worktree'
    })

    // Running loop starts -> thinking -> reasoning stays calm in thinking phase.
    applySubagentEvent({
      type: 'subagent.upsert',
      sessionId,
      run: { ...base, state: 'running', updatedAt: 1_300 }
    })
    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-run',
        runId,
        kind: 'state_changed',
        state: 'running',
        timestamp: 1_300
      })
    })
    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-think',
        runId,
        kind: 'progress',
        payload: { phase: 'thinking', step: 1 },
        timestamp: 1_310
      })
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'thinking',
      headline: 'Thinking'
    })

    applySubagentEvent({
      type: 'subagent.delta',
      sessionId,
      subagentRunId: runId,
      stream: 'reasoning',
      step: 1,
      delta: 'Checking files...',
      timestamp: 1_320
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'thinking',
      headline: 'Thinking'
    })

    // Concurrent active tools with ANSI-stripped tailPreview.
    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-t1-start',
        runId,
        kind: 'tool_call',
        toolCallId: 'tc-bash',
        toolName: 'Bash',
        payload: { phase: 'start', step: 1, target: 'pnpm test' },
        timestamp: 1_400
      })
    })
    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-t2-start',
        runId,
        kind: 'tool_call',
        toolCallId: 'tc-read',
        toolName: 'Read',
        payload: { phase: 'start', step: 1, target: 'src/app.ts' },
        timestamp: 1_410
      })
    })
    applySubagentEvent({
      type: 'subagent.delta',
      sessionId,
      subagentRunId: runId,
      toolCallId: 'tc-bash',
      stream: 'stdout',
      step: 1,
      delta: `\x1b[32mPASS\x1b[0m ${'x'.repeat(160)}\n`,
      timestamp: 1_420
    })
    const toolActivity = getSubagentLiveActivity(sessionId, runId)
    expect(toolActivity.phase).toBe('tool')
    expect(toolActivity.headline).toBe('Running pnpm test +1')
    expect(toolActivity.activeToolCount).toBe(2)
    expect(toolActivity.tailPreview?.startsWith('PASS ')).toBe(true)
    expect(toolActivity.tailPreview?.length).toBeLessThanOrEqual(140)
    expect(toolActivity.tailPreview?.includes('\x1b')).toBe(false)

    // waiting_approval and waiting_parent outrank active tools.
    applySubagentEvent({
      type: 'subagent.upsert',
      sessionId,
      run: { ...base, state: 'waiting_approval', updatedAt: 1_450 }
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'waiting_approval',
      headline: 'Waiting for tool approval'
    })
    applySubagentEvent({
      type: 'subagent.upsert',
      sessionId,
      run: { ...base, state: 'waiting_parent', updatedAt: 1_460 }
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'waiting_parent',
      headline: 'Waiting for your reply'
    })
    applySubagentEvent({
      type: 'subagent.upsert',
      sessionId,
      run: { ...base, state: 'running', updatedAt: 1_470 }
    })

    // Ending all tools preserves a calm sticky label instead of flickering blank.
    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-t1-end',
        runId,
        kind: 'tool_call',
        toolCallId: 'tc-bash',
        toolName: 'Bash',
        payload: {
          phase: 'end',
          step: 1,
          isError: false,
          durationMs: 120,
          target: 'pnpm test',
          summary: '12 passed'
        },
        timestamp: 1_500
      })
    })
    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-t2-end',
        runId,
        kind: 'tool_call',
        toolCallId: 'tc-read',
        toolName: 'Read',
        payload: {
          phase: 'end',
          step: 1,
          isError: false,
          durationMs: 15,
          target: 'src/app.ts',
          summary: '48 lines'
        },
        timestamp: 1_510
      })
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'thinking',
      headline: 'Completed Read src/app.ts',
      tailPreview: '48 lines',
      activeToolCount: 0
    })

    // Compacting -> retrying (with retry metadata) -> hold-for-review writing -> streaming text.
    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-compact',
        runId,
        kind: 'progress',
        payload: { phase: 'compacting', step: 2 },
        timestamp: 1_600
      })
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'compacting',
      headline: 'Compacting context'
    })

    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-retry',
        runId,
        kind: 'progress',
        payload: { phase: 'retrying', attempt: 2, maxAttempts: 3, retryDelayMs: 1_500 },
        timestamp: 1_650
      })
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'retrying',
      headline: 'Retrying (2/3)',
      retryAttempt: 2,
      retryMaxAttempts: 3,
      retryDelayMs: 1_500
    })

    applySubagentEvent({
      type: 'subagent.delta',
      sessionId,
      subagentRunId: runId,
      stream: 'text',
      step: 2,
      delta: 'Line A\nLine B',
      timestamp: 1_700
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'writing',
      headline: 'Writing response',
      tailPreview: 'Line B'
    })

    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-draft',
        runId,
        kind: 'progress',
        payload: { phase: 'writing', step: 2 },
        timestamp: 1_750
      })
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'writing',
      headline: 'Drafting report'
    })

    // Wrapping up -> streaming final report -> verifying_merge -> terminal idle retaining recentTools.
    applySubagentEvent({
      type: 'subagent.upsert',
      sessionId,
      run: { ...base, state: 'wrapping_up', updatedAt: 1_800 }
    })
    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-wrap-state',
        runId,
        kind: 'state_changed',
        state: 'wrapping_up',
        timestamp: 1_800
      })
    })
    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-wrap-think',
        runId,
        kind: 'progress',
        payload: { phase: 'thinking', step: 3 },
        timestamp: 1_810
      })
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'wrapping_up',
      headline: 'Wrapping up',
      tailPreview: null
    })

    applySubagentEvent({
      type: 'subagent.delta',
      sessionId,
      subagentRunId: runId,
      stream: 'text',
      step: 3,
      delta: 'Summary ready.',
      timestamp: 1_850
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'wrapping_up',
      headline: 'Writing final report',
      tailPreview: 'Summary ready.'
    })

    applySubagentEvent({
      type: 'subagent.event',
      sessionId,
      event: createEventRecord({
        id: 'ev-verify',
        runId,
        kind: 'progress',
        payload: { phase: 'verifying_merge', command: 'pnpm test' },
        timestamp: 1_900
      })
    })
    expect(getSubagentLiveActivity(sessionId, runId)).toMatchObject({
      phase: 'verifying_merge',
      headline: 'Verifying pnpm test'
    })

    applySubagentEvent({
      type: 'subagent.upsert',
      sessionId,
      run: { ...base, state: 'completed', updatedAt: 2_000 }
    })
    const settled = getSubagentLiveActivity(sessionId, runId)
    expect(settled.phase).toBe('idle')
    expect(settled.headline).toBeNull()
    expect(settled.tailPreview).toBeNull()
    expect(settled.activeToolCount).toBe(0)
    expect(settled.recentTools.map((tool) => tool.toolCallId)).toEqual(['tc-bash', 'tc-read'])
  })

  it('user subscribes to live activity when stdout streams, then headline skips rerenders and tail coalesces', () => {
    const run = createRun({ runId: 'coalesce-act', state: 'running', updatedAt: 1_000 })
    const { sessionId, runId } = run
    let activityRenders = 0
    let tailRenders = 0

    const hook = renderHook(() => {
      activityRenders += 1
      return useSubagentLiveActivity(sessionId, runId)
    })
    const tailHook = renderHook(() => {
      tailRenders += 1
      return useSubagentTailPreview(sessionId, runId)
    })

    expect(hook.result.current).toBe(EMPTY_SUBAGENT_LIVE_ACTIVITY)
    expect(tailHook.result.current).toBeNull()
    expect(activityRenders).toBe(1)
    expect(tailRenders).toBe(1)

    act(() => {
      applySubagentEvent({ type: 'subagent.upsert', sessionId, run })
      applySubagentEvent({
        type: 'subagent.event',
        sessionId,
        event: createEventRecord({
          id: 't1',
          runId,
          kind: 'tool_call',
          toolCallId: 'call-1',
          toolName: 'Bash',
          payload: { phase: 'start', step: 1, target: 'vitest' },
          timestamp: 1_100
        })
      })
    })
    expect(hook.result.current.headline).toBe('Running vitest')
    const rendersAfterToolStart = activityRenders
    const tailRendersAfterToolStart = tailRenders

    // Reasoning delta during an active tool does not change liveActivity or tailPreview -> zero rerenders.
    act(() => {
      applySubagentEvent({
        type: 'subagent.delta',
        sessionId,
        subagentRunId: runId,
        stream: 'reasoning',
        step: 1,
        delta: 'still running',
        timestamp: 1_150
      })
      flushSubagentDeltaNotifications()
    })
    expect(activityRenders).toBe(rendersAfterToolStart)
    expect(tailRenders).toBe(tailRendersAfterToolStart)

    // Tool stdout deltas only update tailPreview: useSubagentLiveActivity stays at 0 extra renders while useSubagentTailPreview coalesces into 1 render.
    act(() => {
      applySubagentEvent({
        type: 'subagent.delta',
        sessionId,
        subagentRunId: runId,
        toolCallId: 'call-1',
        stream: 'stdout',
        step: 1,
        delta: 'step 1\n',
        timestamp: 1_200
      })
      applySubagentEvent({
        type: 'subagent.delta',
        sessionId,
        subagentRunId: runId,
        toolCallId: 'call-1',
        stream: 'stdout',
        step: 1,
        delta: 'step 2\n',
        timestamp: 1_210
      })
      flushSubagentDeltaNotifications()
    })
    expect(getSubagentLiveActivity(sessionId, runId).tailPreview).toBe('step 2')
    expect(getSubagentTailPreview(sessionId, runId)).toBe('step 2')
    expect(tailHook.result.current).toBe('step 2')
    expect(tailRenders).toBe(tailRendersAfterToolStart + 1)
    expect(activityRenders).toBe(rendersAfterToolStart)

    // Removing the run notifies subscribers and resets back to idle.
    act(() => {
      applySubagentEvent({ type: 'subagent.removed', sessionId, subagentRunId: runId })
    })
    expect(hook.result.current).toBe(EMPTY_SUBAGENT_LIVE_ACTIVITY)
    expect(tailHook.result.current).toBeNull()
  })

  it('user queries active subagents when a session has mixed run states, then active and attention runs return sorted and reference-stable', () => {
    const hook = renderHook(() => useSessionActiveSubagents('session-1'))
    expect(hook.result.current).toEqual([])

    const completed = createRun({ runId: 'done', state: 'completed', updatedAt: 9_000 })
    const failed = createRun({ runId: 'err', state: 'failed', updatedAt: 8_000 })
    const mergeReady = createRun({
      runId: 'merge',
      state: 'waiting_merge',
      worktree: { state: 'ready_for_merge', mergePolicy: 'manual' },
      updatedAt: 7_000
    })
    const running = createRun({ runId: 'work', state: 'running', updatedAt: 6_000 })
    const waitingParent = createRun({ runId: 'ask', state: 'waiting_parent', updatedAt: 5_000 })
    const waitingApproval = createRun({
      runId: 'appr',
      state: 'waiting_approval',
      updatedAt: 4_000
    })

    act(() => {
      for (const run of [completed, failed, mergeReady, running, waitingParent, waitingApproval]) {
        applySubagentEvent({ type: 'subagent.upsert', sessionId: 'session-1', run })
      }
    })

    expect(hook.result.current.map((run) => run.runId)).toEqual([
      'appr',
      'ask',
      'work',
      'merge',
      'err'
    ])
    const snapshot = getSessionActiveSubagents('session-1')
    expect(snapshot).toBe(hook.result.current)

    // Adding another plain completed run keeps the exact same cached active array reference.
    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId: 'session-1',
        run: createRun({ runId: 'done-2', state: 'completed', updatedAt: 10_000 })
      })
    })
    expect(getSessionActiveSubagents('session-1')).toBe(snapshot)
  })

  it('user settles and hydrates a worker when checkpoints advance, then hydratedStepsUsed and settledDeltasFallback stay accurate', async () => {
    const running = createRun({
      runId: 'chk-1',
      state: 'running',
      budget: {
        stepsUsed: 3,
        maxSteps: 6,
        toolCallsUsed: 4,
        maxToolCalls: 16,
        inputTokensUsed: 1_200,
        maxInputTokens: 48_000,
        elapsedMs: 1_500,
        timeoutMs: 120_000
      }
    })
    const completed = { ...running, state: 'completed' as const, updatedAt: 4_000 }
    stubWindowApi({
      agents: {
        getRunDetail: vi.fn<AgentsAPI['getRunDetail']>().mockResolvedValue({
          run: completed,
          events: [],
          hasHistory: true,
          transcript: [{ kind: 'text', text: 'Hydrated report' }]
        })
      }
    })

    applySubagentEvent({ type: 'subagent.upsert', sessionId: running.sessionId, run: running })
    applySubagentEvent({
      type: 'subagent.delta',
      sessionId: running.sessionId,
      subagentRunId: running.runId,
      stream: 'text',
      step: 3,
      delta: 'Streamed draft',
      timestamp: 3_000
    })

    // Terminal upsert resets deltas to EMPTY_DELTAS while preserving settledDeltasFallback until hydration.
    applySubagentEvent({ type: 'subagent.upsert', sessionId: running.sessionId, run: completed })
    expect(getSubagentDetail(running.sessionId, running.runId)?.deltas.text).toBe('')
    expect(getSubagentDetail(running.sessionId, running.runId)?.settledDeltasFallback).toBe(
      'Streamed draft'
    )

    // Hydration records hydratedStepsUsed and clears settledDeltasFallback.
    await hydrateSubagentDetail(running.sessionId, running.runId, { force: true })
    expect(getSubagentDetail(running.sessionId, running.runId)?.hydratedStepsUsed).toBe(3)
    expect(
      getSubagentDetail(running.sessionId, running.runId)?.settledDeltasFallback
    ).toBeUndefined()

    // Resuming with lower stepsUsed clears hydratedStepsUsed.
    applySubagentEvent({
      type: 'subagent.upsert',
      sessionId: running.sessionId,
      run: {
        ...running,
        state: 'running',
        budget: { ...running.budget, stepsUsed: 0 },
        updatedAt: 5_000
      }
    })
    expect(getSubagentDetail(running.sessionId, running.runId)?.hydratedStepsUsed).toBeUndefined()
  })

  it('user runs 8 streaming workers when 200 deltas arrive, then one frame flushes and metadata stays quiet', () => {
    const callbacks: FrameRequestCallback[] = []
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      callbacks.push(cb)
      return callbacks.length
    })
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined)

    const sessionId = 'session-swarm'
    const workers = Array.from({ length: 8 }, (_, index) =>
      createRun({
        sessionId,
        runId: `worker-${index}`,
        title: `Worker ${index}`,
        state: 'running',
        updatedAt: 1_000 + index
      })
    )

    act(() => {
      for (const worker of workers) {
        applySubagentEvent({ type: 'subagent.upsert', sessionId, run: worker })
      }
    })

    const initialTree = getSessionSubagentTree(sessionId)
    expect(initialTree).toHaveLength(8)
    const untouchedNodeRef = initialTree.find((node) => node.run.runId === 'worker-0')
    expect(untouchedNodeRef).toBeDefined()

    let metaRenders = 0
    let deltaRenders = 0
    const metaHook = renderHook(() => {
      metaRenders += 1
      return useSubagentDetailMeta(sessionId, 'worker-3')
    })
    const deltaHook = renderHook(() => {
      deltaRenders += 1
      return useSubagentDeltas(sessionId, 'worker-3')
    })

    // Seed initial text delta so hasLiveText flips false -> true once.
    act(() => {
      applySubagentEvent({
        type: 'subagent.delta',
        sessionId,
        subagentRunId: 'worker-3',
        stream: 'text',
        step: 1,
        delta: 'seed ',
        timestamp: 2_000
      })
      callbacks.pop()?.(16)
    })
    expect(metaHook.result.current?.hasLiveText).toBe(true)
    const steadyStateMetaRenders = metaRenders
    const steadyStateDeltaRenders = deltaRenders

    // Stream 200 deltas across all 8 workers within a single animation frame.
    act(() => {
      for (let i = 0; i < 200; i += 1) {
        const targetWorker = workers[i % 8]
        applySubagentEvent({
          type: 'subagent.delta',
          sessionId,
          subagentRunId: targetWorker.runId,
          stream: 'text',
          step: 1,
          delta: `t${i} `,
          timestamp: 2_100 + i
        })
      }
    })

    // Only a single rAF callback was scheduled, and zero subscriber renders occurred pre-flush.
    expect(callbacks).toHaveLength(1)
    expect(metaRenders).toBe(steadyStateMetaRenders)
    expect(deltaRenders).toBe(steadyStateDeltaRenders)

    act(() => {
      callbacks[0](32)
    })

    // useSubagentDetailMeta stayed at 0 steady-state rerenders, while useSubagentDeltas rendered once.
    expect(metaRenders).toBe(steadyStateMetaRenders)
    expect(deltaRenders).toBe(steadyStateDeltaRenders + 1)
    expect(deltaHook.result.current.text).toContain('t195 ')

    // Updating worker-7 preserves Object.is node reference for untouched worker-0 in buildSessionTree.
    act(() => {
      applySubagentEvent({
        type: 'subagent.upsert',
        sessionId,
        run: { ...workers[7], updatedAt: 9_999 }
      })
    })
    const updatedTree = getSessionSubagentTree(sessionId)
    expect(updatedTree.find((node) => node.run.runId === 'worker-0')).toBe(untouchedNodeRef)
  })
})
