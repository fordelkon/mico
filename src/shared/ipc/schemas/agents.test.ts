import { describe, expect, it } from 'vitest'

import {
  AgentsAbortRequestSchema,
  AgentsDiscardWorktreeRequestSchema,
  AgentsDiscardWorktreeResponseSchema,
  AgentsGetRunDetailRequestSchema,
  AgentsGetRunDetailResponseSchema,
  AgentsListRunsRequestSchema,
  AgentsListRunsResponseSchema,
  AgentsMergeWorktreeRequestSchema,
  AgentsMergeWorktreeResponseSchema,
  AgentsResumeRequestSchema,
  AgentsSteerRequestSchema,
  AgentsSteerResponseSchema,
  AgentsStopResponseSchema,
  AgentsWorktreeDiffRequestSchema,
  AgentsWorktreeDiffResponseSchema,
  AgentsWrapUpRequestSchema,
  SUBAGENT_DELTA_STREAMS,
  SubagentIpcEventSchema,
  SubagentTranscriptPartSchema
} from './agents'

const SAMPLE_RUN = {
  runId: 'srun-1',
  sessionId: 'session-1',
  parentRunId: 'run-1',
  workerId: 'worker-coder-1',
  role: 'coder',
  title: 'Implement diff viewer',
  task: 'Build the worktree diff viewer and tests.',
  state: 'waiting_merge' as const,
  contextMode: 'isolated' as const,
  isolationMode: 'worktree' as const,
  sandboxMode: 'workspace-write' as const,
  approvalMode: 'ask' as const,
  delegationDepth: 1,
  budget: {
    stepsUsed: 4,
    maxSteps: 10,
    toolCallsUsed: 9,
    maxToolCalls: 32,
    inputTokensUsed: 12_000,
    maxInputTokens: 64_000,
    elapsedMs: 14_500,
    timeoutMs: 180_000
  },
  usage: {
    inputTokens: 12_000,
    cachedInputTokens: 4_000,
    cacheWriteTokens: 500,
    outputTokens: 1_800,
    reasoningTokens: 300,
    totalTokens: 13_800,
    stepsWithUsage: 4
  },
  worktree: {
    state: 'ready_for_merge' as const,
    worktreePath: '/tmp/wt/worker-coder-1',
    branchName: 'mico/subagent/worker-coder-1',
    baseCommit: 'abc1234',
    headCommit: 'def5678',
    ownedPaths: ['src/view.ts'],
    diffStat: {
      filesChanged: 1,
      insertions: 25,
      deletions: 3,
      paths: ['src/view.ts']
    },
    mergePolicy: 'manual' as const
  },
  createdAt: 10_000,
  startedAt: 10_100,
  updatedAt: 24_600,
  finishedAt: 24_600
}

const SAMPLE_EVENT = {
  id: 'evt-1',
  runId: 'srun-1',
  sessionId: 'session-1',
  workerId: 'worker-coder-1',
  role: 'coder',
  kind: 'worktree_updated' as const,
  state: 'waiting_merge' as const,
  message: 'Ready for merge review.',
  timestamp: 24_600
}

