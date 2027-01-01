import { registerTool } from '../../tools/core/contract'
import { createReadTool } from '../../tools/filesystem/read-tool'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { DEFAULT_SUBAGENT_PROFILES } from '@mico/protocol'
import { afterEach, expect, it } from 'vitest'
import { FileLeaseRegistry } from '../isolation/file-leases'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import {
  createActiveWorkerSemaphore,
  DEFAULT_MAX_ACTIVE_WORKERS,
  InMemorySubagentRunStore,
  type SharedOrchestrationTreeState,
  SubagentCoordinator
} from './index'
import { ToolRegistry } from '../../tools/core/registry'

afterEach(removeTemporaryPaths)

function createSharedTreeState(): SharedOrchestrationTreeState {
  return {
    semaphore: createActiveWorkerSemaphore(DEFAULT_MAX_ACTIVE_WORKERS),
    liveHandles: new Map(),
    workerObservationsByRunId: new Map(),
    sessionAbortController: new AbortController(),
    fileLeases: new FileLeaseRegistry()
  }
}

async function treeOptions() {
  const cwd = await createTemporaryWorkspace('mico-worker-ownership-')
  return {
    sessionId: 'ownership',
    parentRegistry: new ToolRegistry(cwd, [registerTool(createReadTool())]),
    runStore: new InMemorySubagentRunStore(),
    sharedTreeState: createSharedTreeState(),
    provider: createFauxChatProvider({
      responses: ['Lead', 'Peer', 'Child', 'Other', 'Continued', 'Reviewed'].map((s) =>
        fauxResponse(s)
      )
    })
  }
}

it('user delegates nested work when a lead inspects the team, then it controls only its children', async () => {
  const options = await treeOptions()
  const root = new SubagentCoordinator({ ...options, parentRunId: 'turn-1' })
  const [lead, peer] = (await root.spawn({ agents: [{ task: 'Lead' }, { task: 'Review' }] })).runs
  const nested = new SubagentCoordinator({
    ...options,
    currentDepth: 1,
    parentRunId: lead.runId
  })
  const [child] = (await nested.spawn({ task: 'Inspect' })).runs
  const otherLead = new SubagentCoordinator({
    ...options,
    currentDepth: 1,
    parentRunId: peer.runId
  })
  const [otherChild] = (await otherLead.spawn({ task: 'Verify' })).runs
  expect(await nested.list()).toMatchObject([{ runId: child.runId }])
  expect(await nested.list({ parentRunId: 'turn-1' })).toEqual([])
  await expect(nested.wait({ runIds: [lead.runId] })).rejects.toThrow(/Unknown subagent/)
  await expect(nested.wait({ runIds: [otherChild.runId] })).rejects.toThrow(/Unknown subagent/)
  await expect(nested.sendOperation(peer.runId)).rejects.toThrow(/Unknown subagent/)
  await expect(nested.send({ runId: peer.runId, message: 'Retry' })).rejects.toThrow(
    /Unknown subagent/
  )
  const worker = new SubagentCoordinator({
    ...options,
    currentDepth: 2,
    parentRunId: child.runId
  })
  await expect(worker.wait({ runIds: [lead.runId] })).rejects.toThrow(/Unknown subagent/)
  expect(await nested.send({ runId: child.runId, message: 'Continue' })).toMatchObject({
    delivery: 'resumed',
    summary: 'Continued'
  })
  const reopened = new SubagentCoordinator({ ...options, parentRunId: 'turn-2' })
  expect(await reopened.list()).toHaveLength(4)
  expect(await reopened.send({ runId: child.runId, message: 'Review' })).toMatchObject({
    delivery: 'resumed',
    summary: 'Reviewed'
  })
})

