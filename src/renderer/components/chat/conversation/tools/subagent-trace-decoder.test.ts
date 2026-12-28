import type { SubagentRunRecord } from '@mico/protocol'
import { describe, expect, it } from 'vitest'
import { decodeSubagentTrace, mergeSpawnEntriesWithRuns } from './subagent-trace-decoder'

function createRun(overrides: Partial<SubagentRunRecord> & { runId: string }): SubagentRunRecord {
  const { runId, ...rest } = overrides
  return {
    runId,
    sessionId: 'session-1',
    workerId: `worker-${runId}`,
    role: 'explorer',
    title: `Title ${runId}`,
    task: `Task ${runId}`,
    state: 'running',
    contextMode: 'isolated',
    isolationMode: 'shared-readonly',
    sandboxMode: 'read-only',
    approvalMode: 'ask',
    delegationDepth: 1,
    budget: {
      stepsUsed: 0,
      maxSteps: 6,
      toolCallsUsed: 0,
      maxToolCalls: 16,
      inputTokensUsed: 0,
      maxInputTokens: 48_000,
      elapsedMs: 0,
      timeoutMs: 120_000
    },
    usage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      stepsWithUsage: 0
    },
    createdAt: 1_000,
    updatedAt: 1_000,
    ...rest
  }
}

it('user waits on a batch when updates overlap, then each pending worker gets its own distinct messages', () => {
  const output = JSON.stringify({
    completed: [{ runId: 'done', state: 'completed' }],
    pending: [
      { runId: 'a', state: 'running' },
      { runId: 'b', state: 'waiting_approval' }
    ],
    messages: [
      { runId: 'b', message: 'Need confirmation' },
      { runId: 'a', message: 'Reading files' },
      { runId: 'done', message: 'Old progress' },
      { runId: 'a', message: ' Reading files ' },
      { runId: 'a', message: 'Running tests' },
      { runId: 'b', message: ' ' },
      { runId: 'b', message: 17 },
      { runId: 'other', message: 'Different task' }
    ]
  })
  const decoded = decodeSubagentTrace('WaitAgents', { runIds: ['a', 'b', 'done'] }, output)
  expect(decoded.entries.map(({ runId, messages }) => [runId, messages])).toEqual([
    ['done', undefined],
    ['a', ['Reading files', 'Running tests']],
    ['b', ['Need confirmation']]
  ])
})

it('user inspects a batch when only some launches succeed, then assignments keep their order and targets', () => {
  const agents = [{ task: 'Audit' }, { task: 'Read' }, { task: 'Plan' }]
  const output = JSON.stringify({
    runs: [{ runId: 'reader', role: 'explorer', state: 'completed' }],
    launchErrors: [
      { index: 0, role: 'verifier', error: 'Registration failed' },
      { index: 2, role: 'planner', error: 'Store unavailable' }
    ]
  })
  const decoded = decodeSubagentTrace('SpawnAgent', { agents }, output)
  expect(decoded.entries).toEqual([
    {
      role: 'verifier',
      title: 'Audit',
      task: 'Audit',
      state: 'failed',
      status: 'launch_failed',
      error: 'Registration failed'
    },
    { role: 'explorer', task: 'Read', state: 'completed', runId: 'reader' },
    {
      role: 'planner',
      title: 'Plan',
      task: 'Plan',
      state: 'failed',
      status: 'launch_failed',
      error: 'Store unavailable'
    }
  ])
  expect(decoded.targetRunIds).toEqual(['reader'])
})

