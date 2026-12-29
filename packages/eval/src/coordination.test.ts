import type {
  JsonObject,
  SubagentEventRecord,
  SubagentRunState,
  SubagentStreamEvent
} from '@mico/protocol'
import { expect, it } from 'vitest'
import { createCollaborationTracker } from './collaboration'
import { createCoordinationTracker } from './coordination'

function activity(
  runId: string,
  payload: JsonObject,
  kind: SubagentEventRecord['kind'] = 'progress'
): SubagentStreamEvent {
  return {
    type: 'event',
    event: {
      id: JSON.stringify([runId, kind, payload]),
      sessionId: 'trial',
      workerId: runId,
      runId,
      role: 'explorer',
      timestamp: 1,
      message: 'Private report',
      kind,
      payload,
      ...(kind === 'tool_call' && { toolName: 'Read' })
    }
  }
}

function snapshot(
  runId: string,
  assignmentId: string,
  state: SubagentRunState
): SubagentStreamEvent {
  return {
    type: 'run_snapshot',
    run: {
      runId,
      assignmentId,
      state,
      workerId: runId,
      sessionId: 'trial',
      role: 'explorer',
      task: 'Review',
      summary: 'Private report',
      contextMode: 'isolated',
      isolationMode: 'shared-readonly',
      sandboxMode: 'read-only',
      approvalMode: 'ask',
      delegationDepth: 1,
      budget: {
        stepsUsed: 1,
        maxSteps: 5,
        toolCallsUsed: 1,
        maxToolCalls: 5,
        inputTokensUsed: 100,
        maxInputTokens: 1000,
        elapsedMs: 1,
        timeoutMs: 1000
      },
      usage: {
        inputTokens: 100,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 10,
        reasoningTokens: 0,
        totalTokens: 110,
        stepsWithUsage: 1
      },
      createdAt: 0,
      updatedAt: 1
    }
  }
}

it('user checks delivery when two workers share a message ID, then only matching assignments count once', () => {
  const tracker = createCoordinationTracker()
  tracker.observe(activity('a', { source: 'MessageParent' }))
  expect(tracker.snapshot()).toBeUndefined()
  const queued = {
    source: 'AgentCoordination',
    status: 'queued',
    kind: 'finding',
    messageId: 'm',
    fromRunId: 'source',
    fromKey: 'origin',
    assignmentId: 'original'
  }
  const included = {
    source: 'AgentCoordination',
    status: 'included',
    messageIds: ['m', 'm', 'unknown']
  }
  tracker.observe(activity('a', queued))
  tracker.observe(activity('a', queued))
  tracker.observe(activity('b', queued))
  tracker.observe(activity('b', { ...included, assignmentId: 'resumed' }))
  tracker.observe(activity('c', { ...included, assignmentId: 'original' }))
  expect(tracker.snapshot()).toMatchObject({ peerFindingsQueued: 2, peerFindingsIncluded: 0 })
  tracker.observe(snapshot('a', 'original', 'running'))
  tracker.observe(activity('a', included))
  tracker.observe(activity('a', included))
  expect(tracker.snapshot()).toMatchObject({ peerFindingsQueued: 2, peerFindingsIncluded: 1 })
  expect(JSON.stringify(tracker.snapshot())).not.toContain('Private report')
})

it('user checks an escalated question when a stale reply arrives, then only the current answer counts', () => {
  const tracker = createCoordinationTracker()
  const source = 'MessageParent'
  tracker.observe(activity('a', { source, kind: 'question', messageId: 'q2' }))
  tracker.observe(activity('a', { source, kind: 'blocked', messageId: 'q2', replyTo: 'q2' }))
  tracker.observe(
    activity('a', { intent: 'reply', messageId: 'old', replyTo: 'q1' }, 'message_sent')
  )
  tracker.observe(
    activity('b', { intent: 'reply', messageId: 'other', replyTo: 'q2' }, 'message_sent')
  )
  tracker.observe(
    activity('a', { intent: 'inform', messageId: 'note', replyTo: 'q2' }, 'message_sent')
  )
  expect(tracker.snapshot()).toMatchObject({ questions: 1, questionsAnswered: 0 })
  tracker.observe(
    activity('a', { intent: 'reply', messageId: 'new', replyTo: 'q2' }, 'message_sent')
  )
  expect(tracker.snapshot()).toMatchObject({ questionsAnswered: 1, answersIncluded: 0 })
  tracker.observe(
    activity('a', { source: 'AgentCoordination', status: 'included', messageIds: ['new'] })
  )
  expect(tracker.snapshot()).toMatchObject({ questionsAnswered: 1, answersIncluded: 1 })
})

it('user requests a follow-up when workers post other findings, then only the correlated response counts', () => {
  const tracker = createCoordinationTracker()
  const report = { source: 'MessageParent', kind: 'finding', messageId: 'report' }
  tracker.observe(activity('a', { intent: 'ask', messageId: 'request' }, 'message_sent'))
  tracker.observe(activity('a', { ...report, replyTo: 'other' }))
  tracker.observe(activity('b', { ...report, replyTo: 'request' }))
  expect(tracker.snapshot()).toMatchObject({ parentAsks: 1, parentAsksAnswered: 0 })
  tracker.observe(activity('a', { ...report, messageId: 'match', replyTo: 'request' }))
  expect(tracker.snapshot()).toMatchObject({ parentAsks: 1, parentAsksAnswered: 1 })
})

it('user resumes a deferred worker when its sibling has finished, then the new report inherits no overlap or reads', () => {
  const tracker = createCoordinationTracker()
  const collaboration = createCollaborationTracker({ taskKind: 'independent' })
  const read = { phase: 'end', isError: false }
  for (const event of [
    snapshot('a', 'first', 'running'),
    snapshot('b', 'first', 'running'),
    activity('a', read, 'tool_call'),
    activity('b', read, 'tool_call'),
    snapshot('a', 'first', 'needs_decision'),
    snapshot('a', 'first', 'needs_decision'),
    snapshot('b', 'first', 'completed'),
    snapshot('a', 'second', 'running'),
    activity('a', { intent: 'resume', assignmentId: 'second' }, 'message_sent'),
    snapshot('a', 'second', 'completed')
  ]) {
    tracker.observe(event)
    collaboration.observe(event)
  }
  expect(tracker.snapshot()).toMatchObject({ deferredDecisions: 1, resumedAssignments: 1 })
  expect(collaboration.snapshot()).toMatchObject({ completed: 2, grounded: 1, peakGrounded: 1 })
})