it('user starts a new turn when a worker has a live update, then only the assigning turn can collect it', async () => {
  const options = await treeOptions()
  const release = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  const provider = createFauxChatProvider({
    responses: [
      fauxResponse([fauxToolCall('MessageParent', { message: 'Found a duplicate.' }, 'update-1')]),
      fauxResponse('Finished')
    ]
  })
  const root = new SubagentCoordinator({
    ...options,
    parentOrchestrationTools: ['WaitAgents', 'SendAgent'],
    profiles: [{ ...DEFAULT_SUBAGENT_PROFILES.explorer, allowedTools: ['Read', 'MessageParent'] }],
    provider: {
      ...provider,
      async stream(request) {
        if (provider.getState().callCount === 1) {
          ready.resolve()
          await release.promise
        }
        return provider.stream(request)
      }
    }
  })
  const next = new SubagentCoordinator({ ...options, delay: async () => {} })
  const [{ runId }] = (await root.spawn({ task: 'Inspect', background: true })).runs
  const request = { runIds: [runId], timeoutMs: 1000 }
  try {
    await ready.promise
    await next.waitForWorkerActivity(new AbortController().signal)
    expect(next.takeWorkerMessages()).toEqual([])
    expect(await root.runStore.listEvents(runId)).toContainEqual(
      expect.objectContaining({
        kind: 'progress',
        message: 'Found a duplicate.',
        payload: { source: 'MessageParent', kind: 'note' },
        toolCallId: 'update-1'
      })
    )
    const waiting = await next.wait(request, { receiveMessages: true })
    expect(waiting.messages).toBeUndefined()
    expect(waiting.timedOut).toBe(true)
    await root.waitForWorkerActivity(new AbortController().signal)
    expect((await root.wait(request, { receiveMessages: true })).messages).toEqual([
      { runId, message: 'Found a duplicate.', kind: 'note' }
    ])
    expect(root.takeWorkerMessages()).toEqual([])
    release.resolve()
    expect((await next.wait({ runIds: [runId] })).completed[0].summary).toBe('Finished')
  } finally {
    release.resolve()
    await root.drain()
  }
})

it('user collects updates when workers finish, then each message arrives once', async () => {
  const options = await treeOptions()
  const root = new SubagentCoordinator({
    ...options,
    parentOrchestrationTools: ['WaitAgents', 'SendAgent'],
    profiles: [{ ...DEFAULT_SUBAGENT_PROFILES.explorer, allowedTools: ['Read', 'MessageParent'] }],
    provider: createFauxChatProvider({
      responses: ['First', 'Second'].flatMap((message) => [
        fauxResponse([fauxToolCall('MessageParent', { message })]),
        fauxResponse('Finished')
      ])
    })
  })
  const launch = async (task: string) => {
    const [{ runId }] = (await root.spawn({ task, background: true })).runs
    await root.wait({ runIds: [runId] })
    return runId
  }
  const first = await launch('Inspect')
  const second = await launch('Verify')
  const wait = (id: string) => root.wait({ runIds: [id] }, { receiveMessages: true })
  expect((await wait(second)).messages).toEqual([
    { runId: second, kind: 'note', message: 'Second' }
  ])
  expect(root.takeWorkerMessages()).toEqual([{ runId: first, kind: 'note', message: 'First' }])
  expect((await wait(first)).messages).toBeUndefined()
  expect(root.hasWorkerMessages()).toBe(false)
})

it('user runs two workers when one tries to stop its peer, then the peer finishes', async () => {
  const options = await treeOptions()
  const release = Promise.withResolvers<void>()
  const root = new SubagentCoordinator({
    ...options,
    provider: {
      ...options.provider,
      async stream(request) {
        await release.promise
        return options.provider.stream(request)
      }
    }
  })
  const [lead, peer] = (
    await root.spawn({ agents: [{ task: 'Lead' }, { task: 'Review' }], background: true })
  ).runs
  const nested = new SubagentCoordinator({
    ...options,
    currentDepth: 1,
    parentRunId: lead.runId
  })
  try {
    const stopping = nested.stop({ runId: peer.runId })
    release.resolve()
    await expect(stopping).rejects.toThrow(/Unknown subagent/)
    expect(await root.wait({ runIds: [peer.runId] })).toMatchObject({
      completed: [{ runId: peer.runId, state: 'completed' }]
    })
  } finally {
    release.resolve()
    await root.drain()
  }
})
