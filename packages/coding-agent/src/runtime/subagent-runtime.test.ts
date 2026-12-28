import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type ChatProvider, type ProviderStreamPart, providerFinish } from '@mico/ai-providers'
import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxToolCall
} from '@mico/ai-providers/testing'
import type { SubagentStreamEvent, TurnStreamEvent } from '@mico/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'
import { WorktreePool } from '../agents/isolation/worktree-pool'
import { InMemorySubagentRunStore } from '../agents/orchestration'
import { createAgentSession, workspacePreset } from '../presets'
import { InMemorySessionStore } from '../session/memory-session-store'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import { type AgentHostEvent, createAgentHost } from './agent-host'
import { CodingAgent } from './coding-agent'
import { createTestModels, runAgentTurn } from './test-helpers'

afterEach(async () => {
  await removeTemporaryPaths()
})

function makeCustomProvider(stream: ChatProvider['stream']): ChatProvider {
  return { stream, getModelCapabilities: async () => null }
}

const RunIdOutputSchema = z.object({ runId: z.string().min(1) })

function parseRunId(output: string): string {
  return RunIdOutputSchema.parse(JSON.parse(output)).runId
}

async function* streamParts(...parts: ProviderStreamPart[]): AsyncIterable<ProviderStreamPart> {
  yield* parts
}

