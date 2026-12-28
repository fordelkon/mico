import { getEventListeners } from 'node:events'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { afterEach, expect, it, vi } from 'vitest'
import type { SubagentRunStorePort } from '../../ports/subagent-run-store'
import { registerTool } from '../../tools/contract'
import { createReadTool } from '../../tools/filesystem/read-tool'
import { ToolRegistry } from '../../tools/registry'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../tools/test-helpers'
import { InMemorySubagentRunStore, SubagentCoordinator } from './index'

afterEach(() => {
  vi.useRealTimers()
  return removeTemporaryPaths()
})

async function startWorker(detached = false) {
  const cwd = await createTemporaryWorkspace('mico-wait-')
  const runStore: SubagentRunStorePort = new InMemorySubagentRunStore()
  const reply = Promise.withResolvers<void>()
  const followUp = Promise.withResolvers<void>()
  const provider = createFauxChatProvider({
    responses: [fauxResponse('Done'), fauxResponse('Verified')]
  })
  const coordinator = new SubagentCoordinator({
    sessionId: 'wait',
    parentRegistry: new ToolRegistry(cwd, [registerTool(createReadTool())]),
    runStore,
    provider: {
      ...provider,
      async stream(request) {
        await (provider.getState().callCount ? followUp.promise : reply.promise)
        return provider.stream(request)
      }
    }
  })
  const [{ runId }] = (await coordinator.spawn({ task: 'Inspect', background: true, detached }))
    .runs
  return { coordinator, runId, reply, runStore, followUp }
}

it('user detaches a worker when launching, then waits only for follow-up work', async () => {
  const { coordinator, runId, reply, followUp, runStore } = await startWorker(true)
  const { signal } = new AbortController()
  try {
    await coordinator.waitForWorkerActivity(signal)
    expect(coordinator.activeWorkerCount).toBe(1)
    reply.resolve()
    expect(await coordinator.wait({ runIds: [runId] })).toMatchObject({
      completed: [{ runId, summary: 'Done' }]
    })
    await coordinator.send({ runId, message: 'Verify', wait: false })
    const waiting = coordinator.waitForWorkerActivity(signal)
    followUp.resolve()
    await waiting
    expect(await runStore.getRun(runId)).toMatchObject({ state: 'completed', summary: 'Verified' })
  } finally {
    reply.resolve()
    followUp.resolve()
    await coordinator.drain()
  }
})

it('user waits when the store loses a run, then the worker releases the turn', async () => {
  const { coordinator, reply, runStore } = await startWorker()
  runStore.settleRun = () => null
  const waiting = coordinator.waitForWorkerActivity(new AbortController().signal)
  reply.resolve()
  await waiting
  expect(coordinator.activeWorkerCount).toBe(0)
})

it('user waits when a worker finishes during a status read, then receives the result', async () => {
  const { coordinator, runId, reply, runStore } = await startWorker()
  const read = runStore.getRun.bind(runStore)
  const releaseRead = Promise.withResolvers<void>()
  runStore.getRun = async (id) => {
    const snapshot = await read(id)
    await releaseRead.promise
    return snapshot
  }
  const waiting = coordinator.wait({ runIds: [runId], mode: 'any' })
  runStore.getRun = read
  reply.resolve()
  await coordinator.wait({ runIds: [runId] })
  releaseRead.resolve()

  expect(await waiting).toMatchObject({
    completed: [{ runId, state: 'completed', summary: 'Done' }],
    pending: [],
    timedOut: false
  })
})

it('user steers and cancels when waiting, then the worker still completes', async () => {
  const { coordinator, runId, reply } = await startWorker()
  const controller = new AbortController()
  const { signal } = controller
  try {
    const interrupted = coordinator.waitForWorkerActivity(signal)
    coordinator.setParentSteeringPending(true)
    await interrupted
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    coordinator.setParentSteeringPending(false)
    const cancelled = coordinator.waitForWorkerActivity(signal)
    controller.abort(new Error('Cancelled'))
    await expect(cancelled).rejects.toThrow('Cancelled')

    const completed = coordinator.waitForWorkerActivity(new AbortController().signal)
    reply.resolve()
    await completed
    expect(await coordinator.runStore.getRun(runId)).toMatchObject({
      state: 'completed',
      summary: 'Done'
    })
  } finally {
    reply.resolve()
    await coordinator.drain()
  }
})

it('user waits again when a wait expires, then only the new wait tracks cancellation', async () => {
  vi.useFakeTimers()
  const { coordinator, runId, reply } = await startWorker()
  const controller = new AbortController()
  const { signal } = controller
  const input = { runIds: [runId], timeoutMs: 1_000 }
  try {
    const waiting = coordinator.wait(input, { signal })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await waiting).toMatchObject({ timedOut: true, pending: [{ runId }] })
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)

    const next = coordinator.wait(input, { signal })
    await vi.advanceTimersByTimeAsync(0)
    controller.abort(new Error('Cancelled'))
    await expect(next).rejects.toThrow('Cancelled')
    reply.resolve()
    expect(await coordinator.wait(input)).toMatchObject({
      completed: [{ runId, state: 'completed' }]
    })
  } finally {
    reply.resolve()
    await coordinator.drain()
  }
})