describe('Agents IPC schemas', () => {
  it('user queries and inspects subagent runs when validating list and detail IPC schemas, then valid filters parse and invalid bounds reject', () => {
    expect(
      AgentsListRunsRequestSchema.parse({
        sessionId: 'session-1',
        parentRunId: 'run-1',
        states: ['running', 'waiting_merge']
      })
    ).toEqual({
      sessionId: 'session-1',
      parentRunId: 'run-1',
      states: ['running', 'waiting_merge']
    })
    expect(
      AgentsListRunsRequestSchema.safeParse({ sessionId: 'session-1', states: [] }).success
    ).toBe(false)
    expect(
      AgentsListRunsRequestSchema.safeParse({ sessionId: 'session-1', extra: true }).success
    ).toBe(false)
    expect(AgentsListRunsResponseSchema.parse([SAMPLE_RUN])).toEqual([SAMPLE_RUN])

    expect(
      AgentsGetRunDetailRequestSchema.parse({
        sessionId: 'session-1',
        runId: 'srun-1',
        eventLimit: 50,
        afterTimestamp: 10_000
      })
    ).toEqual({
      sessionId: 'session-1',
      runId: 'srun-1',
      eventLimit: 50,
      afterTimestamp: 10_000
    })
    expect(
      AgentsGetRunDetailRequestSchema.safeParse({
        sessionId: 'session-1',
        runId: 'srun-1',
        eventLimit: 0
      }).success
    ).toBe(false)
    expect(
      AgentsGetRunDetailRequestSchema.safeParse({
        sessionId: 'session-1',
        runId: 'srun-1',
        eventLimit: 501
      }).success
    ).toBe(false)

    expect(
      AgentsGetRunDetailResponseSchema.parse({
        run: SAMPLE_RUN,
        events: [SAMPLE_EVENT],
        hasHistory: true
      })
    ).toEqual({
      run: SAMPLE_RUN,
      events: [SAMPLE_EVENT],
      hasHistory: true
    })
  })

  it('user replays a worker when transcript parts include provider metadata, then IPC rejects the private fields', () => {
    const detail = {
      run: SAMPLE_RUN,
      events: [],
      hasHistory: true,
      transcript: [{ kind: 'reasoning', text: 'Public summary' }]
    }
    expect(AgentsGetRunDetailResponseSchema.parse(detail)).toEqual(detail)
    expect(
      AgentsGetRunDetailResponseSchema.safeParse({
        ...detail,
        transcript: [{ ...detail.transcript[0], providerMetadata: { signature: 'opaque' } }]
      }).success
    ).toBe(false)

    const toolPart = {
      kind: 'tool' as const,
      text: 'Read',
      toolCallId: 'tc-1',
      isError: false,
      toolInput: { file_path: 'src/index.ts', offset: 1, limit: 40 },
      toolOutput: 'export const x = 1\n',
      toolDetail: 'src/index.ts',
      toolSummary: '1 line',
      durationMs: 12
    }
    expect(SubagentTranscriptPartSchema.parse(toolPart)).toEqual(toolPart)
    expect(
      SubagentTranscriptPartSchema.safeParse({
        ...toolPart,
        toolOutput: 'x'.repeat(16_385)
      }).success
    ).toBe(false)
    expect(
      SubagentTranscriptPartSchema.safeParse({
        ...toolPart,
        toolDetail: 'x'.repeat(513)
      }).success
    ).toBe(false)
    expect(
      SubagentTranscriptPartSchema.safeParse({
        ...toolPart,
        toolSummary: 'x'.repeat(513)
      }).success
    ).toBe(false)
    expect(
      SubagentTranscriptPartSchema.safeParse({
        ...toolPart,
        durationMs: -1
      }).success
    ).toBe(false)
  })

  it.each([
    ['steer', AgentsSteerRequestSchema],
    ['resume', AgentsResumeRequestSchema]
  ] as const)(
    'user sends a %s request when controlling a worker, then blank messages and short timeouts are rejected',
    (_, schema) => {
      const target = { sessionId: 'session-1', runId: 'srun-1' }
      const request = {
        ...target,
        message: 'Focus on the failing test.',
        wait: true,
        timeoutMs: 30_000
      }
      expect(schema.parse(request)).toEqual(request)
      expect(schema.parse({ ...target, message: ' Continue ' })).toEqual({
        ...target,
        message: 'Continue'
      })
      expect(schema.safeParse({ ...target, message: '   ' }).success).toBe(false)
      expect(schema.safeParse({ ...request, timeoutMs: 500 }).success).toBe(false)
    }
  )

  it('user replies to an assignment when steering, then IPC rejects forged control fields', () => {
    const target = {
      sessionId: 'session-1',
      runId: 'srun-1',
      assignmentId: 'assignment-1',
      message: 'Keep the existing interface.'
    }
    const reply = { ...target, replyTo: 'question-1' }
    expect(AgentsSteerRequestSchema.parse(reply)).toEqual(reply)
    expect(AgentsResumeRequestSchema.parse(target)).toEqual(target)
    expect(AgentsResumeRequestSchema.safeParse(reply).success).toBe(false)
    for (const schema of [AgentsSteerRequestSchema, AgentsResumeRequestSchema]) {
      expect(schema.safeParse({ ...target, source: 'user' }).success).toBe(false)
      expect(schema.safeParse({ ...target, intent: 'resume' }).success).toBe(false)
      expect(schema.safeParse({ ...target, followUp: true }).success).toBe(false)
    }
  })

  it('user controls a subagent when work is running, then IPC preserves steering and stop details', () => {
    expect(
      AgentsSteerResponseSchema.parse({
        runId: 'srun-1',
        workerId: 'worker-coder-1',
        role: 'coder',
        delivery: 'steered',
        state: 'running'
      })
    ).toEqual({
      runId: 'srun-1',
      workerId: 'worker-coder-1',
      role: 'coder',
      delivery: 'steered',
      state: 'running'
    })

    expect(
      AgentsWrapUpRequestSchema.parse({
        sessionId: 'session-1',
        runId: 'srun-1',
        reason: 'Enough evidence gathered'
      })
    ).toEqual({
      sessionId: 'session-1',
      runId: 'srun-1',
      reason: 'Enough evidence gathered'
    })

    expect(
      AgentsAbortRequestSchema.parse({
        sessionId: 'session-1',
        runId: 'srun-1',
        reason: 'User cancelled',
        discardWorktree: true
      })
    ).toEqual({
      sessionId: 'session-1',
      runId: 'srun-1',
      reason: 'User cancelled',
      discardWorktree: true
    })
    expect(
      AgentsStopResponseSchema.parse({
        runId: 'srun-1',
        workerId: 'worker-coder-1',
        mode: 'abort',
        state: 'aborted',
        worktreeDiscarded: true
      })
    ).toEqual({
      runId: 'srun-1',
      workerId: 'worker-coder-1',
      mode: 'abort',
      state: 'aborted',
      worktreeDiscarded: true
    })
  })

  it('user inspects, merges, or discards a subagent worktree when validating worktree IPC schemas, then path escapes reject and results round-trip', () => {
    expect(
      AgentsWorktreeDiffRequestSchema.parse({
        sessionId: 'session-1',
        runId: 'srun-1',
        filePath: 'src/view.ts',
        maxDiffBytes: 65_536
      })
    ).toEqual({
      sessionId: 'session-1',
      runId: 'srun-1',
      filePath: 'src/view.ts',
      maxDiffBytes: 65_536
    })
    expect(
      AgentsWorktreeDiffRequestSchema.safeParse({
        sessionId: 'session-1',
        runId: 'srun-1',
        filePath: '../secrets.env'
      }).success
    ).toBe(false)
    expect(
      AgentsWorktreeDiffRequestSchema.safeParse({
        sessionId: 'session-1',
        runId: 'srun-1',
        filePath: '/etc/passwd'
      }).success
    ).toBe(false)

    const diffResponse = {
      runId: 'srun-1',
      workerId: 'worker-coder-1',
      files: [
        {
          path: 'src/view.ts',
          status: 'modified' as const,
          insertions: 25,
          deletions: 3,
          binary: false
        }
      ],
      diffStat: {
        filesChanged: 1,
        insertions: 25,
        deletions: 3,
        paths: ['src/view.ts']
      },
      diffText: '--- a/src/view.ts\n+++ b/src/view.ts\n'
    }
    expect(AgentsWorktreeDiffResponseSchema.parse(diffResponse)).toEqual(diffResponse)

    expect(
      AgentsMergeWorktreeRequestSchema.parse({
        sessionId: 'session-1',
        runId: 'srun-1',
        verifyCommand: 'pnpm vitest run src/view.test.ts',
        requiredChecks: ['pnpm typecheck:node']
      })
    ).toEqual({
      sessionId: 'session-1',
      runId: 'srun-1',
      verifyCommand: 'pnpm vitest run src/view.test.ts',
      requiredChecks: ['pnpm typecheck:node']
    })

    const mergeResponse = {
      runId: 'srun-1',
      workerId: 'worker-coder-1',
      committed: true,
      rolledBack: false,
      stage: 'commit',
      appliedFiles: ['src/view.ts'],
      run: { ...SAMPLE_RUN, state: 'merged' as const }
    }
    expect(AgentsMergeWorktreeResponseSchema.parse(mergeResponse)).toEqual(mergeResponse)

    expect(
      AgentsDiscardWorktreeRequestSchema.parse({
        sessionId: 'session-1',
        runId: 'srun-1',
        reason: 'Superseded by manual edit'
      })
    ).toEqual({
      sessionId: 'session-1',
      runId: 'srun-1',
      reason: 'Superseded by manual edit'
    })

    const discardResponse = {
      runId: 'srun-1',
      workerId: 'worker-coder-1',
      discarded: true,
      run: { ...SAMPLE_RUN, state: 'discarded' as const }
    }
    expect(AgentsDiscardWorktreeResponseSchema.parse(discardResponse)).toEqual(discardResponse)
  })

  it('user receives live subagent push frames when validating event union schema, then all four frame variants validate strictly', () => {
    const deltaFrame = {
      type: 'subagent.delta' as const,
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      workerId: 'worker-coder-1',
      stream: 'text' as const,
      step: 2,
      delta: 'Checking test suite...',
      timestamp: 25_000
    }
    const upsertFrame = {
      type: 'subagent.upsert' as const,
      sessionId: 'session-1',
      run: SAMPLE_RUN
    }
    const eventFrame = {
      type: 'subagent.event' as const,
      sessionId: 'session-1',
      event: SAMPLE_EVENT
    }
    const removedFrame = {
      type: 'subagent.removed' as const,
      sessionId: 'session-1',
      subagentRunId: 'srun-1',
      reason: 'Session pruned'
    }

    expect(SubagentIpcEventSchema.parse(deltaFrame)).toEqual(deltaFrame)
    expect(SUBAGENT_DELTA_STREAMS).toContain('preview')
    const previewDeltaFrame = {
      ...deltaFrame,
      stream: 'preview' as const,
      toolCallId: 'tc-preview-1',
      delta: 'line 1\n'
    }
    expect(SubagentIpcEventSchema.parse(previewDeltaFrame)).toEqual(previewDeltaFrame)
    expect(
      SubagentIpcEventSchema.safeParse({
        ...deltaFrame,
        toolCallId: '   '
      }).success
    ).toBe(false)
    expect(
      SubagentIpcEventSchema.safeParse({
        ...deltaFrame,
        toolCallId: 'x'.repeat(201)
      }).success
    ).toBe(false)
    expect(SubagentIpcEventSchema.parse(upsertFrame)).toEqual(upsertFrame)
    expect(SubagentIpcEventSchema.parse(eventFrame)).toEqual(eventFrame)
    expect(SubagentIpcEventSchema.parse(removedFrame)).toEqual(removedFrame)

    expect(
      SubagentIpcEventSchema.safeParse({
        ...deltaFrame,
        stream: 'invalid-stream'
      }).success
    ).toBe(false)
    expect(
      SubagentIpcEventSchema.safeParse({
        ...deltaFrame,
        step: -1
      }).success
    ).toBe(false)
    expect(
      SubagentIpcEventSchema.safeParse({
        type: 'subagent.unknown',
        sessionId: 'session-1'
      }).success
    ).toBe(false)
  })
})