describe('runtime multi-agent orchestration wiring', () => {
  it('user delegates a batch when registration partly fails, then the model receives the surviving run and failed assignment', async () => {
    class PartialStore extends InMemorySubagentRunStore {
      override createRun(...args: Parameters<InMemorySubagentRunStore['createRun']>) {
        if (args[0].title === 'Audit') throw new Error('Cannot register worker')
        super.createRun(...args)
      }
    }
    const store = new PartialStore()
    let receipt = ''
    const session = await createAgentSession({
      ...workspacePreset,
      cwd: await createTemporaryWorkspace('mico-partial-batch-'),
      discoverGuidance: false,
      discoverSkills: false,
      approval: 'auto-approve',
      provider: createFauxChatProvider({
        responses: [
          fauxResponse([
            fauxToolCall('SpawnAgent', {
              agents: [
                { role: 'planner', title: 'Audit', task: 'Plan the audit' },
                { title: 'Inventory', task: 'List inputs' }
              ]
            })
          ]),
          (input) => {
            const message = input.messages.find((item) => item.role === 'tool')
            receipt = message?.role === 'tool' ? (message.parts[0]?.output ?? '') : ''
            return fauxResponse('Inventory collected.')
          }
        ]
      }),
      subagents: {
        store,
        provider: createFauxChatProvider({ responses: [fauxResponse('One input.')] })
      }
    })
    try {
      await session.prompt('Delegate the audit and inventory.')
      expect(JSON.parse(receipt)).toEqual({
        runs: [expect.objectContaining({ runId: expect.any(String), summary: 'One input.' })],
        launchErrors: [
          { index: 0, role: 'planner', title: 'Audit', error: 'Cannot register worker' }
        ]
      })
    } finally {
      await session.dispose()
    }
  })

  it('user spawns subagents in AgentHost when running a full turn, then turn stream and host events both emit subagent lifecycle', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-stream-')
    await writeFile(join(cwd, 'info.txt'), 'subagent-verified-data\n', 'utf8')

    const subagentProvider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'info.txt' }, 'sub-read')]),
        fauxResponse('Verified info.txt contains subagent-verified-data.')
      ]
    })
    const parentProvider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            {
              agents: [{ role: 'explorer', title: 'Check info.txt', task: 'Read info.txt' }]
            },
            'spawn-1'
          )
        ]),
        fauxResponse('Subagent confirmed info.txt.')
      ]
    })

    const runStore = new InMemorySubagentRunStore()
    const store = new InMemorySessionStore()
    const created = store.createSession({ cwd })
    const host = createAgentHost({
      store,
      models: createTestModels(parentProvider),
      requestApproval: async () => true,
      toolProfile: 'full',
      subagents: {
        provider: subagentProvider,
        store: runStore
      }
    })

    const turnSubagentEvents: SubagentStreamEvent[] = []
    const hostSubagentEvents: Array<Extract<AgentHostEvent, { type: 'subagent.event' }>> = []
    const finished = Promise.withResolvers<void>()

    const unsubscribe = host.subscribe((event) => {
      if (event.type === 'turn.stream' && event.event.type === 'subagent') {
        turnSubagentEvents.push(event.event.event)
      } else if (event.type === 'subagent.event') {
        hostSubagentEvents.push(event)
      } else if (event.type === 'turn.stream' && event.event.type === 'finish') {
        finished.resolve()
      }
    })

    try {
      await host.submit({
        type: 'turn.start',
        sessionId: created.id,
        text: 'Inspect info.txt using a subagent'
      })
      await finished.promise

      expect(turnSubagentEvents.some((e) => e.type === 'run_snapshot')).toBe(true)
      expect(turnSubagentEvents.some((e) => e.type === 'event' && e.event.kind === 'spawned')).toBe(
        true
      )
      expect(
        turnSubagentEvents.some((e) => e.type === 'event' && e.event.kind === 'completed')
      ).toBe(true)
      expect(hostSubagentEvents.length).toBeGreaterThanOrEqual(turnSubagentEvents.length)
      expect(hostSubagentEvents.every((e) => e.sessionId === created.id)).toBe(true)

      const storedRuns = runStore.listRuns({ sessionId: created.id })
      expect(storedRuns).toHaveLength(1)
      expect(storedRuns[0]?.state).toBe('completed')
      expect(storedRuns[0]?.summary).toContain('subagent-verified-data')
    } finally {
      unsubscribe()
      await host.dispose()
    }
  })

  it('user spawns a background subagent when it finishes mid-turn, then completion notice injects as non-mutating tail context on next step', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-bg-notice-')
    await writeFile(join(cwd, 'a.txt'), 'hello\n', 'utf8')

    const bgGate = Promise.withResolvers<void>()
    const bgSettled = Promise.withResolvers<void>()
    let parentStep = 0

    const subagentProvider = makeCustomProvider(async () => {
      await bgGate.promise
      return streamParts(
        { type: 'text-delta', id: 't1', delta: 'BG_FINDING_ALPHA' },
        providerFinish({ reason: 'stop' })
      )
    })

    const parentProvider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        () => {
          parentStep += 1
          return fauxResponse([
            fauxToolCall(
              'SpawnAgent',
              {
                role: 'explorer',
                title: 'Async audit',
                task: 'Audit asynchronously',
                background: true
              },
              'spawn-bg'
            )
          ])
        },
        () => {
          parentStep += 1
          return fauxResponse([fauxToolCall('Read', { file_path: 'a.txt' }, 'read-a')])
        },
        () => {
          parentStep += 1
          return fauxResponse('Saw background completion notice.')
        }
      ]
    })

    const runStore = new InMemorySubagentRunStore()
    const session = await createAgentSession({
      ...workspacePreset,
      discoverGuidance: false,
      discoverSkills: false,
      provider: parentProvider,
      cwd,
      approval: 'auto-approve',
      operations: {
        read: {
          async readWindow() {
            // Release background worker while Step 2's Read executes so it settles before Step 3 prepares.
            bgGate.resolve()
            await bgSettled.promise
            return { text: 'hello\n', linesReturned: 1, hasMore: false }
          }
        }
      },
      subagents: {
        provider: subagentProvider,
        store: runStore,
        eventSink: {
          emit(event) {
            if (event.type === 'run_snapshot' && event.run.state === 'completed') {
              bgSettled.resolve()
            }
          }
        }
      }
    })

    try {
      const result = await session.prompt('Launch background audit and inspect a.txt')
      expect(parentStep).toBe(3)
      expect(result.text).toBe('Saw background completion notice.')

      const requests = parentProvider.getState().requests
      expect(requests).toHaveLength(3)
      const step3Serialized = JSON.stringify(requests[2]?.messages)
      expect(step3Serialized).toContain('[Background subagent settled: explorer')
      expect(step3Serialized).toContain('BG_FINDING_ALPHA')
      // Earlier prefix messages from step 1 stayed byte-identical (non-mutating tail injection).
      expect(requests[2]?.messages.slice(0, requests[0]?.messages.length)).toEqual(
        requests[0]?.messages
      )
      // Durable persisted conversation transcript stays free of transient runtime notices.
      expect(JSON.stringify(session.getMessages())).not.toContain('BG_FINDING_ALPHA')
    } finally {
      await session.dispose()
    }
  })

  it('user waits for a background report when resuming the worker, then each result reaches the parent once', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-notice-')
    await writeFile(join(cwd, 'a.txt'), 'read while waiting')
    const release = Promise.withResolvers<void>()
    const resumed = Promise.withResolvers<void>()
    const runId = 'run_explorer_report'
    const worker = createFauxChatProvider({
      responses: [fauxResponse('FIRST_FINDING'), fauxResponse('RESUMED_FINDING')]
    })
    const parent = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('SpawnAgent', { role: 'explorer', task: 'Inspect', background: true })
        ]),
        () => {
          release.resolve()
          return fauxResponse([fauxToolCall('WaitAgents', { runIds: [runId] })])
        },
        fauxResponse([fauxToolCall('SendAgent', { runId, message: 'Continue', wait: false })]),
        fauxResponse([fauxToolCall('Read', { file_path: 'a.txt' })]),
        fauxResponse('Done')
      ]
    })
    const session = await createAgentSession({
      ...workspacePreset,
      cwd,
      discoverGuidance: false,
      discoverSkills: false,
      provider: parent,
      approval: 'auto-approve',
      operations: {
        read: {
          async readWindow() {
            await resumed.promise
            return { text: 'read while waiting', linesReturned: 1, hasMore: false }
          }
        }
      },
      subagents: {
        createRunId: () => runId,
        // Separate settlements can share a millisecond.
        now: () => 1_000,
        provider: makeCustomProvider(async (input) => {
          await release.promise
          return worker.stream(input)
        }),
        eventSink: {
          emit(event) {
            if (event.type === 'run_snapshot' && event.run.summary === 'RESUMED_FINDING') {
              resumed.resolve()
            }
          }
        }
      }
    })
    try {
      await session.prompt('Wait for the first result and resume in the background')
      const requests = parent.getState().requests
      const afterWait = requests[2]?.messages ?? []
      expect(JSON.stringify(afterWait.filter((message) => message.role === 'tool'))).toContain(
        'FIRST_FINDING'
      )
      expect(JSON.stringify(afterWait)).not.toContain('[Background subagent settled:')
      const lastRequest = JSON.stringify(requests.at(-1)?.messages)
      expect(lastRequest.match(/FIRST_FINDING/g)).toHaveLength(1)
      expect(lastRequest.match(/RESUMED_FINDING/g)).toHaveLength(1)
    } finally {
      await session.dispose()
    }
  })

  it('user compacts parent session when a subagent already ran, then SendAgent still resumes the subagent with full persisted history', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-compact-persist-')
    let capturedRunId = ''
    const workerRequests: string[] = []

    const subagentProvider = makeCustomProvider(async (input) => {
      workerRequests.push(JSON.stringify(input.messages))
      if (workerRequests.length === 1) {
        return streamParts(
          { type: 'text-delta', id: 'w1', delta: 'INITIAL_MEMORY_TOKEN_77' },
          providerFinish({ reason: 'stop' })
        )
      }
      return streamParts(
        { type: 'text-delta', id: 'w2', delta: 'RESUMED_AFTER_PARENT_COMPACT' },
        providerFinish({ reason: 'stop' })
      )
    })

    const parentProvider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('SpawnAgent', { role: 'explorer', task: 'Remember token 77' }, 'spawn-c1')
        ]),
        (input) => {
          const toolMsg = input.messages.find((msg) => msg.role === 'tool')
          const rawOutput = toolMsg?.role === 'tool' ? (toolMsg.parts[0]?.output ?? '') : ''
          capturedRunId = parseRunId(rawOutput)
          return fauxResponse('Turn 1 complete.')
        },
        fauxResponse('<summary>Parent history compacted.</summary>'),
        () =>
          fauxResponse([
            fauxToolCall(
              'SendAgent',
              { runId: capturedRunId, message: 'Continue after compaction', wait: true },
              'send-after-compact'
            )
          ]),
        fauxResponse('Resumed subagent after compaction.')
      ]
    })

    const session = await createAgentSession({
      ...workspacePreset,
      discoverGuidance: false,
      discoverSkills: false,
      provider: parentProvider,
      cwd,
      approval: 'auto-approve',
      subagents: {
        provider: subagentProvider
      }
    })

    try {
      await session.prompt('Run initial explorer')
      expect(capturedRunId).toMatch(/^run_explorer_/)

      const compactResult = await session.compact({ keepRecentTokens: 0 })
      expect(compactResult.compacted).toBe(true)

      const turn2 = await session.prompt('Resume the previous explorer')
      expect(turn2.text).toBe('Resumed subagent after compaction.')
      expect(turn2.toolTraces[0]?.toolName).toBe('SendAgent')
      expect(turn2.toolTraces[0]?.isError).toBe(false)
      expect(turn2.toolTraces[0]?.output).toContain('RESUMED_AFTER_PARENT_COMPACT')
      // Resumed worker still saw its pre-compaction history verbatim.
      expect(workerRequests).toHaveLength(2)
      expect(workerRequests[1]).toContain('INITIAL_MEMORY_TOKEN_77')
    } finally {
      await session.dispose()
    }
  })

  it('user cancels a wait when a worker is active, then its report survives a failed parent request', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-abort-survive-')
    const bgStarted = Promise.withResolvers<void>()
    const bgRelease = Promise.withResolvers<void>()
    let bgAbortedDuringTurnCancel = false
    let bgCompletedRunId = ''

    const subagentProvider = makeCustomProvider(async (input) => {
      bgStarted.resolve()
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          bgAbortedDuringTurnCancel = true
          reject(new Error('bg aborted'))
        }
        input.signal.addEventListener('abort', onAbort, { once: true })
        void bgRelease.promise.then(() => {
          input.signal.removeEventListener('abort', onAbort)
          resolve()
        })
      })
      return streamParts(
        { type: 'text-delta', id: 'bg', delta: 'SURVIVED_CANCEL' },
        providerFinish({ reason: 'stop' })
      )
    })

    const waitStarted = Promise.withResolvers<void>()
    const parentProvider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            { role: 'explorer', task: 'Long background job', background: true },
            'spawn-bg-1'
          )
        ]),
        (input) => {
          const toolMsg = input.messages.find((msg) => msg.role === 'tool')
          const rawOutput = toolMsg?.role === 'tool' ? (toolMsg.parts[0]?.output ?? '') : ''
          bgCompletedRunId = parseRunId(rawOutput)
          return fauxResponse([
            fauxToolCall('WaitAgents', { runIds: [bgCompletedRunId] }, 'wait-bg-1')
          ])
        },
        fauxError(new Error('Provider unavailable')),
        fauxResponse('Report received'),
        fauxResponse('Next turn')
      ]
    })

    const store = new InMemorySessionStore()
    const created = store.createSession({ cwd })
    const agent = new CodingAgent({
      runtime: store,
      models: createTestModels(parentProvider),
      maxAttempts: 1,
      getTitleOptions: () => ({ enabled: false, instructions: '' }),
      requestApproval: async () => true,
      toolProfile: 'full',
      subagents: {
        provider: subagentProvider
      }
    })

    const events: TurnStreamEvent[] = []
    const cancelled = Promise.withResolvers<void>()
    const bgSettledAfterCancel = Promise.withResolvers<void>()
    const unsub = agent.subscribeSubagentEvents((_sid, event) => {
      if (event.type === 'run_snapshot' && event.run.state === 'completed') {
        bgSettledAfterCancel.resolve()
      }
    })

    try {
      agent.startTurn(
        {
          ownerId: 'owner-1',
          request: {
            sessionId: created.id,
            requestId: 'req-abort',
            userMessage: { role: 'user', parts: [{ type: 'text', text: 'Run bg and wait' }] }
          }
        },
        (event) => {
          events.push(event)
          if (event.type === 'cancelled') cancelled.resolve()
        },
        undefined,
        {
          onAgentEvent: (agentEvent) => {
            if (
              agentEvent.type === 'tool_execution_start' &&
              agentEvent.call.toolName === 'WaitAgents'
            ) {
              waitStarted.resolve()
            }
          }
        }
      )

      await bgStarted.promise
      await waitStarted.promise
      await agent.abortTurn({ ownerId: 'owner-1', requestId: 'req-abort' })
      await cancelled.promise

      // Foreground WaitAgents cancelled cleanly, while the background worker remained alive!
      expect(bgAbortedDuringTurnCancel).toBe(false)
      const coordinator = agent.getSubagentCoordinator(created.id)
      expect(coordinator?.activeWorkerCount).toBe(1)

      // Releasing background worker allows it to finish cleanly even after the foreground turn ended.
      bgRelease.resolve()
      await bgSettledAfterCancel.promise
      const runs = await agent.listSubagentRuns(created.id)
      expect(runs.find((run) => run.runId === bgCompletedRunId)?.state).toBe('completed')

      await runAgentTurn(agent, created.id, 'req-fail', 'Check background report')
      await runAgentTurn(agent, created.id, 'req-retry', 'Try again')
      await runAgentTurn(agent, created.id, 'req-next', 'Continue')
      const requests = parentProvider.getState().requests
      expect(requests).toHaveLength(5)
      expect(JSON.stringify(requests[2]?.messages)).toContain('SURVIVED_CANCEL')
      expect(JSON.stringify(requests[3]?.messages)).toContain('SURVIVED_CANCEL')
      expect(JSON.stringify(requests[4]?.messages)).not.toContain('SURVIVED_CANCEL')
    } finally {
      unsub()
      await agent.drain()
      agent.dispose()
    }
  })

  it('user submits AgentHost subagent.control commands when managing workers, then steer, wrap_up, abort, resume, merge, discard, and drain work', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-ctrl-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-ctrl-pool-')
    await writeFile(join(mainCwd, 'alpha.ts'), 'export const a = 1\n', 'utf8')
    await writeFile(join(mainCwd, 'beta.ts'), 'export const b = 1\n', 'utf8')
    await writeFile(join(mainCwd, 'notes.txt'), 'readonly\n', 'utf8')

    const worktreePool = new WorktreePool({ mainCwd, poolRootDir })
    const steerStarted = Promise.withResolvers<void>()
    const steerGate = Promise.withResolvers<void>()
    const abortStarted = Promise.withResolvers<void>()
    const wrapStarted = Promise.withResolvers<void>()
    const wrapGate = Promise.withResolvers<void>()
    const drainStarted = Promise.withResolvers<void>()

    const subagentProvider = makeCustomProvider(async (input) => {
      const serialized = JSON.stringify(input.messages)

      if (serialized.includes('RESUME_FOLLOWUP')) {
        return streamParts(
          { type: 'text-delta', id: 'rf', delta: 'RESUMED_VIA_CONTROL' },
          providerFinish({ reason: 'stop' })
        )
      }

      if (serialized.includes('STEER_JOB')) {
        if (!serialized.includes('tool-result')) {
          steerStarted.resolve()
          await steerGate.promise
          return streamParts(
            {
              type: 'tool-input-available',
              toolCallId: 'steer-r1',
              toolName: 'Read',
              input: { file_path: 'notes.txt' }
            },
            providerFinish({ reason: 'tool-calls' })
          )
        }
        const sawSteer = serialized.includes('FOCUS_ON_BETA')
        return streamParts(
          { type: 'text-delta', id: 'st', delta: sawSteer ? 'STEERED_OK' : 'NO_STEER' },
          providerFinish({ reason: 'stop' })
        )
      }

      if (serialized.includes('WRAP_JOB')) {
        if (!serialized.includes('tool-result')) {
          wrapStarted.resolve()
          await wrapGate.promise
          return streamParts(
            {
              type: 'tool-input-available',
              toolCallId: 'wrap-r1',
              toolName: 'Read',
              input: { file_path: 'notes.txt' }
            },
            providerFinish({ reason: 'tool-calls' })
          )
        }
        return streamParts(
          { type: 'text-delta', id: 'wp', delta: 'WRAPPED_UP_SUMMARY' },
          providerFinish({ reason: 'stop' })
        )
      }

      if (serialized.includes('ABORT_JOB')) {
        abortStarted.resolve()
        await new Promise<void>((_resolve, reject) => {
          input.signal.addEventListener('abort', () => reject(new Error('stopped by control')), {
            once: true
          })
        })
        return streamParts(providerFinish({ reason: 'stop' }))
      }

      if (serialized.includes('DRAIN_JOB')) {
        drainStarted.resolve()
        await new Promise<void>((_resolve, reject) => {
          input.signal.addEventListener('abort', () => reject(new Error('drained by host')), {
            once: true
          })
        })
        return streamParts(providerFinish({ reason: 'stop' }))
      }

      if (serialized.includes('MERGE_ALPHA')) {
        if (!serialized.includes('tool-result')) {
          return streamParts(
            {
              type: 'tool-input-available',
              toolCallId: 'w-alpha',
              toolName: 'Write',
              input: { file_path: 'alpha.ts', content: 'export const a = 2\n' }
            },
            providerFinish({ reason: 'tool-calls' })
          )
        }
        return streamParts(
          { type: 'text-delta', id: 'ma', delta: 'Updated alpha.ts' },
          providerFinish({ reason: 'stop' })
        )
      }

      if (serialized.includes('DISCARD_BETA')) {
        if (!serialized.includes('tool-result')) {
          return streamParts(
            {
              type: 'tool-input-available',
              toolCallId: 'w-beta',
              toolName: 'Write',
              input: { file_path: 'beta.ts', content: 'export const b = 999\n' }
            },
            providerFinish({ reason: 'tool-calls' })
          )
        }
        return streamParts(
          { type: 'text-delta', id: 'db', delta: 'Updated beta.ts' },
          providerFinish({ reason: 'stop' })
        )
      }

      return streamParts(
        { type: 'text-delta', id: 'def', delta: 'DONE_DEFAULT' },
        providerFinish({ reason: 'stop' })
      )
    })

    const parentProvider = createFauxChatProvider({
      responses: [fauxResponse('Coordinator initialized.')]
    })

    const store = new InMemorySessionStore()
    const created = store.createSession({ cwd: mainCwd })
    const host = createAgentHost({
      store,
      models: createTestModels(parentProvider),
      requestApproval: async () => true,
      toolProfile: 'full',
      subagents: {
        provider: subagentProvider,
        worktreePool
      }
    })

    const finished = Promise.withResolvers<void>()
    const unsubscribe = host.subscribe((event) => {
      if (event.type === 'turn.stream' && event.event.type === 'finish') {
        finished.resolve()
      }
    })

    try {
      // Turn 1 initializes the session's SubagentCoordinator.
      await host.submit({
        type: 'turn.start',
        sessionId: created.id,
        approvalMode: 'auto',
        text: 'Initialize session'
      })
      await finished.promise

      const coordinator = host.agent.getSubagentCoordinator(created.id)
      if (!coordinator) throw new Error('Expected session SubagentCoordinator.')

      // 1. Steer a live background worker, then resume it once settled.
      const steerSpawn = await coordinator.spawn({
        role: 'explorer',
        task: 'STEER_JOB',
        background: true
      })
      const steerRunId = steerSpawn.runs[0].runId
      await steerStarted.promise
      const steerRes = await host.submit({
        type: 'subagent.control',
        action: 'steer',
        sessionId: created.id,
        runId: steerRunId,
        message: 'FOCUS_ON_BETA',
        wait: false
      })
      if (steerRes.type !== 'subagent.controlled' || steerRes.outcome.action !== 'steer') {
        throw new Error('Expected subagent.controlled steer outcome.')
      }
      expect(steerRes.outcome.result.delivery).toBe('steered')
      steerGate.resolve()
      const steerWaited = await coordinator.wait({ runIds: [steerRunId] })
      expect(steerWaited.completed[0]?.summary).toBe('STEERED_OK')

      const resumeRes = await host.submit({
        type: 'subagent.control',
        action: 'resume',
        sessionId: created.id,
        runId: steerRunId,
        message: 'RESUME_FOLLOWUP',
        wait: true
      })
      if (resumeRes.type !== 'subagent.controlled' || resumeRes.outcome.action !== 'resume') {
        throw new Error('Expected subagent.controlled resume outcome.')
      }
      expect(resumeRes.outcome.result.delivery).toBe('resumed')
      expect(resumeRes.outcome.result.summary).toBe('RESUMED_VIA_CONTROL')

      // 2. Wrap up a live worker cleanly.
      const wrapSpawn = await coordinator.spawn({
        role: 'explorer',
        task: 'WRAP_JOB',
        background: true
      })
      const wrapRunId = wrapSpawn.runs[0].runId
      await wrapStarted.promise
      const wrapPromise = host.submit({
        type: 'subagent.control',
        action: 'wrap_up',
        sessionId: created.id,
        runId: wrapRunId,
        reason: 'User requested wrap-up'
      })
      wrapGate.resolve()
      const wrapRes = await wrapPromise
      if (wrapRes.type !== 'subagent.controlled' || wrapRes.outcome.action !== 'wrap_up') {
        throw new Error('Expected subagent.controlled wrap_up outcome.')
      }
      expect(wrapRes.outcome.result.mode).toBe('wrap_up')
      expect(wrapRes.outcome.result.summary).toBe('WRAPPED_UP_SUMMARY')

      // 3. Abort a live worker immediately.
      const abortSpawn = await coordinator.spawn({
        role: 'explorer',
        task: 'ABORT_JOB',
        background: true
      })
      const abortRunId = abortSpawn.runs[0].runId
      await abortStarted.promise
      const abortRes = await host.submit({
        type: 'subagent.control',
        action: 'abort',
        sessionId: created.id,
        runId: abortRunId,
        reason: 'User aborted'
      })
      if (abortRes.type !== 'subagent.controlled' || abortRes.outcome.action !== 'abort') {
        throw new Error('Expected subagent.controlled abort outcome.')
      }
      expect(abortRes.outcome.result.state).toBe('aborted')

      // 4. Manual worktree merge and discard via subagent.control.
      const mergeSpawn = await coordinator.spawn({
        role: 'coder',
        task: 'MERGE_ALPHA',
        ownedPaths: ['alpha.ts'],
        mergePolicy: 'manual'
      })
      const mergeRunId = mergeSpawn.runs[0].runId
      expect(mergeSpawn.runs[0].state).toBe('waiting_merge')
      expect(await readFile(join(mainCwd, 'alpha.ts'), 'utf8')).toBe('export const a = 1\n')

      const mergeRes = await host.submit({
        type: 'subagent.control',
        action: 'merge_worktree',
        sessionId: created.id,
        runId: mergeRunId
      })
      if (mergeRes.type !== 'subagent.controlled' || mergeRes.outcome.action !== 'merge_worktree') {
        throw new Error('Expected subagent.controlled merge_worktree outcome.')
      }
      expect(mergeRes.outcome.result.committed).toBe(true)
      expect(mergeRes.outcome.result.run.state).toBe('merged')
      expect(await readFile(join(mainCwd, 'alpha.ts'), 'utf8')).toBe('export const a = 2\n')

      const discardSpawn = await coordinator.spawn({
        role: 'coder',
        task: 'DISCARD_BETA',
        ownedPaths: ['beta.ts'],
        mergePolicy: 'manual'
      })
      const discardRunId = discardSpawn.runs[0].runId
      const discardRes = await host.submit({
        type: 'subagent.control',
        action: 'discard_worktree',
        sessionId: created.id,
        runId: discardRunId,
        reason: 'Not needed'
      })
      if (
        discardRes.type !== 'subagent.controlled' ||
        discardRes.outcome.action !== 'discard_worktree'
      ) {
        throw new Error('Expected subagent.controlled discard_worktree outcome.')
      }
      expect(discardRes.outcome.result.discarded).toBe(true)
      expect(discardRes.outcome.result.run.state).toBe('discarded')
      expect(await readFile(join(mainCwd, 'beta.ts'), 'utf8')).toBe('export const b = 1\n')

      // 5. CodingAgent.drain() drains active background workers cleanly.
      const drainSpawn = await coordinator.spawn({
        role: 'explorer',
        task: 'DRAIN_JOB',
        background: true
      })
      await drainStarted.promise
      expect(coordinator.activeWorkerCount).toBe(1)

      await host.drain()
      expect(coordinator.activeWorkerCount).toBe(0)
      const drainedRuns = await host.agent.listSubagentRuns(created.id)
      expect(drainedRuns.find((r) => r.runId === drainSpawn.runs[0].runId)?.state).toBe('aborted')
    } finally {
      unsubscribe()
      await host.dispose()
      await worktreePool.cleanupAll()
    }
  })

  it('user supplies SessionStore.subagentRuns or legacy policy fields when running turns, then store wires and disableResearch gates tools', async () => {
    const cwd = await createTemporaryWorkspace('mico-subagent-store-compat-')
    const customRunStore = new InMemorySubagentRunStore()
    const baseStore = new InMemorySessionStore()
    const created = baseStore.createSession({ cwd })
    const storeWithSubagentRuns = Object.assign(baseStore, { subagentRuns: customRunStore })

    const roleProvider = createFauxChatProvider({
      responses: [fauxResponse('CUSTOM_ROLE_RESULT')]
    })
    const parentProvider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            { role: 'security-audit', task: 'Audit workspace security' },
            'spawn-legacy-role'
          )
        ]),
        fauxResponse('Audit complete.'),
        fauxResponse('Disabled turn complete.')
      ]
    })

    let disableResearch = false
    const host = createAgentHost({
      runtime: storeWithSubagentRuns,
      models: createTestModels(parentProvider),
      requestApproval: async () => true,
      toolProfile: 'full',
      resolveTurnPolicy: () => ({
        disableResearch,
        researchRoles: [
          {
            id: 'security-audit',
            name: 'Security Audit',
            instructions: 'Check security boundaries.'
          }
        ],
        resolveResearchProvider: (roleId) =>
          roleId === 'security-audit'
            ? { provider: roleProvider, modelKey: 'audit-model' }
            : undefined
      })
    })

    let turnDone = Promise.withResolvers<void>()
    const unsubscribe = host.subscribe((event) => {
      if (event.type === 'turn.stream' && event.event.type === 'finish') {
        turnDone.resolve()
      }
    })

    try {
      await host.submit({
        type: 'turn.start',
        sessionId: created.id,
        text: 'Run legacy security-audit role'
      })
      await turnDone.promise

      const persisted = customRunStore.listRuns({ sessionId: created.id })
      expect(persisted).toHaveLength(1)
      expect(persisted[0]?.role).toBe('security-audit')
      expect(persisted[0]?.summary).toBe('CUSTOM_ROLE_RESULT')

      // When disableResearch is true in policy, subagent tools are omitted on that turn.
      disableResearch = true
      turnDone = Promise.withResolvers<void>()
      await host.submit({
        type: 'turn.start',
        sessionId: created.id,
        text: 'Run without subagents'
      })
      await turnDone.promise

      const disabledReqTools = parentProvider
        .getState()
        .requests.at(-1)
        ?.tools?.map((tool) => tool.name)
      expect(disabledReqTools).not.toContain('SpawnAgent')
      expect(disabledReqTools).not.toContain('SendAgent')
      expect(disabledReqTools).not.toContain('WaitAgents')
      expect(disabledReqTools).not.toContain('StopAgent')
    } finally {
      unsubscribe()
      await host.dispose()
    }
  })

  it('user excludes WaitAgents when SpawnAgent and SendAgent stay active, then background completion still wakes the parent reactively', async () => {
    const cwd = await createTemporaryWorkspace('mico-wakeup-no-wait-')
    const release = Promise.withResolvers<void>()
    const settled = Promise.withResolvers<void>()
    let workerToolNames: string[] = []
    const workerProvider = makeCustomProvider(async (input) => {
      workerToolNames = (input.tools ?? []).map((tool) => tool.name)
      await release.promise
      return streamParts(
        { type: 'text-delta', id: 'w1', delta: 'REACTIVE_WAKEUP_NO_WAIT' },
        providerFinish({ reason: 'stop' })
      )
    })
    const parentProvider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            { role: 'explorer', task: 'Inspect asynchronously', background: true },
            'spawn-no-wait'
          )
        ]),
        () => {
          release.resolve()
          return fauxResponse('Working while background finishes.')
        },
        fauxResponse('Received reactive wakeup without WaitAgents.')
      ]
    })

    const store = new InMemorySessionStore()
    const created = store.createSession({ cwd })
    const agent = new CodingAgent({
      runtime: store,
      models: createTestModels(parentProvider),
      getTitleOptions: () => ({ enabled: false, instructions: '' }),
      requestApproval: async () => true,
      toolProfile: 'full',
      resolveTurnPolicy: () => ({
        onlyBuiltInTools: ['Read', 'SpawnAgent', 'SendAgent', 'StopAgent']
      }),
      subagents: {
        provider: workerProvider,
        eventSink: {
          emit(event) {
            if (event.type === 'run_snapshot' && event.run.state === 'completed') settled.resolve()
          }
        }
      }
    })

    try {
      const events = await runAgentTurn(agent, created.id, 'req-no-wait', 'Launch async work')
      await settled.promise
      expect(events.at(-1)).toMatchObject({ type: 'finish' })
      const requests = parentProvider.getState().requests
      expect(requests).toHaveLength(3)
      expect(requests[0]?.tools?.map((tool) => tool.name)).not.toContain('WaitAgents')
      expect(workerToolNames).toContain('MessageParent')
      expect(JSON.stringify(requests[2]?.messages)).toContain('REACTIVE_WAKEUP_NO_WAIT')
    } finally {
      release.resolve()
      await agent.drain()
      agent.dispose()
    }
  })

  it('user steers when a foreground parallel SpawnAgent batch is running, then workers promote non-destructively and wake the parent on completion', async () => {
    const cwd = await createTemporaryWorkspace('mico-steer-fg-batch-')
    const started: string[] = []
    const bothStarted = Promise.withResolvers<void>()
    const releaseWorkers = Promise.withResolvers<void>()

    const workerProvider = makeCustomProvider(async (input) => {
      const serialized = JSON.stringify(input.messages)
      const label = serialized.includes('JOB_ONE') ? 'ONE' : 'TWO'
      started.push(label)
      if (started.length === 2) bothStarted.resolve()
      await releaseWorkers.promise
      return streamParts(
        { type: 'text-delta', id: `w-${label}`, delta: `PROMOTED_RESULT_${label}` },
        providerFinish({ reason: 'stop' })
      )
    })

    const parentProvider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall(
            'SpawnAgent',
            {
              agents: [
                { role: 'explorer', task: 'Run JOB_ONE' },
                { role: 'explorer', task: 'Run JOB_TWO' }
              ]
            },
            'spawn-fg-batch'
          )
        ]),
        () => {
          releaseWorkers.resolve()
          return fauxResponse('Acknowledged steering while workers finish.')
        },
        fauxResponse('First promoted worker reported back.'),
        fauxResponse('All promoted workers reported back.')
      ]
    })

    const store = new InMemorySessionStore()
    const created = store.createSession({ cwd })
    const agent = new CodingAgent({
      runtime: store,
      models: createTestModels(parentProvider),
      getTitleOptions: () => ({ enabled: false, instructions: '' }),
      requestApproval: async () => true,
      toolProfile: 'full',
      subagents: {
        provider: workerProvider
      }
    })

    try {
      const requestId = 'req-steer-fg'
      const turn = runAgentTurn(agent, created.id, requestId, 'Run two parallel explorations')
      await bothStarted.promise

      agent.steerTurn({
        ownerId: 'window-1',
        request: {
          sessionId: created.id,
          requestId,
          id: 'steer-fg-1',
          text: 'Prioritize edge cases when synthesizing'
        }
      })

      const events = await turn
      expect(events.at(-1)).toMatchObject({ type: 'finish' })
      const requests = parentProvider.getState().requests
      expect(requests.length).toBeGreaterThanOrEqual(3)
      // Step 2 immediately saw the promoted SpawnAgent result AND the user's steering message.
      const step2Messages = requests[1]?.messages ?? []
      expect(JSON.stringify(step2Messages)).toContain('Prioritize edge cases when synthesizing')
      const spawnToolMsg = step2Messages.find((msg) => msg.role === 'tool')
      const spawnOutput =
        spawnToolMsg?.role === 'tool' ? JSON.parse(spawnToolMsg.parts[0]?.output ?? '{}') : {}
      expect(spawnOutput).toMatchObject({
        runs: [
          { status: 'running_in_background', promotedToBackground: true },
          { status: 'running_in_background', promotedToBackground: true }
        ]
      })
      // Both workers completed cleanly in background and delivered their results via reactive wakeup.
      const allRequestsText = JSON.stringify(requests.map((req) => req.messages))
      expect(allRequestsText).toContain('PROMOTED_RESULT_ONE')
      expect(allRequestsText).toContain('PROMOTED_RESULT_TWO')
      const runs = await agent.listSubagentRuns(created.id)
      expect(runs.map((run) => run.state)).toEqual(['completed', 'completed'])
    } finally {
      releaseWorkers.resolve()
      await agent.drain()
      agent.dispose()
    }
  })
})
