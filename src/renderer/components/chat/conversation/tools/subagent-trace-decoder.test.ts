import { expect, it } from 'vitest'
import { decodeSubagentTrace } from './subagent-trace-decoder'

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