it('user omits wait mode in managed delegation when two background workers run, then WaitAgents waits for all while mode:any still returns first', async () => {
  const cwd = await createTemporaryWorkspace('mico-wait-default-all-')
  const gate1 = Promise.withResolvers<void>()
  const gate2 = Promise.withResolvers<void>()
  let hasReport = false
  const provider = createFauxChatProvider({
    responses: [fauxResponse('First done'), fauxResponse('Second done')]
  })
  const coordinator = new SubagentCoordinator({
    sessionId: 'wait-default-all',
    managedDelegation: true,
    parentOrchestrationTools: ['SpawnAgent', 'SendAgent', 'WaitAgents'],
    parentRegistry: new ToolRegistry(cwd, [registerTool(createReadTool())]),
    provider: {
      ...provider,
      async stream(request) {
        const text = JSON.stringify(request.messages)
        if (text.includes('TASK_ONE')) await gate1.promise
        if (text.includes('TASK_TWO')) await gate2.promise
        return provider.stream(request)
      }
    }
  })
  const closeTurn = coordinator.openParentTurn(
    () => true,
    () => hasReport
  )
  try {
    const batch = await coordinator.spawn(
      {
        agents: [{ task: 'TASK_ONE' }, { task: 'TASK_TWO' }],
        background: true
      },
      { receiveMessages: true }
    )
    const [firstId, secondId] = batch.runs.map((run) => run.runId)

    // Explicit mode: 'any' returns as soon as the first worker completes.
    const anyWait = coordinator.wait({ runIds: [], mode: 'any' }, { receiveMessages: true })
    gate1.resolve()
    const anyResult = await anyWait
    expect(anyResult.completed.map((run) => run.runId)).toEqual([firstId])
    expect(anyResult.pending.map((run) => run.runId)).toEqual([secondId])

    // Default mode ('all') waits for the remaining active worker even if a prior completion notice is pending.
    hasReport = true
    let allSettled = false
    const allWait = coordinator.wait({ runIds: [] }, { receiveMessages: true }).then((res) => {
      allSettled = true
      return res
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(allSettled).toBe(false)

    gate2.resolve()
    const allResult = await allWait
    expect(allResult).toMatchObject({
      completed: [{ runId: secondId, state: 'completed' }],
      pending: [],
      timedOut: false
    })
  } finally {
    gate1.resolve()
    gate2.resolve()
    closeTurn()
    await coordinator.drain()
  }
})

it('user waits with default mode:all when one worker asks a question and a sibling is slow, then the question interrupts immediately', async () => {
  const cwd = await createTemporaryWorkspace('mico-wait-question-interrupt-')
  const slowGate = Promise.withResolvers<void>()
  const question = 'Which schema version should I validate?'
  const worker1 = createFauxChatProvider({
    responses: [
      fauxResponse([fauxToolCall('MessageParent', { message: question, waitForReply: true })]),
      fauxResponse('Validated v2.')
    ]
  })
  const worker2 = createFauxChatProvider({
    responses: [fauxResponse('Slow sibling finished.')]
  })
  const coordinator = new SubagentCoordinator({
    sessionId: 'wait-question',
    managedDelegation: true,
    parentOrchestrationTools: ['SpawnAgent', 'SendAgent', 'WaitAgents'],
    parentRegistry: new ToolRegistry(cwd, [registerTool(createReadTool())]),
    provider: worker1,
    resolveProvider: ({ id }) =>
      id === 'verifier'
        ? {
            provider: {
              ...worker2,
              async stream(input) {
                await slowGate.promise
                return worker2.stream(input)
              }
            }
          }
        : undefined
  })
  const closeTurn = coordinator.openParentTurn(
    () => true,
    () => false
  )
  try {
    const batch = await coordinator.spawn(
      {
        agents: [
          { role: 'explorer', task: 'Check schema' },
          { role: 'verifier', task: 'Run slow check' }
        ],
        background: true
      },
      { receiveMessages: true }
    )
    const [askId, slowId] = batch.runs.map((run) => run.runId)

    // Default mode ('all') still interrupts immediately when a worker asks a waitForReply question.
    const interrupted = await coordinator.wait({ runIds: [] }, { receiveMessages: true })
    expect(interrupted).toMatchObject({
      timedOut: false,
      completed: [],
      messages: [{ runId: askId, message: question, waitForReply: true }]
    })
    expect(interrupted.pending.map((run) => run.runId).sort()).toEqual([askId, slowId].sort())

    // Answering the question and unblocking the slow sibling lets the next default wait collect both.
    const messageId = interrupted.messages?.[0]?.messageId
    await coordinator.send(
      { runId: askId, message: 'Validate v2.', replyTo: messageId, wait: false },
      { receiveMessages: true }
    )
    slowGate.resolve()
    const final = await coordinator.wait({ runIds: [askId, slowId] }, { receiveMessages: true })
    expect(final.pending).toEqual([])
    expect(final.completed).toMatchObject([
      { runId: askId, state: 'completed', summary: 'Validated v2.' },
      { runId: slowId, state: 'completed', summary: 'Slow sibling finished.' }
    ])
  } finally {
    slowGate.resolve()
    closeTurn()
    await coordinator.drain()
  }
})
