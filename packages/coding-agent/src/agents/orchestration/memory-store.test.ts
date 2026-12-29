import type { SubagentRunRecord } from '@mico/protocol'
import { expect, it } from 'vitest'
import { InMemorySubagentRunStore } from './memory-store'
import { emptySubagentUsage } from './types'

function startWorker() {
  const store = new InMemorySubagentRunStore()
  const run: SubagentRunRecord = {
    runId: 'worker',
    assignmentId: 'first',
    workerId: 'explorer',
    role: 'explorer',
    sessionId: 'session',
    task: 'Inspect',
    state: 'running',
    delegationDepth: 1,
    contextMode: 'isolated',
    isolationMode: 'shared-readonly',
    sandboxMode: 'read-only',
    approvalMode: 'ask',
    usage: emptySubagentUsage(),
    budget: {
      maxSteps: 8,
      stepsUsed: 0,
      maxToolCalls: 24,
      toolCallsUsed: 0,
      maxInputTokens: 48_000,
      inputTokensUsed: 0,
      timeoutMs: 120_000,
      elapsedMs: 0
    },
    createdAt: 1,
    updatedAt: 1
  }
  store.createRun(run)
  return { store, run }
}

it('user sends more guidance when a snapshot is in flight, then later messages remain available once', () => {
  const { store, run } = startWorker()
  const initial = { id: 'm1', runId: run.runId, message: 'Inspect tests', createdAt: 2 }
  const later = { ...initial, id: 'm2', message: 'Check fixtures too' }
  store.enqueueSteering(initial)
  store.enqueueSteering(later)
  expect(store.consumePendingSteering(run.runId, [])).toEqual([])
  expect(store.consumePendingSteering(run.runId, [initial.id])).toEqual([initial])
  store.enqueueSteering(initial)
  expect(store.consumePendingSteering(run.runId)).toEqual([later])
})

it('user resumes a paused worker when a decision arrives, then only its new assignment can be interrupted', () => {
  const { store, run } = startWorker()
  const { runId, workerId, role, usage, budget, sessionId } = run
  store.enqueueSteering({ runId, id: 'earlier', message: 'Previous guidance', createdAt: 2 })
  store.settleRun(runId, {
    state: 'needs_decision',
    usage,
    budget,
    history: {
      runId,
      workerId,
      role,
      effectiveContextMode: 'isolated',
      forkPrefix: [],
      messages: [],
      updatedAt: 3
    },
    finishedAt: 3,
    updatedAt: 3
  })
  expect(store.recoverInterrupted(sessionId, 4)).toEqual([])
  expect(store.consumePendingSteering(runId)).toEqual([])
  store.updateRunProgress(runId, { state: 'queued', assignmentId: 'second', updatedAt: 5 })
  store.enqueueSteering({ runId, id: 'new', message: 'New guidance', createdAt: 6 })
  expect(store.recoverInterrupted(sessionId, 7)).toMatchObject([
    { runId, assignmentId: 'second', state: 'aborted' }
  ])
  expect(store.consumePendingSteering(runId)).toEqual([])
})