describe('streaming SpawnAgent decoding', () => {
  it('user watches a SpawnAgent call start streaming when input is still empty, then no phantom explorer row appears', () => {
    for (const rawInput of [undefined, {}, { wait: false }, { agents: [] }, { agents: [{}] }]) {
      const decoded = decodeSubagentTrace('SpawnAgent', rawInput, undefined, {
        isStreamingInput: true
      })
      expect(decoded.entries).toEqual([])
      expect(decoded.isDraftingPlaceholder).toBe(true)
    }

    // Without isStreamingInput, existing non-streaming behavior stays unchanged.
    const legacy = decodeSubagentTrace('SpawnAgent', {}, undefined)
    expect(legacy.entries).toEqual([{ role: 'explorer' }])
    expect(legacy.isDraftingPlaceholder).toBeUndefined()
  })

  it('user watches a multi-agent array stream when partial objects lack roles, then empty tails drop and missing roles mark roleInferred', () => {
    const decoded = decodeSubagentTrace(
      'SpawnAgent',
      {
        agents: [
          { role: 'coder', title: 'Fix store', task: 'Update delta reducer' },
          { title: 'Verify UI' },
          {}
        ]
      },
      undefined,
      { isStreamingInput: true }
    )
    expect(decoded.isDraftingPlaceholder).toBeUndefined()
    expect(decoded.entries).toEqual([
      { role: 'coder', title: 'Fix store', task: 'Update delta reducer', drafting: true },
      { role: '', roleInferred: true, drafting: true, title: 'Verify UI' }
    ])
  })

  it('user watches SpawnAgent when an unclosed JSON agents string streams, then partial objects extract safely', () => {
    const rawAgents =
      '[{"role":"coder","title":"Fix \\"escaped\\" {braces}","nested":{"role":"ignored"}},{"task":"Verify build'
    const decoded = decodeSubagentTrace('SpawnAgent', { agents: rawAgents }, undefined, {
      isStreamingInput: true
    })
    expect(decoded.isDraftingPlaceholder).toBeUndefined()
    expect(decoded.entries).toEqual([
      { role: 'coder', title: 'Fix "escaped" {braces}', drafting: true },
      { role: '', roleInferred: true, drafting: true, task: 'Verify build' }
    ])

    const emptyPartial = decodeSubagentTrace(
      'SpawnAgent',
      { agents: '[{"wait":false' },
      undefined,
      {
        isStreamingInput: true
      }
    )
    expect(emptyPartial.entries).toEqual([])
    expect(emptyPartial.isDraftingPlaceholder).toBe(true)
  })

  it('user watches single-agent streaming input when role has not arrived yet, then roleInferred and drafting are set', () => {
    const decoded = decodeSubagentTrace('SpawnAgent', { title: 'Audit router' }, undefined, {
      isStreamingInput: true
    })
    expect(decoded.isDraftingPlaceholder).toBeUndefined()
    expect(decoded.entries).toEqual([
      { role: '', roleInferred: true, drafting: true, title: 'Audit router' }
    ])
  })
})

describe('mergeSpawnEntriesWithRuns', () => {
  it('user watches a 4-agent batch when workers register one at a time out of order, then planned rows never shrink', () => {
    const planned = [
      { role: 'explorer', title: 'Audit A', task: 'Check A', drafting: true },
      { role: 'coder', title: 'Fix B', task: 'Edit B', drafting: true },
      { role: 'verifier', title: 'Test C', task: 'Run C', drafting: true },
      { role: 'planner', title: 'Plan D', task: 'Plan D', drafting: true }
    ] as const

    expect(mergeSpawnEntriesWithRuns(planned, [])).toBe(planned)

    const runC = createRun({
      runId: 'run-c',
      role: 'verifier',
      title: 'Test C',
      task: 'Run C',
      state: 'running'
    })
    const step1 = mergeSpawnEntriesWithRuns(planned, [runC])
    expect(step1).toHaveLength(4)
    expect(step1[0]).toEqual(planned[0])
    expect(step1[1]).toEqual(planned[1])
    expect(step1[2]).toEqual({
      runId: 'run-c',
      workerId: 'worker-run-c',
      role: 'verifier',
      title: 'Test C',
      task: 'Run C',
      state: 'running'
    })
    expect(step1[3]).toEqual(planned[3])

    // Extra unmatched runs append cleanly; empty decodedEntries map runs directly.
    const extraRun = createRun({
      runId: 'run-extra',
      role: 'explorer',
      title: 'Extra',
      task: 'Extra work',
      state: 'queued'
    })
    const fromEmpty = mergeSpawnEntriesWithRuns([], [runC, extraRun])
    expect(fromEmpty.map((entry) => entry.runId)).toEqual(['run-c', 'run-extra'])

    const withLaunchFailure = mergeSpawnEntriesWithRuns(
      [
        {
          role: 'coder',
          title: 'Failed launch',
          state: 'failed',
          status: 'launch_failed',
          error: 'Could not start'
        },
        { role: 'verifier', title: 'Test C', task: 'Run C' }
      ],
      [runC, extraRun]
    )
    expect(withLaunchFailure).toHaveLength(3)
    expect(withLaunchFailure[0].status).toBe('launch_failed')
    expect(withLaunchFailure[1].runId).toBe('run-c')
    expect(withLaunchFailure[2].runId).toBe('run-extra')
  })
})
