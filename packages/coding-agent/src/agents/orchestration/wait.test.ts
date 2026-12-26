import { getEventListeners } from 'node:events'
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers/testing'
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

async function startWorker() {
  const cwd = await createTemporaryWorkspace('mico-wait-')
  const runStore: SubagentRunStorePort = new InMemorySubagentRunStore()
  const reply = Promise.withResolvers<void>()
  const provider = createFauxChatProvider({ responses: [fauxResponse('Done')] })
  const coordinator = new SubagentCoordinator({
    sessionId: 'wait',
    parentRegistry: new ToolRegistry(cwd, [registerTool(createReadTool())]),
    runStore,
    provider: {
      ...provider,
      async stream(request) {
        await reply.promise
        return provider.stream(request)
      }
    }
  })
  const [{ runId }] = (await coordinator.spawn({ task: 'Inspect', background: true })).runs
  return { coordinator, runId, reply, runStore }
}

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
