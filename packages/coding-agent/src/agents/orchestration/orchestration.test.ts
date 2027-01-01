import { ChildProcess } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  type ChatProvider,
  type ChatProviderMessage,
  type ChatProviderStreamInput,
  type JsonObject,
  type ProviderStreamPart,
  providerFinish
} from '@mico/ai-providers'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import {
  DEFAULT_AGENT_SETTINGS,
  DEFAULT_SUBAGENT_PROFILES,
  type SubagentProfile,
  type SubagentStreamEvent
} from '@mico/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { createBashTool } from '../../tools/shell/bash-tool'
import { defineAgentTool, registerTool } from '../../tools/core/contract'
import { createEditTool } from '../../tools/filesystem/edit-tool'
import { createReadTool } from '../../tools/filesystem/read-tool'
import { createGlobTool, createGrepTool } from '../../tools/filesystem/search-tool'
import { createWriteTool } from '../../tools/filesystem/write-tool'
import { TurnObservations } from '../../context/observations/projection-state'
import { createReadToolResult } from '../../tools/context/read-tool-result'
import { defaultShellAnalyzer } from '../../governance/shell'
import { ToolRegistry, type ToolRegistryOptions } from '../../tools/core/registry'
import { FileLeaseRegistry } from '../isolation/file-leases/registry'
import { computeWorkspaceTreeHash } from '../isolation/worktree-pool/hash'
import { InMemorySubagentRunStore } from './state/in-memory-run-store'
import { createSubagentTools } from './tools'
import { createInMemoryTaskGraphStore } from '../../tools/tasks/task-graph-tool'
import { WorktreePool } from '../isolation/worktree-pool/pool'
import { SubagentCoordinator } from './coordinator'
import { createSessionRuntimeState } from '../../runtime/session/runtime'
import { ensureSubagentTreeState } from '../../runtime/session/subagent-state'
import { createWorkspaceTools } from '../../runtime/tools/workspace-tools'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'

afterEach(() => {
  vi.useRealTimers()
  return removeTemporaryPaths()
})

function makeProvider(stream: ChatProvider['stream']): ChatProvider {
  return { stream, getModelCapabilities: async () => null }
}

class FailingRunStore extends InMemorySubagentRunStore {
  override createRun(...args: Parameters<InMemorySubagentRunStore['createRun']>) {
    if (args[0].task === 'Fail') throw new Error('Cannot save worker')
    super.createRun(...args)
  }
}

async function* streamParts(...parts: ProviderStreamPart[]): AsyncIterable<ProviderStreamPart> {
  yield* parts
}

function textChunk(delta: string, id = 't1'): ProviderStreamPart {
  return { type: 'text-delta', id, delta }
}

function toolCallChunk(
  toolCallId: string,
  toolName: string,
  input: JsonObject
): ProviderStreamPart {
  return { type: 'tool-input-available', toolCallId, toolName, input }
}

function finishPart(reason: 'stop' | 'tool-calls' | 'length' = 'stop'): ProviderStreamPart {
  return providerFinish({ reason })
}

function collectTextFromRequest(request: ChatProviderStreamInput): string {
  const texts: string[] = []
  for (const message of request.messages) {
    for (const part of message.parts) {
      if (part.type === 'text') texts.push(part.text)
    }
  }
  return texts.join('\n')
}

function buildParentRegistry(
  cwd: string,
  includeWrites = false,
  registryOptions: ToolRegistryOptions = {}
) {
  const observations = new TurnObservations()
  const tools = [
    registerTool(createReadTool()),
    registerTool(createGlobTool()),
    registerTool(createGrepTool()),
    registerTool(createReadToolResult(observations))
  ]
  if (includeWrites) {
    tools.push(registerTool(createWriteTool()), registerTool(createEditTool()))
  }
  return {
    observations,
    registry: new ToolRegistry(cwd, tools, registryOptions)
  }
}

describe('SubagentCoordinator fork stagger, depth/cap, parallel reads, background/promotion, steering, and worktree lifecycle', () => {
  it('user delegates a long investigation when limits are off, then a reader finishes naturally and honors explicit assignment limits', async () => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-reader-')
    await writeFile(join(cwd, 'input.txt'), 'evidence')
    const { registry } = buildParentRegistry(cwd)
    let step = 0
    const coordinator = new SubagentCoordinator({
      sessionId: 'reader',
      parentRegistry: registry,
      turnLimits: { unlimitedReaderSteps: true, unlimitedWorkerTime: true },
      provider: makeProvider(async (request) => {
        await vi.advanceTimersByTimeAsync(20_000)
        request.signal?.throwIfAborted()
        if (request.toolChoice === 'none') return streamParts(textChunk('Partial'), finishPart())
        if (++step <= 33) {
          return streamParts(
            toolCallChunk(`read-${step}`, 'Read', { file_path: 'input.txt' }),
            finishPart('tool-calls')
          )
        }
        return streamParts(textChunk('Verified.'), finishPart())
      })
    })
    const [run] = (await coordinator.spawn({ task: 'Inspect the evidence.' })).runs
    expect(run).toMatchObject({ state: 'completed', summary: 'Verified.' })
    expect((await coordinator.runStore.getRun(run.runId))?.budget).toMatchObject({
      maxSteps: 0,
      maxToolCalls: 0,
      timeoutMs: 0,
      stepsUsed: 34,
      toolCallsUsed: 33
    })
    const [limited] = (
      await coordinator.spawn({
        task: 'Recheck.',
        maxSteps: 3,
        timeoutMs: 5_000
      })
    ).runs
    expect(limited.state).toBe('timeout')
    expect((await coordinator.runStore.getRun(limited.runId))?.budget).toMatchObject({
      maxSteps: 3,
      timeoutMs: 5_000
    })
  })

  it('user delegates a long edit when count limits are off, then the coder finishes beyond 64 calls and releases its slot', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-unlimited-edit-')
    const poolRootDir = await createTemporaryWorkspace('mico-unlimited-pool-')
    await writeFile(join(mainCwd, 'input.txt'), 'initial')
    const { registry } = buildParentRegistry(mainCwd, true, { approvalMode: 'auto' })
    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const provider = createFauxChatProvider({
      responses: [
        ...Array.from({ length: 65 }, (_, i) =>
          fauxResponse([fauxToolCall('Read', { file_path: 'input.txt' }, `read-${i}`)])
        ),
        fauxResponse([fauxToolCall('Write', { file_path: 'result.txt', content: 'Complete.' })]),
        fauxResponse('Finished.')
      ]
    })
    const coordinator = new SubagentCoordinator({
      sessionId: 'long-coder',
      provider,
      parentRegistry: registry,
      worktreePool: pool,
      turnLimits: { maxSteps: 5, unlimitedCoderSteps: true }
    })
    try {
      const [run] = (
        await coordinator.spawn({
          role: 'coder',
          task: 'Verify inputs and write the result.',
          ownedPaths: ['result.txt'],
          mergePolicy: 'manual'
        })
      ).runs
      expect(run.state).toBe('waiting_merge')
      expect(coordinator.activeWorkerCount).toBe(0)
      expect((await coordinator.runStore.getRun(run.runId))?.budget).toMatchObject({
        maxSteps: 0,
        maxToolCalls: 0,
        stepsUsed: 67,
        toolCallsUsed: 66
      })
      expect((await coordinator.inspectWorktreeDiff(run.runId)).diffStat.paths).toEqual([
        'result.txt'
      ])
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user resumes an older coder when step limits change, then the new assignment follows the current policy', async () => {
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-count-policy-'))
    const options = {
      parentRegistry: registry,
      sessionId: 'count-policy',
      runStore: new InMemorySubagentRunStore(),
      provider: makeProvider(async () => streamParts(textChunk('Done'), finishPart()))
    }
    const capped = new SubagentCoordinator({ ...options, turnLimits: { maxSteps: 5 } })
    const uncapped = new SubagentCoordinator({
      ...options,
      turnLimits: { maxSteps: 5, unlimitedCoderSteps: true, unlimitedWorkerTime: true }
    })
    const [run] = (await capped.spawn({ role: 'coder', task: 'Review.' })).runs
    await uncapped.send({ runId: run.runId, message: 'Continue.' })
    expect(options.runStore.getRun(run.runId)?.budget).toMatchObject({ maxSteps: 0, timeoutMs: 0 })
    await capped.send({ runId: run.runId, message: 'Recheck.' })
    expect(options.runStore.getRun(run.runId)?.budget).toMatchObject({
      maxSteps: 5,
      timeoutMs: DEFAULT_SUBAGENT_PROFILES.coder.timeoutMs
    })
    const [limited] = (await uncapped.spawn({ role: 'coder', task: 'Review.', maxSteps: 2 })).runs
    expect(options.runStore.getRun(limited.runId)?.budget.maxSteps).toBe(2)
    const [reader] = (await uncapped.spawn({ role: 'explorer', task: 'Read.' })).runs
    expect(options.runStore.getRun(reader.runId)?.budget.maxSteps).toBe(5)
  })

  it('user delegates a long edit when reads span three minutes, then the coder can still write', async () => {
    vi.useFakeTimers()
    const mainCwd = await createTemporaryWorkspace('mico-long-edit-')
    const poolRootDir = await createTemporaryWorkspace('mico-long-pool-')
    await writeFile(join(mainCwd, 'sample.txt'), 'sample data')
    const { registry } = buildParentRegistry(mainCwd, true, { approvalMode: 'auto' })
    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const { steps, timeout } = DEFAULT_AGENT_SETTINGS.research
    let step = 0
    const provider = makeProvider(async (request) => {
      await vi.advanceTimersByTimeAsync(20_000)
      request.signal?.throwIfAborted()
      step += 1
      if (request.toolChoice === 'none') return streamParts(textChunk('Partial'), finishPart())
      if (step <= 10) {
        return streamParts(
          toolCallChunk(`read-${step}`, 'Read', { file_path: 'sample.txt' }),
          finishPart('tool-calls')
        )
      }
      if (step === 11) {
        return streamParts(
          toolCallChunk('write', 'Write', { file_path: 'result.txt', content: 'Complete.' }),
          finishPart('tool-calls')
        )
      }
      return streamParts(textChunk('Done'), finishPart())
    })
    const coordinator = new SubagentCoordinator({
      sessionId: 'long-edit',
      provider,
      parentRegistry: registry,
      worktreePool: pool,
      turnLimits: { maxSteps: steps, timeoutMs: timeout * 1_000 }
    })
    try {
      const { runs } = await coordinator.spawn({
        role: 'coder',
        task: 'Write result.txt after ten reads.',
        ownedPaths: ['result.txt'],
        mergePolicy: 'manual'
      })
      expect(runs[0].state).toBe('waiting_merge')
      const diff = await coordinator.inspectWorktreeDiff(runs[0].runId)
      expect(diff.diffStat.paths).toEqual(['result.txt'])
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user caps a batch when workers request different budgets, then the tighter limits hold', async () => {
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-batch-limits-'))
    const coordinator = new SubagentCoordinator({
      sessionId: 'batch-limits',
      parentRegistry: registry,
      provider: makeProvider(async () => streamParts(textChunk('Done'), finishPart()))
    })
    const { runs } = await coordinator.spawn({
      maxSteps: 4,
      timeoutMs: 30_000,
      agents: [
        { task: 'First', maxSteps: 8, timeoutMs: 10_000 },
        { task: 'Second', maxSteps: 2 }
      ]
    })
    expect((await coordinator.runStore.getRun(runs[0].runId))?.budget).toMatchObject({
      maxSteps: 4,
      timeoutMs: 10_000
    })
    expect((await coordinator.runStore.getRun(runs[1].runId))?.budget).toMatchObject({
      maxSteps: 2,
      timeoutMs: 30_000
    })
    const [run] = (
      await coordinator.spawn({
        role: 'planner',
        task: 'Plan implementation',
        maxSteps: 64,
        timeoutMs: 1_800_000
      })
    ).runs
    expect((await coordinator.runStore.getRun(run.runId))?.budget).toMatchObject({
      maxSteps: 10,
      timeoutMs: 300_000
    })
  })

  it('user limits a batch when workers request broader access, then review sees the tighter scope for each worker', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-batch-scope-')
    const poolRootDir = await createTemporaryWorkspace('mico-batch-pool-')
    const { registry } = buildParentRegistry(mainCwd, true, { approvalMode: 'auto' })
    const reviewed: string[] = []
    const coordinator = new SubagentCoordinator({
      sessionId: 'batch-scope',
      parentRegistry: registry,
      provider: makeProvider(async () => streamParts(textChunk('Done'), finishPart())),
      worktreePool: new WorktreePool({ mainCwd, poolRootDir }),
      onBeforeDelegate: ({ task, approvalMode, sandboxMode }) => {
        reviewed.push(`${task} ${approvalMode} ${sandboxMode}`)
        if (task === 'Last') return { action: 'block', reason: 'Review complete' }
      }
    })
    await expect(
      coordinator.spawn({
        sandboxMode: 'read-only',
        approvalMode: 'dont-ask',
        agents: [
          {
            role: 'coder',
            task: 'First',
            ownedPaths: ['a.ts'],
            sandboxMode: 'workspace-write',
            approvalMode: 'auto'
          },
          { task: 'Second' },
          { task: 'Last', approvalMode: 'plan' }
        ]
      })
    ).rejects.toThrow('Review complete')
    expect(reviewed).toEqual([
      'First dont-ask read-only',
      'Second dont-ask read-only',
      'Last plan read-only'
    ])
  })

  it('user shares a run store when opening another session, then only the owning session can inspect or control its workers', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-session-runs-')
    const poolRootDir = await createTemporaryWorkspace('mico-session-pool-')
    const options = {
      parentRegistry: buildParentRegistry(mainCwd).registry,
      provider: makeProvider(async () => streamParts(textChunk('Private report'), finishPart())),
      runStore: new InMemorySubagentRunStore(),
      worktreePool: new WorktreePool({ mainCwd, poolRootDir })
    }
    const owner = new SubagentCoordinator({ ...options, sessionId: 'owner' })
    const other = new SubagentCoordinator({ ...options, sessionId: 'other' })
    const { runs } = await owner.spawn({ task: 'Inspect' })
    const { runId } = runs[0]
    const unknown = `Unknown subagent runId "${runId}".`
    await expect(other.wait({ runIds: [runId] })).rejects.toThrow(unknown)
    await expect(other.stop({ runId })).rejects.toThrow(unknown)
    await expect(other.send({ runId, message: 'Continue', wait: true })).rejects.toThrow(unknown)
    await expect(other.inspectWorktreeDiff(runId)).rejects.toThrow(unknown)
    expect(await other.list({ sessionId: 'owner' })).toEqual([])
    const reopened = new SubagentCoordinator({ ...options, sessionId: 'owner' })
    expect(await reopened.send({ runId, message: 'Continue', wait: true })).toMatchObject({
      delivery: 'resumed',
      summary: 'Private report'
    })
  })

  it('user exceeds the turn quota when batching and resuming, then only admitted workers run', async () => {
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-turn-quota-'))
    const reviewed: string[] = []
    const forkContext = vi.fn<() => undefined>(() => undefined)
    const coordinator = new SubagentCoordinator({
      sessionId: 'turn-quota',
      provider: makeProvider(async () => streamParts(textChunk('Done'), finishPart())),
      parentRegistry: registry,
      getForkContext: forkContext,
      onBeforeDelegate: ({ task }) => {
        reviewed.push(task)
      },
      turnLimits: { maxTasks: 2, maxSteps: 2, timeoutMs: 5_000 }
    })
    const task = { task: 'Inspect', contextMode: 'fork', maxSteps: 20, timeoutMs: 300_000 } as const
    await expect(coordinator.spawn({ agents: [task, task, task] })).rejects.toThrow(
      /worker limit.*at most 2/
    )
    expect(reviewed).toEqual([])
    expect(forkContext).not.toHaveBeenCalled()
    expect(coordinator.activeWorkerCount).toBe(0)
    const [{ runId }] = (await coordinator.spawn(task)).runs
    expect((await coordinator.runStore.getRun(runId))?.budget).toMatchObject({
      maxSteps: 2,
      timeoutMs: 5_000
    })
    await coordinator.send({ runId, message: 'Check again', timeoutMs: 300_000 })
    expect((await coordinator.runStore.getRun(runId))?.budget.timeoutMs).toBe(5_000)
    await expect(coordinator.send({ runId, message: 'Continue' })).rejects.toThrow(/worker limit/)
    await expect(coordinator.spawn(task)).rejects.toThrow(/worker limit/)
    expect(reviewed).toEqual(['Inspect', 'Check again'])
    expect(forkContext).toHaveBeenCalledOnce()
    expect(coordinator.activeWorkerCount).toBe(0)
  })

  it('user starts another worker when batch review is pending, then the whole batch rechecks remaining capacity', async () => {
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-batch-race-'))
    const reviewing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const coordinator = new SubagentCoordinator({
      sessionId: 'batch-race',
      provider: makeProvider(async () => streamParts(textChunk('Done'), finishPart())),
      parentRegistry: registry,
      turnLimits: { maxTasks: 2 },
      onBeforeDelegate: async ({ task }) => {
        if (task === 'Second') {
          reviewing.resolve()
          await release.promise
        }
      }
    })
    const pending = coordinator.spawn({ agents: [{ task: 'First' }, { task: 'Second' }] })
    await reviewing.promise
    try {
      await coordinator.spawn({ task: 'Other' })
    } finally {
      release.resolve()
    }
    await expect(pending).rejects.toThrow(/worker limit.*at most 1/)
    await coordinator.spawn({ task: 'Last' })
    expect((await coordinator.list()).map((run) => run.task).sort()).toEqual(['Last', 'Other'])
  })

  it('user retries a batch when two run IDs collide, then both slots and task allowances remain available', async () => {
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-reservation-'))
    let sequence = 0
    const coordinator = new SubagentCoordinator({
      sessionId: 'reservation',
      parentRegistry: registry,
      maxActiveWorkers: 2,
      turnLimits: { maxTasks: 2 },
      createRunId: () => (++sequence <= 2 ? 'collision' : `run-${sequence}`),
      provider: makeProvider(async () => streamParts(textChunk('Done'), finishPart()))
    })
    const batch = { agents: [{ task: 'First' }, { task: 'Second' }] }
    await expect(coordinator.spawn(batch)).rejects.toThrow(/already reserved/)
    expect(await coordinator.list()).toEqual([])
    expect((await coordinator.spawn(batch)).runs.map((run) => run.state)).toEqual([
      'completed',
      'completed'
    ])
  })

  it.each([false, true])(
    'user loses one launch when background=%s, then can track the others and retry the failed task',
    async (background) => {
      const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-refund-'))
      const coordinator = new SubagentCoordinator({
        sessionId: 'refund',
        parentRegistry: registry,
        maxActiveWorkers: 3,
        turnLimits: { maxTasks: 3 },
        runStore: new FailingRunStore(),
        provider: makeProvider(async () => streamParts(textChunk('Done'), finishPart()))
      })
      const result = await coordinator.spawn({
        agents: [{ task: 'First' }, { role: 'planner', task: 'Fail' }, { task: 'Last' }],
        background
      })
      expect(result.launchErrors).toEqual([
        { index: 1, role: 'planner', error: 'Cannot save worker' }
      ])
      expect(result.runs.map((run) => run.status)).toEqual(
        background ? ['running_in_background', 'running_in_background'] : ['settled', 'settled']
      )
      const { completed } = await coordinator.wait({ runIds: result.runs.map((run) => run.runId) })
      expect(completed).toMatchObject([
        { task: 'First', state: 'completed' },
        { task: 'Last', state: 'completed' }
      ])
      expect(coordinator.activeWorkerCount).toBe(0)
      expect((await coordinator.spawn({ task: 'Retry' })).runs[0].state).toBe('completed')
      await expect(coordinator.spawn({ task: 'Extra' })).rejects.toThrow(/worker limit/)
    }
  )

  it('user spawns when no worker can be saved, then gets the error and keeps the allowance', async () => {
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-refund-'))
    class UnavailableRunStore extends InMemorySubagentRunStore {
      override createRun() {
        throw new Error('Run store unavailable')
      }
    }
    const coordinator = new SubagentCoordinator({
      sessionId: 'unavailable',
      parentRegistry: registry,
      turnLimits: { maxTasks: 2 },
      runStore: new UnavailableRunStore(),
      provider: makeProvider(async () => streamParts(textChunk('Done'), finishPart()))
    })
    await expect(coordinator.spawn({ task: 'First' })).rejects.toThrow('Run store unavailable')
    await expect(
      coordinator.spawn({ agents: [{ task: 'First' }, { task: 'Second' }] })
    ).rejects.toThrow('Run store unavailable')
    expect(coordinator.activeWorkerCount).toBe(0)
    expect(await coordinator.list()).toEqual([])
  })

  it.each(['spawn', 'resume'])(
    'user closes a session when a %s awaits review, then no new work is admitted',
    async (operation) => {
      const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-review-'))
      const reviewing = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const coordinator = new SubagentCoordinator({
        sessionId: 'review',
        parentRegistry: registry,
        provider: makeProvider(async () => streamParts(textChunk('Done'), finishPart())),
        onBeforeDelegate: async ({ task }) => {
          if (task === 'Continue') {
            reviewing.resolve()
            await release.promise
          }
        }
      })
      const [{ runId }] = (await coordinator.spawn({ task: 'Initial' })).runs
      const context = { signal: new AbortController().signal }
      const pending =
        operation === 'spawn'
          ? coordinator.spawn({ task: 'Continue', background: true }, context)
          : coordinator.send({ runId, message: 'Continue', wait: false }, context)
      await reviewing.promise
      await coordinator.drain()
      release.resolve()

      await expect(pending).rejects.toThrow(/draining/)
      expect(coordinator.activeWorkerCount).toBe(0)
      expect(await coordinator.list()).toMatchObject([{ runId, state: 'completed' }])
    }
  )

  it('user closes a session when an earlier turn is saving a worker, then shutdown waits for its slot', async () => {
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-reserved-'))
    const saving = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    class DelayedRunStore extends InMemorySubagentRunStore {
      override async createRun(...args: Parameters<InMemorySubagentRunStore['createRun']>) {
        saving.resolve()
        await release.promise
        super.createRun(...args)
      }
    }
    const provider = createFauxChatProvider({ responses: [fauxResponse('Unexpected start')] })
    const options = {
      sessionId: 'reserved',
      parentRegistry: registry,
      runStore: new DelayedRunStore(),
      sharedTreeState: ensureSubagentTreeState(createSessionRuntimeState(), {
        maxActiveWorkers: 1
      }),
      provider
    }
    const launch = new SubagentCoordinator(options).spawn({ task: 'Inspect', background: true })
    await saving.promise
    const coordinator = new SubagentCoordinator(options)
    await expect(coordinator.spawn({ task: 'Another' })).rejects.toThrow(
      /Global active subagent limit/
    )
    const draining = coordinator.drain().then(() => coordinator.activeWorkerCount)
    await new Promise<void>((resolve) => setImmediate(resolve))
    release.resolve()
    const slotsAtShutdown = await draining
    expect((await launch).runs[0]).toMatchObject({ status: 'settled', state: 'aborted' })
    expect(slotsAtShutdown).toBe(0)
    expect(await coordinator.list()).toMatchObject([{ state: 'aborted' }])
    expect(provider.getState().callCount).toBe(0)
  })

  it('user resumes a worker when its prior tokens were charged, then only new usage is counted', async () => {
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-turn-tokens-'))
    const coordinator = new SubagentCoordinator({
      sessionId: 'turn-tokens',
      provider: makeProvider(async () =>
        streamParts(
          textChunk('Done'),
          providerFinish({
            reason: 'stop',
            usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 }
          })
        )
      ),
      parentRegistry: registry,
      turnLimits: { maxTotalWorkerTokens: 30 }
    })
    const [{ runId }] = (await coordinator.spawn({ task: 'Inspect' })).runs
    await coordinator.send({ runId, message: 'Check one more file' })
    await coordinator.send({ runId, message: 'Verify findings' })
    await expect(coordinator.send({ runId, message: 'Continue' })).rejects.toThrow(/token limit/)
    await expect(coordinator.spawn({ task: 'Check again' })).rejects.toThrow(/token limit/)
  })

  it('user starts background work when usage omits totals, then reported parts block new launches mid-run', async () => {
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-live-usage-'))
    const advanced = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const coordinator = new SubagentCoordinator({
      sessionId: 'live-usage',
      parentRegistry: registry,
      turnLimits: { maxTotalWorkerTokens: 10 },
      provider: makeProvider(async ({ messages }) => {
        if (messages.some((message) => message.role === 'tool')) {
          advanced.resolve()
          await release.promise
          return streamParts(textChunk('Finished review'), finishPart())
        }
        return streamParts(
          toolCallChunk('files', 'Glob', { pattern: '*.ts' }),
          providerFinish({
            reason: 'tool-calls',
            usage: { inputTokens: 3, cachedInputTokens: 4, cacheWriteTokens: 2, outputTokens: 1 }
          })
        )
      })
    })
    const [{ runId }] = (await coordinator.spawn({ task: 'Inspect files', background: true })).runs
    await advanced.promise
    try {
      await expect(coordinator.spawn({ task: 'Inspect again', background: true })).rejects.toThrow(
        /token limit/
      )
      await coordinator.send({ runId, message: 'Finish your existing task' })
    } finally {
      release.resolve()
    }
    const result = await coordinator.wait({ runIds: [runId] })
    expect(result.completed[0]?.summary).toBe('Finished review')
  })

  it('user delegates through a child when the turn is full, then nested launches are denied', async () => {
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-turn-nested-'))
    const coordinator = new SubagentCoordinator({
      sessionId: 'turn-nested',
      parentRegistry: registry,
      turnLimits: { maxTasks: 1 },
      profiles: [
        {
          ...DEFAULT_SUBAGENT_PROFILES.explorer,
          id: 'lead',
          allowedTools: ['Read', 'SpawnAgent'],
          canDelegate: { maxDepth: 2 }
        }
      ],
      provider: makeProvider(async ({ messages }) => {
        const result = messages.find((message) => message.role === 'tool')?.parts[0]
        if (result) return streamParts(textChunk(result.output), finishPart())
        return streamParts(
          toolCallChunk('child', 'SpawnAgent', { task: 'Explore' }),
          finishPart('tool-calls')
        )
      })
    })
    const [{ summary }] = (await coordinator.spawn({ role: 'lead', task: 'Investigate' })).runs
    expect(summary).toContain('worker limit')
    expect(await coordinator.runStore.listRuns({})).toHaveLength(1)
  })

  it('user requests background work when restricted to foreground, then promotion cannot detach it', async () => {
    vi.useFakeTimers()
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-foreground-'))
    const gate = Promise.withResolvers<void>()
    const coordinator = new SubagentCoordinator({
      sessionId: 'foreground',
      parentRegistry: registry,
      foregroundOnly: true,
      foregroundPromoteAfterMs: 10,
      createRunId: () => 'fg-run',
      provider: makeProvider(async () => {
        await gate.promise
        return streamParts(textChunk('Done'), finishPart())
      })
    })
    const pending = coordinator.spawn({ task: 'Inspect', background: true })
    await vi.advanceTimersByTimeAsync(20)
    expect(coordinator.activeWorkerCount).toBe(1)
    expect(coordinator.promoteToBackground('fg-run')).toBe(false)
    gate.resolve()
    expect((await pending).runs[0]).toMatchObject({ status: 'settled', summary: 'Done' })
    const resumed = await coordinator.send({ runId: 'fg-run', message: 'Again', wait: false })
    expect(resumed).toMatchObject({ delivery: 'resumed', state: 'completed', summary: 'Done' })
    expect(await coordinator.runStore.listEvents('fg-run')).toContainEqual(
      expect.objectContaining({ kind: 'message_sent', message: 'Again' })
    )
  })

  it('user watches when a worker thinks, then sees one status without private text', async () => {
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-thinking-'))
    const events: SubagentStreamEvent[] = []
    const coordinator = new SubagentCoordinator({
      sessionId: 'thinking',
      parentRegistry: registry,
      eventSink: { emit: (event) => events.push(event) },
      provider: makeProvider(async () =>
        streamParts(
          { type: 'reasoning-start', id: 'r' },
          { type: 'reasoning-delta', id: 'r', delta: 'private thought' },
          { type: 'reasoning-delta', id: 'r', delta: 'more private thought' },
          { type: 'reasoning-end', id: 'r', providerMetadata: { test: { redacted: true } } },
          textChunk('Ready'),
          finishPart()
        )
      )
    })
    const [worker] = (await coordinator.spawn({ task: 'Inspect' })).runs
    expect(worker.summary).toBe('Ready')
    expect(JSON.stringify(events)).not.toContain('private thought')
    expect(
      events.filter((frame) => frame.type === 'event' && frame.event.payload?.phase === 'thinking')
    ).toHaveLength(1)
  })

  it('user forks when the leader cannot start, then the follower skips the warm-up wait', async () => {
    vi.useFakeTimers()
    const { registry } = buildParentRegistry(await createTemporaryWorkspace('mico-fork-refund-'))
    const coordinator = new SubagentCoordinator({
      sessionId: 'fork-refund',
      parentRegistry: registry,
      runStore: new FailingRunStore(),
      provider: makeProvider(async () => streamParts(textChunk('Done'), finishPart())),
      forkStaggerMs: 5_000,
      getForkContext: () => ({
        messages: [
          { role: 'system', parts: [{ type: 'text', text: 'Shared system.' }] },
          { role: 'user', parts: [{ type: 'text', text: 'Warm prefix.' }] }
        ]
      })
    })
    const batch = coordinator.spawn({
      agents: [
        { task: 'Fail', contextMode: 'fork' },
        { task: 'Inspect', contextMode: 'fork' }
      ]
    })
    await vi.advanceTimersByTimeAsync(5_000)
    await batch
    const [follower] = await coordinator.list()
    expect(follower).toMatchObject({
      effectiveContextMode: 'fork',
      state: 'completed',
      startedAt: follower.createdAt
    })
  })

  it('user delegates a check when a fork inherits a read, then only the assignment asks for independent inspection', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-inherited-read-')
    const { registry } = buildParentRegistry(cwd)
    await writeFile(join(cwd, 'input.txt'), 'Parent observation')
    const call = { toolName: 'Read', toolCallId: 'parent-read', input: { file_path: 'input.txt' } }
    const { result } = await registry.execute(call, new AbortController().signal)
    expect(result.output).toContain('Parent observation')
    const prefix: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Check the file independently.' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            argumentsJson: JSON.stringify(call.input)
          }
        ]
      },
      { role: 'tool', parts: [result] }
    ]
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('Inherited summary'),
        fauxResponse('Independent task'),
        fauxResponse('Plain fork')
      ]
    })
    let parentMessages = prefix
    const coordinator = new SubagentCoordinator({
      sessionId: 'inherited-read',
      parentRegistry: registry,
      provider,
      getForkContext: () => ({ messages: parentMessages })
    })
    const task = 'Inspect input.txt.'
    await coordinator.spawn({ task, contextMode: 'fork' })
    await coordinator.spawn({ task, contextMode: 'isolated' })
    parentMessages = prefix.slice(0, 1)
    await coordinator.spawn({ task, contextMode: 'fork' })
    const [fork, isolated, plainFork] = provider.getState().requests
    expect(fork.messages.slice(0, prefix.length)).toEqual(prefix)
    const assignment = fork.messages.at(-1)?.parts[0]
    if (assignment?.type !== 'text') throw new Error('Missing fork assignment')
    expect(assignment.text).toContain('belong to the parent')
    expect(assignment.text).toContain('your own authorized tool')
    expect(assignment.text).toContain(task)
    expect(collectTextFromRequest(isolated)).not.toContain('belong to the parent')
    expect(isolated.messages).not.toContainEqual(prefix.at(-1))
    expect(collectTextFromRequest(plainFork)).not.toContain('belong to the parent')
  })

  it('user spawns a fork batch when leader step 1 is slow, then worker 0 starts immediately and followers wait for 5s stagger', async () => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-orch-stagger-timeout-')
    const { registry } = buildParentRegistry(cwd)
    const startedTasks: string[] = []
    const releaseLeader = Promise.withResolvers<void>()

    const provider = makeProvider(async (request) => {
      const lastText = collectTextFromRequest(request)
      const match = /TASK_(\d+)/.exec(lastText)
      const label = match ? `TASK_${match[1]}` : 'UNKNOWN'
      startedTasks.push(label)

      if (label === 'TASK_0') {
        await releaseLeader.promise
      }
      return streamParts(textChunk(`Done ${label}`), finishPart('stop'))
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-stagger-timeout',
      provider,
      parentRegistry: registry,
      forkStaggerMs: 5_000,
      getForkContext: () => ({
        messages: [
          { role: 'system', parts: [{ type: 'text', text: 'Shared parent system prefix.' }] },
          { role: 'user', parts: [{ type: 'text', text: 'Parent turn context.' }] },
          { role: 'assistant', parts: [{ type: 'text', text: 'Parent settled reply.' }] }
        ],
        sessionId: 'parent-fork-sess'
      })
    })

    const batchPromise = coordinator.spawn({
      agents: [
        { role: 'explorer', task: 'Analyze TASK_0', contextMode: 'fork' },
        { role: 'explorer', task: 'Analyze TASK_1', contextMode: 'fork' },
        { role: 'explorer', task: 'Analyze TASK_2', contextMode: 'fork' }
      ]
    })

    await vi.advanceTimersByTimeAsync(100)
    expect(startedTasks).toEqual(['TASK_0'])

    await vi.advanceTimersByTimeAsync(4_899)
    expect(startedTasks).toEqual(['TASK_0'])

    await vi.advanceTimersByTimeAsync(1)
    expect(startedTasks).toEqual(['TASK_0', 'TASK_1', 'TASK_2'])

    releaseLeader.resolve()
    const result = await batchPromise
    expect(result.runs.map((r) => r.state)).toEqual(['completed', 'completed', 'completed'])
    expect(result.runs.map((r) => r.effectiveContextMode)).toEqual(['fork', 'fork', 'fork'])
  })

  it('user spawns a parallel fork batch when leader settles step 1 early, then followers start immediately without waiting for 5s timeout', async () => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-orch-stagger-early-')
    const { registry } = buildParentRegistry(cwd)
    const startedTasks: string[] = []
    const leaderEntered = Promise.withResolvers<void>()
    const releaseLeader = Promise.withResolvers<void>()

    const provider = makeProvider(async (request) => {
      const lastText = collectTextFromRequest(request)
      const match = /EARLY_(\d+)/.exec(lastText)
      const label = match ? `EARLY_${match[1]}` : 'UNKNOWN'
      startedTasks.push(label)
      if (label === 'EARLY_0') {
        leaderEntered.resolve()
        await releaseLeader.promise
      }
      return streamParts(textChunk(`Done ${label}`), finishPart('stop'))
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-stagger-early',
      provider,
      parentRegistry: registry,
      forkStaggerMs: 5_000,
      getForkContext: () => ({
        messages: [
          { role: 'system', parts: [{ type: 'text', text: 'Shared system.' }] },
          { role: 'user', parts: [{ type: 'text', text: 'Warm prefix.' }] }
        ]
      })
    })

    const batchPromise = coordinator.spawn({
      agents: [
        { role: 'explorer', task: 'Run EARLY_0', contextMode: 'fork' },
        { role: 'explorer', task: 'Run EARLY_1', contextMode: 'fork' }
      ]
    })

    await leaderEntered.promise
    expect(startedTasks).toEqual(['EARLY_0'])

    releaseLeader.resolve()
    const res = await batchPromise
    expect(startedTasks).toEqual(['EARLY_0', 'EARLY_1'])
    expect(res.runs.every((r) => r.state === 'completed')).toBe(true)
  })

  it('user restricts a role when a spawn requests more access, then the worker cannot prompt for restricted reads', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-role-scope-')
    await writeFile(join(cwd, 'note.txt'), 'restricted note')
    const requestApproval = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
    const { registry } = buildParentRegistry(cwd, false, {
      approvalMode: 'auto',
      requestApproval,
      interceptors: {
        beforeToolCall: () => ({ action: 'ask', reason: 'Review this read.' })
      }
    })
    const provider = makeProvider(async ({ messages }) => {
      const result = messages.find((message) => message.role === 'tool')?.parts[0]
      if (result) return streamParts(textChunk(result.output), finishPart())
      return streamParts(
        toolCallChunk('read-1', 'Read', { file_path: 'note.txt' }),
        finishPart('tool-calls')
      )
    })
    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-role-scope',
      provider,
      parentRegistry: registry,
      profiles: [
        {
          ...DEFAULT_SUBAGENT_PROFILES.explorer,
          id: 'restricted',
          approvalMode: 'dont-ask',
          sandboxMode: 'read-only'
        }
      ]
    })
    const { runs } = await coordinator.spawn({
      role: 'restricted',
      task: 'Read the note.',
      approvalMode: 'auto',
      sandboxMode: 'workspace-write'
    })
    expect(requestApproval).not.toHaveBeenCalled()
    expect(runs[0].summary).toContain('dont-ask')
    expect(await coordinator.list({})).toMatchObject([
      { approvalMode: 'dont-ask', sandboxMode: 'read-only' }
    ])
  })

  it('user delegates nested subagents when default maxDelegationDepth is 2, then depth-2 succeeds and depth-3 is rejected', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-depth-')
    const { registry } = buildParentRegistry(cwd)

    const delegatingProfile: SubagentProfile = {
      ...DEFAULT_SUBAGENT_PROFILES.explorer,
      id: 'delegator',
      allowedTools: ['Read', 'SpawnAgent', 'WaitAgents'],
      canDelegate: { maxDepth: 3 }
    }
    const advertisedTools: string[] = []
    const assignments: string[] = []

    const provider = makeProvider(async (request) => {
      const prompt = JSON.stringify(request.messages)
      if (prompt.includes('LEVEL_1') && !prompt.includes('tool-result')) {
        assignments.push(prompt)
        advertisedTools.push(...(request.tools ?? []).map((tool) => tool.name))
        return streamParts(
          toolCallChunk('tc-spawn-l2', 'SpawnAgent', { role: 'delegator', task: 'LEVEL_2' }),
          finishPart('tool-calls')
        )
      }
      if (prompt.includes('LEVEL_2') && !prompt.includes('tool-result')) {
        assignments.push(prompt)
        return streamParts(
          toolCallChunk('tc-spawn-l3', 'SpawnAgent', { role: 'delegator', task: 'LEVEL_3' }),
          finishPart('tool-calls')
        )
      }
      return streamParts(
        textChunk(
          prompt.includes('LEVEL_2') ? 'Depth 2 handled refusal cleanly.' : 'Depth 1 finished.'
        ),
        finishPart('stop')
      )
    })

    const runStore = new InMemorySubagentRunStore()
    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-depth',
      provider,
      parentRegistry: registry,
      profiles: [delegatingProfile],
      runStore
    })

    const res = await coordinator.spawn({ role: 'delegator', task: 'LEVEL_1' })
    expect(res.runs[0].state).toBe('completed')
    expect(advertisedTools).toEqual(['Read', 'SpawnAgent', 'WaitAgents'])
    expect(assignments[0]).toContain('You are at delegation depth 1')
    expect(assignments[0]).toContain('children start at depth 2')
    expect(assignments[1]).toContain('You are at delegation depth 2')
    expect(assignments[1]).toContain('Further delegation is unavailable')

    const allRuns = runStore.listRuns({ sessionId: 'sess-depth' })
    expect(allRuns.map((r) => r.delegationDepth)).toEqual([1, 2])
    expect(allRuns.some((r) => r.delegationDepth >= 3)).toBe(false)

    // Direct depth-2 coordinator also rejects any depth-3 spawn explicitly.
    const depth2Coord = new SubagentCoordinator({
      sessionId: 'sess-depth-direct',
      provider,
      parentRegistry: registry,
      currentDepth: 2
    })
    await expect(depth2Coord.spawn({ role: 'explorer', task: 'Should fail' })).rejects.toThrow(
      /Delegation depth limit reached/
    )
  })

  it('user hits global maxActiveWorkers cap when spawning concurrent background workers, then extra spawn rejects until a worker settles', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-cap-')
    const { registry } = buildParentRegistry(cwd)
    const gate1 = Promise.withResolvers<void>()
    const gate2 = Promise.withResolvers<void>()
    const reviewed: string[] = []
    let idx = 0

    const provider = makeProvider(async () => {
      idx += 1
      const current = idx
      if (current === 1) await gate1.promise
      if (current === 2) await gate2.promise
      return streamParts(textChunk(`Worker ${current} done`), finishPart('stop'))
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-cap',
      provider,
      parentRegistry: registry,
      maxActiveWorkers: 2,
      onBeforeDelegate: ({ task }) => {
        reviewed.push(task)
      },
      turnLimits: { maxTasks: 3 }
    })

    const run1 = await coordinator.spawn({ role: 'explorer', task: 'Worker 1', background: true })
    await expect(
      coordinator.spawn({ agents: [{ task: 'Extra 1' }, { task: 'Extra 2' }], background: true })
    ).rejects.toThrow(/Global active subagent limit reached.*at most 1/)
    const run2 = await coordinator.spawn({ role: 'explorer', task: 'Worker 2', background: true })
    expect(coordinator.activeWorkerCount).toBe(2)

    await expect(
      coordinator.spawn({ role: 'explorer', task: 'Worker 3', background: true })
    ).rejects.toThrow(/Global active subagent limit reached.*0 workers can start/)
    expect(reviewed).toEqual(['Worker 1', 'Worker 2'])

    gate1.resolve()
    await coordinator.wait({ runIds: [run1.runs[0].runId] })
    expect(coordinator.activeWorkerCount).toBe(1)

    const run3 = await coordinator.spawn({ role: 'explorer', task: 'Worker 3' })
    expect(run3.runs[0].state).toBe('completed')

    gate2.resolve()
    await coordinator.wait({ runIds: [run2.runs[0].runId] })
    expect(coordinator.activeWorkerCount).toBe(0)
    await expect(coordinator.spawn({ task: 'Worker 4' })).rejects.toThrow(/worker limit/)
  })

  it('user runs a child emitting 3 Read calls in one step when parallel child dispatch is active, then all 3 execute concurrently', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-parallel-reads-')
    const started: string[] = []
    const allThreeEntered = Promise.withResolvers<void>()
    const releaseReads = Promise.withResolvers<void>()

    const barrierRead = defineAgentTool({
      name: 'Read',
      description: 'Barrier read tool proving parallel batch execution',
      inputSchema: z.strictObject({ file_path: z.string() }),
      isConcurrencySafe: () => true,
      operation: () => ({ kind: 'read-only' }),
      async execute({ file_path }) {
        started.push(file_path)
        if (started.length === 3) {
          allThreeEntered.resolve()
        }
        await releaseReads.promise
        return { output: `content:${file_path}` }
      }
    })
    const registry = new ToolRegistry(cwd, [registerTool(barrierRead)])

    let step = 0
    const provider = makeProvider(async () => {
      step += 1
      if (step === 1) {
        return streamParts(
          toolCallChunk('r1', 'Read', { file_path: 'a.ts' }),
          toolCallChunk('r2', 'Read', { file_path: 'b.ts' }),
          toolCallChunk('r3', 'Read', { file_path: 'c.ts' }),
          finishPart('tool-calls')
        )
      }
      return streamParts(textChunk('All 3 reads completed.'), finishPart('stop'))
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-parallel-reads',
      provider,
      parentRegistry: registry
    })

    const spawnPromise = coordinator.spawn({ role: 'explorer', task: 'Read a, b, c in parallel.' })
    await allThreeEntered.promise
    expect(started).toEqual(['a.ts', 'b.ts', 'c.ts'])

    releaseReads.resolve()
    const res = await spawnPromise
    expect(res.runs[0].state).toBe('completed')
  })

  it('user promotes a foreground worker when promote timeout elapses, then parent gets running_in_background while worker finishes', async () => {
    vi.useFakeTimers()
    const cwd = await createTemporaryWorkspace('mico-orch-promote-')
    const { registry } = buildParentRegistry(cwd)
    const workerStarted = Promise.withResolvers<void>()
    const finishWorker = Promise.withResolvers<void>()

    const provider = makeProvider(async () => {
      workerStarted.resolve()
      await finishWorker.promise
      return streamParts(textChunk('Background work finished.'), finishPart('stop'))
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-promote',
      provider,
      parentRegistry: registry,
      foregroundPromoteAfterMs: 1_000
    })

    const parentTurnAbort = new AbortController()
    const spawnPromise = coordinator.spawn(
      { role: 'explorer', task: 'Long foreground task.' },
      { signal: parentTurnAbort.signal }
    )

    await workerStarted.promise
    await vi.advanceTimersByTimeAsync(1_000)
    const spawnRes = await spawnPromise

    expect(spawnRes.runs[0].status).toBe('running_in_background')
    expect(spawnRes.runs[0].promotedToBackground).toBe(true)

    parentTurnAbort.abort(new Error('Parent tool call finished'))
    finishWorker.resolve()

    const waited = await coordinator.wait({ runIds: [spawnRes.runs[0].runId] })
    expect(waited.timedOut).toBe(false)
    expect(waited.completed[0]?.state).toBe('completed')
    expect(waited.completed[0]?.summary).toContain('Background work finished')
  })

  it('user steers a background worker and drains on shutdown when workers are active, then steering injects and drain aborts', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-steer-drain-')
    await writeFile(join(cwd, 'x.ts'), 'export const x = 1\n')
    const { registry } = buildParentRegistry(cwd)

    const step1Started = Promise.withResolvers<void>()
    const releaseStep1 = Promise.withResolvers<void>()
    const secondWorkerStarted = Promise.withResolvers<void>()
    const seenStep2Messages: ChatProviderStreamInput[] = []

    const provider = makeProvider(async (request) => {
      const prompt = JSON.stringify(request.messages)
      if (prompt.includes('FOREVER_BG')) {
        secondWorkerStarted.resolve()
        await new Promise<void>((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => reject(request.signal?.reason), {
            once: true
          })
        })
      }
      if (!prompt.includes('tool-result')) {
        step1Started.resolve()
        await releaseStep1.promise
        return streamParts(
          toolCallChunk('tc-x', 'Read', { file_path: 'x.ts' }),
          finishPart('tool-calls')
        )
      }
      seenStep2Messages.push(request)
      return streamParts(textChunk('Incorporated steering guidance.'), finishPart('stop'))
    })

    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-steer',
      provider,
      parentRegistry: registry
    })

    const bg1 = await coordinator.spawn({
      role: 'explorer',
      task: 'Inspect x.ts',
      background: true
    })
    await step1Started.promise

    const steerRes = await coordinator.send({
      runId: bg1.runs[0].runId,
      message: 'Focus specifically on export x.'
    })
    expect(steerRes.delivery).toBe('steered')

    releaseStep1.resolve()
    const waited = await coordinator.wait({ runIds: [bg1.runs[0].runId] })
    expect(waited.completed[0]?.state).toBe('completed')
    expect(JSON.stringify(seenStep2Messages[0]?.messages)).toContain(
      'Focus specifically on export x.'
    )
    const activity = await coordinator.runStore.listEvents(bg1.runs[0].runId)
    expect(activity.filter((event) => event.kind === 'message_sent')).toHaveLength(1)

    // Launch a second background worker and verify drain() cleanly aborts & settles it.
    const bg2 = await coordinator.spawn({
      role: 'explorer',
      task: 'FOREVER_BG',
      background: true
    })
    await secondWorkerStarted.promise
    expect(coordinator.activeWorkerCount).toBe(1)

    await coordinator.drain('Host shutting down')
    expect(coordinator.activeWorkerCount).toBe(0)
    const runs = await coordinator.list()
    const drainedRun = runs.find((r) => r.runId === bg2.runs[0].runId)
    expect(drainedRun?.state).toBe('aborted')
  })

  it('user denies a mixed batch when custom roles can write, then no worker starts and all writable paths are shown', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-approval-')
    const poolRootDir = await createTemporaryWorkspace('mico-orch-approval-pool-')
    const { registry } = buildParentRegistry(cwd, true)
    const provider = makeProvider(async () => streamParts(textChunk('Done'), finishPart()))
    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-approval',
      parentRegistry: registry,
      provider,
      worktreePool: new WorktreePool({ mainCwd: cwd, poolRootDir }),
      profiles: [{ ...DEFAULT_SUBAGENT_PROFILES.coder, id: 'writer', name: 'Writer' }]
    })
    const reasons: string[] = []
    const tools = new ToolRegistry(cwd, createSubagentTools(coordinator), {
      approvalMode: 'ask',
      requestApproval: async ({ reason }) => {
        reasons.push(reason)
        return false
      }
    })
    const denied = await tools.execute(
      {
        toolCallId: 'batch',
        toolName: 'SpawnAgent',
        input: {
          agents: [
            { role: 'explorer', task: 'Read files' },
            { role: 'writer', task: 'Edit A', ownedPaths: ['a.ts'] },
            { role: 'coder', task: 'Edit B', ownedPaths: ['b.ts'] }
          ]
        }
      },
      new AbortController().signal
    )
    expect(denied.trace.errorKind).toBe('denied')
    expect(reasons).toEqual([expect.stringMatching(/writer.*coder.*a\.ts.*b\.ts/)])
    expect(await coordinator.list()).toEqual([])
  })

  it('user requests a read-only lead when a nested worker resumes, then both shell launches remain read-only', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-orch-read-only-')
    const poolRootDir = await createTemporaryWorkspace('mico-orch-read-only-pool-')
    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const registry = new ToolRegistry(
      mainCwd,
      [registerTool(createBashTool({ analyzer: defaultShellAnalyzer }))],
      {
        requestApproval: async () => true
      }
    )
    const writableMounts: boolean[] = []
    const shell = () => fauxResponse([fauxToolCall('Bash', { command: 'pwd' })])
    const coordinator = new SubagentCoordinator({
      sessionId: 'worker-sandbox',
      parentRegistry: registry,
      worktreePool: pool,
      profiles: [
        {
          ...DEFAULT_SUBAGENT_PROFILES.coder,
          id: 'lead',
          allowedTools: ['Bash', 'SpawnAgent'],
          canDelegate: { maxDepth: 2 }
        }
      ],
      worktreeBash: {
        sandbox: 'bwrap',
        sandboxMode: 'workspace-write',
        spawnProcess: (_command, args) => {
          // Stop at the native process boundary so the test also runs off Linux.
          writableMounts.push(args.includes('--bind'))
          throw new Error('Stopped at the sandbox launch boundary')
        }
      },
      provider: createFauxChatProvider({
        responses: [
          fauxResponse([
            fauxToolCall('SpawnAgent', {
              role: 'coder',
              task: 'Inspect',
              ownedPaths: ['child.ts'],
              mergePolicy: 'manual',
              sandboxMode: 'workspace-write'
            })
          ]),
          shell(),
          fauxResponse('Inspected'),
          fauxResponse('Lead done'),
          shell(),
          fauxResponse('Resumed'),
          shell(),
          fauxResponse('Independent worker done')
        ]
      })
    })
    try {
      await coordinator.spawn({
        role: 'lead',
        task: 'Inspect',
        sandboxMode: 'read-only',
        ownedPaths: ['lead.ts'],
        mergePolicy: 'manual'
      })
      const child = (await coordinator.list()).find((run) => run.delegationDepth === 2)
      if (!child) throw new Error('Expected a nested worker')
      expect(child.sandboxMode).toBe('read-only')
      await coordinator.send({ runId: child.runId, message: 'Continue', wait: true })
      await coordinator.spawn({
        role: 'coder',
        task: 'Change',
        ownedPaths: ['other.ts'],
        mergePolicy: 'manual'
      })
      expect(writableMounts).toEqual([false, false, true])
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user denies a workspace path when it reappears in a worker, then reads and searches still exclude it', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-orch-deny-')
    const poolRootDir = await createTemporaryWorkspace('mico-orch-deny-pool-')
    await writeFile(join(mainCwd, 'open.txt'), 'sample public')
    await writeFile(join(mainCwd, 'private.txt'), 'sample private')
    const { registry } = buildParentRegistry(mainCwd, true, {
      approvalMode: 'auto',
      deniedReadPaths: [join(mainCwd, 'private.txt')]
    })
    const pool = new WorktreePool({ mainCwd, poolRootDir })
    let copied = false
    const provider = makeProvider(async (request) => {
      const reply = request.messages.find((message) => message.role === 'tool')
      if (reply?.role === 'tool')
        return streamParts(textChunk(JSON.stringify(reply.parts)), finishPart())
      const [lease] = pool.listActive()
      copied = lease.baseFileHashes.has('private.txt')
      await writeFile(join(lease.worktreePath, 'private.txt'), 'sample restricted')
      return streamParts(
        toolCallChunk('r', 'Read', { file_path: 'private.txt' }),
        toolCallChunk('g', 'Glob', { pattern: '*.txt' }),
        toolCallChunk('s', 'Grep', { pattern: 'sample', output_mode: 'content' }),
        finishPart('tool-calls')
      )
    })
    const coordinator = new SubagentCoordinator({
      sessionId: 'private',
      provider,
      parentRegistry: registry,
      worktreePool: pool
    })
    try {
      const result = await coordinator.spawn({
        role: 'coder',
        task: 'Inspect the text files',
        ownedPaths: ['open.txt'],
        mergePolicy: 'manual'
      })
      const report = result.runs[0].summary
      expect(report).toContain('deniedReadPaths')
      expect(report).toContain('open.txt')
      expect(report).toContain('sample public')
      expect(report).not.toContain('sample restricted')
      expect(report).not.toContain('private.txt')
      expect(copied).toBe(false)
    } finally {
      await pool.cleanupAll()
    }
  })

  it.each([
    ['partial_budget', 'auto'],
    ['partial_budget', 'manual'],
    ['timeout', 'auto'],
    ['timeout', 'manual']
  ] as const)(
    'user resumes a coder when it hits %s with %s merge, then the isolated edit requires manual review',
    async (state, mergePolicy) => {
      vi.useFakeTimers()
      const mainCwd = await createTemporaryWorkspace('mico-interrupted-')
      const poolRootDir = await createTemporaryWorkspace('mico-interrupted-pool-')
      const { registry } = buildParentRegistry(mainCwd, true, { approvalMode: 'auto' })
      const fileLeases = new FileLeaseRegistry()
      const pool = new WorktreePool({ mainCwd, poolRootDir, fileLeases })
      const before = await computeWorkspaceTreeHash(mainCwd)
      let step = 0
      const provider = makeProvider(async (request) => {
        step += 1
        if (step === 1) {
          return streamParts(
            toolCallChunk('write', 'Write', { file_path: 'draft.txt', content: 'draft' }),
            finishPart('tool-calls')
          )
        }
        if (step === 2 && state === 'timeout') {
          await vi.advanceTimersByTimeAsync(7_000)
          request.signal?.throwIfAborted()
        }
        return streamParts(textChunk(step === 2 ? 'Partial' : 'Reviewed'), finishPart())
      })
      const coordinator = new SubagentCoordinator({
        sessionId: 'interrupted',
        parentRegistry: registry,
        provider,
        worktreePool: pool,
        fileLeases
      })
      try {
        const [run] = (
          await coordinator.spawn({
            role: 'coder',
            task: 'Draft a file',
            isolationMode: 'worktree',
            ownedPaths: ['draft.txt'],
            mergePolicy,
            maxSteps: state === 'partial_budget' ? 1 : 3,
            timeoutMs: 5_000
          })
        ).runs
        const { runId } = run
        const retained = { state: 'ready_for_merge', mergePolicy: 'manual' }
        expect(run).toMatchObject({ state, worktree: retained })
        expect(fileLeases.ownerOf('draft.txt')).toBe(runId)
        expect(await computeWorkspaceTreeHash(mainCwd)).toBe(before)
        expect((await coordinator.inspectWorktreeDiff(runId)).diffText).toContain('+draft')
        const tools = new ToolRegistry(mainCwd, createSubagentTools(coordinator), {
          requestApproval: async () => true
        })
        const waited = await tools.execute(
          { toolCallId: 'wait', toolName: 'WaitAgents', input: { runIds: [runId] } },
          new AbortController().signal
        )
        expect(JSON.parse(waited.result.output)).toMatchObject({
          completed: [{ state, worktree: { ...retained, diffStat: { filesChanged: 1 } } }]
        })

        const reopened = new SubagentCoordinator({
          sessionId: 'interrupted',
          provider,
          parentRegistry: registry,
          runStore: coordinator.runStore,
          worktreePool: new WorktreePool({ mainCwd, poolRootDir })
        })
        await expect(reopened.send({ runId, message: 'Resume' })).rejects.toThrow(
          /original writable worktree/
        )
        const resumed = await tools.execute(
          {
            toolCallId: 'resume',
            toolName: 'SendAgent',
            input: { runId, message: 'Review the draft.' }
          },
          new AbortController().signal
        )
        expect(JSON.parse(resumed.result.output)).toMatchObject({
          state: 'waiting_merge',
          worktree: retained
        })
        const lease = pool.get(runId)
        if (!lease) throw new Error('Expected a retained worktree')
        expect(lease.worktreePath).toBe(run.worktree?.worktreePath)
        expect(await computeWorkspaceTreeHash(mainCwd)).toBe(before)
        const after = await computeWorkspaceTreeHash(lease.worktreePath)
        const decision =
          mergePolicy === 'manual'
            ? await coordinator.discardWorktree(runId)
            : await coordinator.mergeWorktree(runId)
        expect(decision.run.state).toBe(mergePolicy === 'manual' ? 'discarded' : 'merged')
        expect(await computeWorkspaceTreeHash(mainCwd)).toBe(
          mergePolicy === 'manual' ? before : after
        )
        expect(pool.get(runId)).toBeUndefined()
        expect(fileLeases.getLeases(runId)).toEqual([])
      } finally {
        await pool.cleanupAll()
      }
    }
  )

  it.each(['empty', 'unleased', 'denied manifest'])(
    'user interrupts a worker when the patch is %s, then no worktree or file leases are retained',
    async (scenario) => {
      const mainCwd = await createTemporaryWorkspace('mico-no-retention-')
      const poolRootDir = await createTemporaryWorkspace('mico-no-retention-pool-')
      const { registry } = buildParentRegistry(mainCwd, true, { approvalMode: 'auto' })
      const fileLeases = new FileLeaseRegistry()
      const pool = new WorktreePool({ mainCwd, poolRootDir, fileLeases })
      const before = await computeWorkspaceTreeHash(mainCwd)
      const authorize = vi.fn<() => { allowed: false; reason: string }>(() => ({
        allowed: false,
        reason: 'Manifest denied'
      }))
      const coordinator = new SubagentCoordinator({
        sessionId: 'no-retention',
        parentRegistry: registry,
        worktreePool: pool,
        fileLeases,
        authorizeTier1Manifests: authorize,
        provider: makeProvider(async (request) => {
          if (request.toolChoice === 'none') return streamParts(textChunk('Partial'), finishPart())
          if (scenario !== 'empty') {
            const file = scenario === 'unleased' ? 'unleased.txt' : 'Cargo.toml'
            await writeFile(join(pool.listActive()[0].worktreePath, file), 'draft')
          }
          return streamParts(
            toolCallChunk('glob', 'Glob', { pattern: '*' }),
            finishPart('tool-calls')
          )
        })
      })
      try {
        const [run] = (
          await coordinator.spawn({
            role: 'coder',
            task: 'Inspect the manifest',
            ownedPaths: ['Cargo.toml'],
            maxSteps: 1,
            mergePolicy: 'manual'
          })
        ).runs
        expect(run.worktree?.state).toBe('discarded')
        expect(run.state).toBe(scenario === 'denied manifest' ? 'failed' : 'partial_budget')
        expect(authorize).toHaveBeenCalledTimes(scenario === 'denied manifest' ? 1 : 0)
        expect(pool.listActive()).toEqual([])
        expect(fileLeases.listActiveRunIds()).toEqual([])
        expect(await computeWorkspaceTreeHash(mainCwd)).toBe(before)
      } finally {
        await pool.cleanupAll()
      }
    }
  )

  it('user runs coder subagents with manual mergePolicy when reviewing diff, then mainCwd changes only on explicit mergeWorktree', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-orch-wt-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-orch-wt-pool-')
    await writeFile(join(mainCwd, 'feature.ts'), 'export const feature = "v1"\n')
    await writeFile(join(mainCwd, 'other.ts'), 'export const other = "v1"\n')
    const initialTreeHash = await computeWorkspaceTreeHash(mainCwd)

    const { registry } = buildParentRegistry(mainCwd, true, {
      approvalMode: 'auto'
    })
    const worktreePool = new WorktreePool({ mainCwd, poolRootDir })

    const assignments: string[] = []
    const provider = makeProvider(async (request) => {
      const serialized = JSON.stringify(request.messages)
      if (!serialized.includes('tool-result')) {
        assignments.push(collectTextFromRequest(request))
        const targetFile = serialized.includes('UPDATE_FEATURE') ? 'feature.ts' : 'other.ts'
        const content =
          targetFile === 'feature.ts'
            ? 'export const feature = "v2"\n'
            : 'export const other = "discard-me"\n'
        return streamParts(
          toolCallChunk(`write-${targetFile}`, 'Write', { file_path: targetFile, content }),
          finishPart('tool-calls')
        )
      }
      return streamParts(textChunk('Implemented isolated worktree update.'), finishPart('stop'))
    })

    const verifying = Promise.withResolvers<void>()
    const finishVerification = Promise.withResolvers<void>()
    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-wt',
      provider,
      parentRegistry: registry,
      worktreePool,
      patchTransaction: {
        async runVerifyCommand() {
          verifying.resolve()
          await finishVerification.promise
          return { exitCode: 1, stdout: '', stderr: 'Verification failed.' }
        }
      },
      parentApprovalMode: 'auto'
    })

    // Run 1: manual merge -> waiting_merge -> inspectWorktreeDiff -> mergeWorktree.
    const run1 = await coordinator.spawn({
      role: 'coder',
      task: 'UPDATE_FEATURE in the leased file',
      maxSteps: 4,
      timeoutMs: 45_000,
      ownedPaths: ['feature.ts'],
      mergePolicy: 'manual'
    })
    expect(run1.runs[0].state).toBe('waiting_merge')
    expect(assignments[0]).toContain('["feature.ts"]')
    expect(assignments[0]).toContain('4 steps')
    expect(assignments[0]).toContain('45s')
    expect(run1.runs[0].worktree?.state).toBe('ready_for_merge')
    expect(await computeWorkspaceTreeHash(mainCwd)).toBe(initialTreeHash)

    const tools = new ToolRegistry(mainCwd, createSubagentTools(coordinator), {
      approvalMode: 'ask'
    })
    const resume = await tools.preflight(
      {
        toolCallId: 'send-writable',
        toolName: 'SendAgent',
        input: { runId: run1.runs[0].runId, message: 'Continue editing.' }
      },
      new AbortController().signal
    )
    expect(resume).toMatchObject({
      status: 'needs_approval',
      operation: { kind: 'delegate-writable', role: 'coder', ownedPaths: ['feature.ts'] }
    })

    const diff1 = await coordinator.inspectWorktreeDiff(run1.runs[0].runId)
    expect(diff1.diffStat.paths).toEqual(['feature.ts'])
    expect(diff1.diffText).toContain('+export const feature = "v2"')
    expect(await computeWorkspaceTreeHash(mainCwd)).toBe(initialTreeHash)

    const merged = await coordinator.mergeWorktree(run1.runs[0].runId)
    expect(merged.committed).toBe(true)
    expect(merged.run.state).toBe('merged')
    expect(await readFile(join(mainCwd, 'feature.ts'), 'utf8')).toBe(
      'export const feature = "v2"\n'
    )

    // Run 2: manual merge -> waiting_merge -> discardWorktree -> mainCwd untouched.
    const postMergeHash = await computeWorkspaceTreeHash(mainCwd)
    const run2 = await coordinator.spawn({
      role: 'coder',
      task: 'UPDATE_OTHER in other.ts',
      ownedPaths: ['other.ts'],
      mergePolicy: 'manual'
    })
    expect(run2.runs[0].state).toBe('waiting_merge')

    const pending = coordinator.mergeWorktree(run2.runs[0].runId, { verifyCommand: 'check' })
    await verifying.promise
    try {
      await expect(coordinator.discardWorktree(run2.runs[0].runId)).rejects.toThrow(/in progress/i)
      await expect(coordinator.mergeWorktree(run2.runs[0].runId)).rejects.toThrow(/in progress/i)
      await expect(
        coordinator.send({ runId: run2.runs[0].runId, message: 'Change the patch.' })
      ).rejects.toThrow(/in progress/i)
    } finally {
      finishVerification.resolve()
      await pending
    }
    expect(await pending).toMatchObject({ rolledBack: true, run: { state: 'waiting_merge' } })
    expect(await coordinator.inspectWorktreeDiff(run2.runs[0].runId)).toMatchObject({
      diffStat: { paths: ['other.ts'] }
    })
    const discarded = await coordinator.discardWorktree(run2.runs[0].runId, 'Superseded')
    expect(discarded.discarded).toBe(true)
    expect(discarded.run.state).toBe('discarded')
    expect(discarded.run.error).toBeUndefined()
    expect(await computeWorkspaceTreeHash(mainCwd)).toBe(postMergeHash)
    expect(await readFile(join(mainCwd, 'other.ts'), 'utf8')).toBe('export const other = "v1"\n')

    await worktreePool.cleanupAll()
  })

  it('user registers orchestration tools and recovers runs when restarting, then all 4 tools are parallel-safe and runs abort', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-tools-')
    const { registry } = buildParentRegistry(cwd)
    const runStore = new InMemorySubagentRunStore()

    const provider = makeProvider(async () =>
      streamParts(textChunk('Tool response ok.'), finishPart('stop'))
    )
    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-tools',
      provider,
      parentRegistry: registry,
      runStore
    })

    const tools = createSubagentTools(coordinator)
    expect(tools.map((t) => t.definition.name)).toEqual([
      'SpawnAgent',
      'SendAgent',
      'WaitAgents',
      'StopAgent'
    ])
    expect(tools[0].isConcurrencySafe({ task: 'hello' })).toBe(true)
    expect(tools[1].isConcurrencySafe({ runId: 'r1', message: 'hi' })).toBe(true)
    expect(tools[2].isConcurrencySafe({ runIds: ['r1'] })).toBe(true)
    expect(tools[3].isConcurrencySafe({ runId: 'r1', mode: 'wrap_up' })).toBe(true)

    const toolRegistry = new ToolRegistry(cwd, tools)
    const exec = await toolRegistry.execute(
      { toolCallId: 'call-1', toolName: 'SpawnAgent', input: { task: 'Check status' } },
      new AbortController().signal
    )
    expect(exec.result.isError).toBe(false)
    expect(exec.result.output).toContain('Tool response ok.')

    runStore.createRun({
      runId: 'run-crashed',
      sessionId: 'sess-tools',
      role: 'explorer',
      task: 'In-flight before crash',
      state: 'running',
      contextMode: 'isolated',
      isolationMode: 'shared-readonly',
      sandboxMode: 'read-only',
      approvalMode: 'ask',
      delegationDepth: 1,
      budget: {
        stepsUsed: 1,
        maxSteps: 6,
        toolCallsUsed: 0,
        maxToolCalls: 16,
        inputTokensUsed: 100,
        maxInputTokens: 48_000,
        elapsedMs: 500,
        timeoutMs: 120_000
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
      createdAt: 1_000,
      updatedAt: 1_500
    })

    const recovered = runStore.recoverInterrupted('sess-tools', 2_000)
    expect(recovered.map((r) => r.runId)).toEqual(['run-crashed'])
    expect(recovered[0]?.state).toBe('aborted')
  })

  it('user enables foregroundOnly when registering subagent tools, then dead tools and unused fields are pruned', async () => {
    const cwd = await createTemporaryWorkspace('mico-orch-pruned-tools-')
    const { registry } = buildParentRegistry(cwd)
    const provider = makeProvider(async () =>
      streamParts(textChunk('Pruned tool response ok.'), finishPart('stop'))
    )
    const coordinator = new SubagentCoordinator({
      sessionId: 'sess-pruned-tools',
      provider,
      parentRegistry: registry,
      foregroundOnly: true
    })

    const fullTools = createSubagentTools(coordinator, false, false, { writableWorkers: true })
    const readOnlyFullTools = createSubagentTools(coordinator, false, false, {
      writableWorkers: false
    })
    const foregroundTools = createSubagentTools(coordinator, true, false)

    expect(fullTools.map((tool) => tool.definition.name)).toEqual([
      'SpawnAgent',
      'SendAgent',
      'WaitAgents',
      'StopAgent'
    ])
    expect(foregroundTools.map((tool) => tool.definition.name)).toEqual(['SpawnAgent', 'SendAgent'])

    const fullSerialized = JSON.stringify(fullTools.map((tool) => tool.definition))
    const readOnlySerialized = JSON.stringify(readOnlyFullTools.map((tool) => tool.definition))
    const foregroundSerialized = JSON.stringify(foregroundTools.map((tool) => tool.definition))

    // Zero $ref/$defs in any provider schema.
    for (const serialized of [fullSerialized, readOnlySerialized, foregroundSerialized]) {
      expect(serialized).not.toContain('$ref')
      expect(serialized).not.toContain('$defs')
    }

    // Writable mode advertises shared-workspace default and opt-in worktree/non-git/.worktreeinclude/.env/verifyCommand behavior.
    const fullSpawn = fullTools[0].definition
    expect(fullSpawn.description).toContain('shared local workspace directly by default')
    expect(fullSpawn.description).toContain('isolated worktrees')
    expect(fullSpawn.description).toContain('non-git')
    expect(fullSpawn.description).toContain('.worktreeinclude')
    expect(fullSpawn.description).toContain('.env')
    expect(fullSpawn.description).toContain('verifyCommand')
    const fullSpawnSchemaText = JSON.stringify(fullSpawn.inputSchema)
    expect(fullSpawnSchemaText).toContain('"ownedPaths"')
    expect(fullSpawnSchemaText).toContain('"verifyCommand"')
    expect(fullSpawnSchemaText).toContain('"isolationMode"')
    expect(fullSpawnSchemaText).toContain('"mergePolicy"')
    expect(fullSpawnSchemaText).not.toContain('"premises"')

    // Read-only full mode strips writable fields and writable description prose.
    const readOnlySpawn = readOnlyFullTools[0].definition
    expect(readOnlySpawn.description).not.toContain('ownedPaths')
    expect(JSON.stringify(readOnlySpawn.inputSchema)).not.toMatch(
      /"(ownedPaths|verifyCommand|isolationMode|mergePolicy|premises)"/
    )

    // foregroundOnly omits WaitAgents/StopAgent and strips background + writable + premises fields.
    const fgSpawnSchemaText = JSON.stringify(foregroundTools[0].definition.inputSchema)
    const fgSendSchemaText = JSON.stringify(foregroundTools[1].definition.inputSchema)
    expect(fgSpawnSchemaText).not.toMatch(
      /"(background|detached|ownedPaths|verifyCommand|isolationMode|mergePolicy|premises)"/
    )
    expect(fgSendSchemaText).not.toMatch(/"(replyTo|wait|timeoutMs)"/)
    // Quantitatively verify substantial static prefix reduction (>55% smaller than pruned full mode).
    expect(foregroundSerialized.length).toBeLessThan(fullSerialized.length * 0.45)

    // Backward-compatibility: flat `{ task }` calls still validate and execute via SpawnAgentInputSchema.
    const fgRegistry = new ToolRegistry(cwd, foregroundTools)
    const flatExec = await fgRegistry.execute(
      {
        toolCallId: 'call-flat',
        toolName: 'SpawnAgent',
        input: { role: 'explorer', task: 'Verify flat input backward compatibility' }
      },
      new AbortController().signal
    )
    expect(flatExec.result.isError).toBe(false)
    expect(flatExec.result.output).toContain('Pruned tool response ok.')
  })

  it.each([
    ['ask', 'workspace-write', { sandboxMode: 'read-only' }],
    ['auto', 'read-only', { approvalMode: 'ask' }]
  ] as const)(
    'user tightens access when reviewing a resume under %s and %s, then this and later assignments retain both limits',
    async (parentApprovalMode, parentSandboxMode, concurrentLimit) => {
      const mainCwd = await createTemporaryWorkspace('mico-resume-policy-')
      const poolRootDir = await createTemporaryWorkspace('mico-resume-policy-pool-')
      const worktreePool = new WorktreePool({ mainCwd, poolRootDir })
      const { registry } = buildParentRegistry(mainCwd, true, { approvalMode: 'auto' })
      const runStore = new InMemorySubagentRunStore()
      const settings = {
        sessionId: 'resume-policy',
        parentRegistry: registry,
        worktreePool,
        runStore,
        provider: makeProvider(async () => streamParts(textChunk('Inspected'), finishPart()))
      }
      const original = new SubagentCoordinator(settings)
      const events: SubagentStreamEvent[] = []
      const reviewing = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const dispatched: string[] = []
      const restricted = new SubagentCoordinator({
        ...settings,
        parentApprovalMode,
        parentSandboxMode,
        onBeforeDelegate: () => {
          reviewing.resolve()
          return release.promise
        },
        createChildRegistry: ({ allowedTools, approvalMode, sandboxMode, cwd, interceptors }) => {
          dispatched.push(`${approvalMode} ${sandboxMode}`)
          return registry.createAttenuatedChild(allowedTools, {
            approvalMode,
            sandboxMode,
            cwd,
            interceptors
          })
        },
        eventSink: { emit: (event) => events.push(event) }
      })
      try {
        const [{ runId }] = (
          await original.spawn({ role: 'coder', task: 'Inspect', ownedPaths: ['app.ts'] })
        ).runs
        const prior = { sandboxMode: 'workspace-write', approvalMode: 'auto' } as const
        expect(runStore.getRun(runId)).toMatchObject(prior)
        const pending = restricted.send({ runId, message: 'Inspect again', wait: true })
        await reviewing.promise
        runStore.updateRunProgress(runId, { ...concurrentLimit, updatedAt: Date.now() })
        release.resolve()
        await pending
        expect(dispatched).toEqual(['ask read-only'])
        const limits = { sandboxMode: 'read-only', approvalMode: 'ask' }
        expect(events).toContainEqual({
          type: 'run_snapshot',
          run: expect.objectContaining({ runId, state: 'running', ...limits })
        })
        expect(runStore.getRun(runId)).toMatchObject(limits)
        // A late progress report from the earlier assignment cannot restore its broader access.
        runStore.updateRunProgress(runId, { ...prior, updatedAt: Date.now() })
        const reviewed: string[] = []
        const reopened = new SubagentCoordinator({
          ...settings,
          onBeforeDelegate: ({ approvalMode, sandboxMode }) => {
            reviewed.push(`${approvalMode} ${sandboxMode}`)
          }
        })
        await reopened.send({ runId, message: 'Finish', wait: true })
        expect(reviewed).toEqual(['ask read-only'])
      } finally {
        await worktreePool.cleanupAll()
      }
    }
  )

  it('user sets custom worktreeBash defaultTimeoutMs when spawning a coder, then Bash calls use that timeout instead of 120s', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-bash-timeout-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-bash-timeout-pool-')
    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const registry = new ToolRegistry(
      mainCwd,
      [registerTool(createBashTool({ analyzer: defaultShellAnalyzer }))],
      {
        approvalMode: 'ask',
        requestApproval: async () => true
      }
    )
    const childStarted = Promise.withResolvers<void>()
    const toolOutputs: string[] = []

    const coordinator = new SubagentCoordinator({
      sessionId: 'worker-bash-timeout',
      parentRegistry: registry,
      worktreePool: pool,
      worktreeBash: {
        sandbox: 'none',
        failClosed: false,
        defaultTimeoutMs: 7_000,
        spawnProcess: () => {
          vi.useFakeTimers()
          const child = new ChildProcess()
          const stdout = new PassThrough()
          const stderr = new PassThrough()
          Object.defineProperty(child, 'stdout', { value: stdout, configurable: true })
          Object.defineProperty(child, 'stderr', { value: stderr, configurable: true })
          Object.defineProperty(child, 'pid', { value: undefined, configurable: true })
          Object.defineProperty(child, 'kill', {
            value: (signal?: NodeJS.Signals) => {
              Object.defineProperty(child, 'signalCode', {
                value: signal ?? 'SIGTERM',
                configurable: true
              })
              stdout.end()
              stderr.end()
              child.emit('exit', null, signal ?? 'SIGTERM')
              child.emit('close', null, signal ?? 'SIGTERM')
              return true
            },
            configurable: true
          })
          child.on('newListener', (event) => {
            if (event === 'spawn') queueMicrotask(() => child.emit('spawn'))
          })
          childStarted.resolve()
          return child
        }
      },
      provider: makeProvider(async (request) => {
        const toolMsg = request.messages.find((message) => message.role === 'tool')
        if (toolMsg?.role === 'tool') {
          toolOutputs.push(toolMsg.parts[0]?.output ?? '')
          return streamParts(textChunk('Observed bash timeout.'), finishPart('stop'))
        }
        return streamParts(
          toolCallChunk('bash-1', 'Bash', { command: 'sleep 30' }),
          finishPart('tool-calls')
        )
      })
    })
    try {
      const pending = coordinator.spawn({
        role: 'coder',
        task: 'Run a slow command.',
        ownedPaths: ['app.ts'],
        mergePolicy: 'manual'
      })
      await childStarted.promise
      await vi.advanceTimersByTimeAsync(7_001)
      vi.useRealTimers()
      const { runs } = await pending
      expect(runs[0].state).toBe('completed')
      expect(runs[0].worktree?.state).toBe('none')
      expect(pool.listActive()).toEqual([])
      expect(toolOutputs[0]).toContain('Command timed out after 7000 milliseconds')
    } finally {
      vi.useRealTimers()
      await pool.cleanupAll()
    }
  })

  it('user spawns a single coder when no worktree option is set, then it edits shared-workspace directly and resumes cleanly', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-shared-ws-default-')
    const poolRootDir = await createTemporaryWorkspace('mico-shared-ws-pool-')
    await writeFile(join(mainCwd, 'app.ts'), 'export const value = 1\n', 'utf8')
    const pool = new WorktreePool({ mainCwd, poolRootDir })

    const { registry } = buildParentRegistry(mainCwd, true, {
      approvalMode: 'auto',
      sandboxPosture: {
        mode: 'full-access',
        engine: 'none',
        failClosed: false,
        networkPolicy: 'unrestricted',
        allowlistDomains: [],
        inWorktree: false
      }
    })
    const seenPrompts: string[] = []
    let callIdx = 0
    const provider = makeProvider(async (request) => {
      callIdx += 1
      seenPrompts.push(collectTextFromRequest(request))
      if (callIdx === 1) {
        return streamParts(
          toolCallChunk('w1', 'Write', {
            file_path: 'app.ts',
            content: 'export const value = 2\n'
          }),
          finishPart('tool-calls')
        )
      }
      if (callIdx === 2) {
        return streamParts(textChunk('Updated app.ts directly.'), finishPart('stop'))
      }
      if (callIdx === 3) {
        return streamParts(
          toolCallChunk('w2', 'Write', {
            file_path: 'app.ts',
            content: 'export const value = 3\n'
          }),
          finishPart('tool-calls')
        )
      }
      return streamParts(textChunk('Resumed direct edit.'), finishPart('stop'))
    })

    // 1. Works with zero worktreePool configured, preserving full-access sandboxMode.
    const noPoolCoordinator = new SubagentCoordinator({
      sessionId: 'shared-ws-no-pool',
      parentRegistry: registry,
      provider
    })
    expect(noPoolCoordinator.spawnOperation({ role: 'coder', task: 'Edit app.ts' })).toEqual({
      kind: 'delegate-writable',
      role: 'coder',
      ownedPaths: []
    })

    const [{ runId }] = (await noPoolCoordinator.spawn({ role: 'coder', task: 'Edit app.ts' })).runs
    const saved = await noPoolCoordinator.runStore.getRun(runId)
    expect(saved).toMatchObject({
      state: 'completed',
      isolationMode: 'shared-workspace',
      sandboxMode: 'full-access'
    })
    expect(saved?.worktree).toBeUndefined()
    expect(await readFile(join(mainCwd, 'app.ts'), 'utf8')).toBe('export const value = 2\n')
    expect(seenPrompts[0]).toContain('You are editing the shared local workspace directly.')
    expect(seenPrompts[0]).not.toContain('Your current directory is the isolated worktree.')

    expect(await noPoolCoordinator.sendOperation(runId)).toEqual({
      kind: 'delegate-writable',
      role: 'coder',
      ownedPaths: []
    })
    const resumed = await noPoolCoordinator.send({
      runId,
      message: 'Bump value to 3.',
      wait: true
    })
    expect(resumed).toMatchObject({
      delivery: 'resumed',
      state: 'completed',
      summary: 'Resumed direct edit.'
    })
    expect(await readFile(join(mainCwd, 'app.ts'), 'utf8')).toBe('export const value = 3\n')

    // 2. Also defaults to shared-workspace with zero worktree overhead even when worktreePool IS present.
    const acquireSpy = vi.spyOn(pool, 'acquire')
    const withPoolCoordinator = new SubagentCoordinator({
      sessionId: 'shared-ws-with-pool',
      parentRegistry: registry,
      worktreePool: pool,
      provider: createFauxChatProvider({
        responses: [
          fauxResponse([
            fauxToolCall('Write', { file_path: 'app.ts', content: 'export const value = 4\n' })
          ]),
          fauxResponse('Direct edit with pool present.')
        ]
      })
    })
    try {
      const [withPoolRun] = (
        await withPoolCoordinator.spawn({ role: 'coder', task: 'Update app.ts again.' })
      ).runs
      expect(withPoolRun.state).toBe('completed')
      expect((await withPoolCoordinator.runStore.getRun(withPoolRun.runId))?.isolationMode).toBe(
        'shared-workspace'
      )
      expect(acquireSpy).not.toHaveBeenCalled()
      expect(pool.listActive()).toEqual([])
      expect(await readFile(join(mainCwd, 'app.ts'), 'utf8')).toBe('export const value = 4\n')
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user scopes shared-workspace coders when disjoint ownedPaths are given, then leases guard edits and release', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-shared-ws-leases-')
    await writeFile(join(mainCwd, 'a.ts'), 'a=1\n', 'utf8')
    await writeFile(join(mainCwd, 'b.ts'), 'b=1\n', 'utf8')
    await writeFile(join(mainCwd, 'other.ts'), 'other=1\n', 'utf8')
    const { registry } = buildParentRegistry(mainCwd, true, { approvalMode: 'auto' })
    const fileLeases = new FileLeaseRegistry()

    const toolResults: string[] = []
    const coordinator = new SubagentCoordinator({
      sessionId: 'shared-ws-leases',
      parentRegistry: registry,
      fileLeases,
      provider: makeProvider(async (request) => {
        const serialized = JSON.stringify(request.messages)
        const toolMsg = request.messages.find((msg) => msg.role === 'tool')
        if (toolMsg?.role === 'tool') {
          for (const part of toolMsg.parts) {
            toolResults.push(`${part.toolCallId}:${part.isError}:${part.output}`)
          }
          return streamParts(textChunk('Finished scoped edit.'), finishPart('stop'))
        }
        if (serialized.includes('EDIT_A')) {
          return streamParts(
            toolCallChunk('write-a-ok', 'Write', { file_path: 'a.ts', content: 'a=2\n' }),
            toolCallChunk('write-a-blocked', 'Write', {
              file_path: 'other.ts',
              content: 'escaped\n'
            }),
            finishPart('tool-calls')
          )
        }
        return streamParts(
          toolCallChunk('write-b-ok', 'Write', { file_path: 'b.ts', content: 'b=2\n' }),
          finishPart('tool-calls')
        )
      })
    })

    const batch = await coordinator.spawn({
      agents: [
        { role: 'coder', task: 'EDIT_A in a.ts', ownedPaths: ['a.ts'] },
        { role: 'coder', task: 'EDIT_B in b.ts', ownedPaths: ['b.ts'] }
      ]
    })
    expect(batch.runs.map((r) => r.state)).toEqual(['completed', 'completed'])
    for (const run of batch.runs) {
      expect((await coordinator.runStore.getRun(run.runId))?.isolationMode).toBe('shared-workspace')
    }
    expect(await readFile(join(mainCwd, 'a.ts'), 'utf8')).toBe('a=2\n')
    expect(await readFile(join(mainCwd, 'b.ts'), 'utf8')).toBe('b=2\n')
    expect(await readFile(join(mainCwd, 'other.ts'), 'utf8')).toBe('other=1\n')
    expect(
      toolResults.some(
        (entry) =>
          entry.startsWith('write-a-blocked:true:') && entry.includes('File lease violation')
      )
    ).toBe(true)
    expect(fileLeases.listActiveRunIds()).toEqual([])
  })

  it('user requests shared-readonly when a role can write, then no worker starts', async () => {
    const cwd = await createTemporaryWorkspace('mico-readonly-')
    const { registry } = buildParentRegistry(cwd, true)
    const coordinator = new SubagentCoordinator({
      sessionId: 'readonly-request',
      parentRegistry: registry,
      provider: createFauxChatProvider({ responses: [fauxResponse('Done')] })
    })
    await expect(
      coordinator.spawn({ role: 'coder', task: 'Read only', isolationMode: 'shared-readonly' })
    ).rejects.toThrow(/shared-readonly/)
    expect(await coordinator.list()).toEqual([])
  })

  it('user selects a manual profile when delegating edits, then changes wait for review', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-profile-review-')
    const poolRootDir = await createTemporaryWorkspace('mico-profile-pool-')
    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const { registry } = buildParentRegistry(mainCwd, true, { approvalMode: 'auto' })
    await writeFile(join(mainCwd, 'message.txt'), 'original')
    const coordinator = new SubagentCoordinator({
      sessionId: 'manual-profile',
      parentRegistry: registry,
      worktreePool: pool,
      profiles: [{ ...DEFAULT_SUBAGENT_PROFILES.coder, mergePolicy: 'manual' }],
      provider: createFauxChatProvider({
        responses: [
          fauxResponse([fauxToolCall('Write', { file_path: 'message.txt', content: 'new' })]),
          fauxResponse('Updated message.')
        ]
      })
    })
    try {
      const { runs } = await coordinator.spawn({ role: 'coder', task: 'Update the message' })
      expect(runs[0].state).toBe('waiting_merge')
      expect(await readFile(join(mainCwd, 'message.txt'), 'utf8')).toBe('original')
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user requests worktree isolation when spawning a coder, then patch transactions run and missing prerequisites reject', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-explicit-wt-')
    const poolRootDir = await createTemporaryWorkspace('mico-explicit-wt-pool-')
    await writeFile(join(mainCwd, 'module.ts'), 'export const n = 1\n', 'utf8')
    const { registry } = buildParentRegistry(mainCwd, true, { approvalMode: 'auto' })
    const pool = new WorktreePool({ mainCwd, poolRootDir })

    const noPoolCoordinator = new SubagentCoordinator({
      sessionId: 'explicit-wt-no-pool',
      parentRegistry: registry,
      provider: createFauxChatProvider({ responses: [] })
    })
    await expect(
      noPoolCoordinator.spawn({
        role: 'coder',
        task: 'Edit in worktree',
        isolationMode: 'worktree',
        ownedPaths: ['module.ts']
      })
    ).rejects.toThrow(/worktreePool/)

    const coordinator = new SubagentCoordinator({
      sessionId: 'explicit-wt',
      parentRegistry: registry,
      worktreePool: pool,
      provider: createFauxChatProvider({
        responses: [
          fauxResponse([
            fauxToolCall('Write', { file_path: 'module.ts', content: 'export const n = 2\n' })
          ]),
          fauxResponse('Patched module.ts in worktree.')
        ]
      })
    })
    try {
      await expect(
        coordinator.spawn({
          role: 'coder',
          task: 'Edit without ownedPaths',
          isolationMode: 'worktree'
        })
      ).rejects.toThrow(/requires non-empty ownedPaths/)

      const [run] = (
        await coordinator.spawn({
          role: 'coder',
          task: 'Edit module.ts',
          isolationMode: 'worktree',
          ownedPaths: ['module.ts']
        })
      ).runs
      expect(run).toMatchObject({
        state: 'completed',
        patchCommitted: true,
        appliedFiles: ['module.ts'],
        worktree: { state: 'merged', mergePolicy: 'auto' }
      })
      expect((await coordinator.runStore.getRun(run.runId))?.isolationMode).toBe('worktree')
      expect(await readFile(join(mainCwd, 'module.ts'), 'utf8')).toBe('export const n = 2\n')
      expect(pool.listActive()).toEqual([])
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user spawns overlapping or unscoped coders when worktreePool exists, then they auto-isolate into manual worktrees', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-auto-isolate-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-auto-isolate-pool-')
    await writeFile(join(mainCwd, 'shared.ts'), 'export const v = 0\n', 'utf8')
    await writeFile(join(mainCwd, 'outside.ts'), 'export const out = 0\n', 'utf8')
    const { registry } = buildParentRegistry(mainCwd, true, { approvalMode: 'auto' })
    const fileLeases = new FileLeaseRegistry()
    const pool = new WorktreePool({ mainCwd, poolRootDir, fileLeases })

    const blockedOutsideResults: string[] = []
    const coordinator = new SubagentCoordinator({
      sessionId: 'auto-isolate-batch',
      parentRegistry: registry,
      worktreePool: pool,
      fileLeases,
      provider: makeProvider(async (request) => {
        const serialized = JSON.stringify(request.messages)
        const toolMsg = request.messages.find((msg) => msg.role === 'tool')
        if (toolMsg?.role === 'tool') {
          for (const part of toolMsg.parts) {
            if (part.isError) blockedOutsideResults.push(part.output)
          }
          return streamParts(textChunk('Isolated change ready.'), finishPart('stop'))
        }
        if (serialized.includes('OVERLAP_1')) {
          return streamParts(
            toolCallChunk('ov1', 'Write', {
              file_path: 'shared.ts',
              content: 'export const v = 1\n'
            }),
            toolCallChunk('ov1-out', 'Write', {
              file_path: 'outside.ts',
              content: 'should be blocked\n'
            }),
            finishPart('tool-calls')
          )
        }
        if (serialized.includes('OVERLAP_2')) {
          return streamParts(
            toolCallChunk('ov2', 'Write', {
              file_path: 'shared.ts',
              content: 'export const v = 2\n'
            }),
            finishPart('tool-calls')
          )
        }
        if (serialized.includes('OMITTED_1')) {
          return streamParts(
            toolCallChunk('om1', 'Write', {
              file_path: 'shared.ts',
              content: 'export const v = 10\n'
            }),
            finishPart('tool-calls')
          )
        }
        return streamParts(
          toolCallChunk('om2', 'Write', {
            file_path: 'shared.ts',
            content: 'export const v = 20\n'
          }),
          finishPart('tool-calls')
        )
      })
    })

    try {
      // 1. Overlapping ownedPaths in one batch -> both auto-upgrade to manual-merge worktrees and keep scope guards.
      const overlapping = await coordinator.spawn({
        agents: [
          { role: 'coder', task: 'OVERLAP_1', ownedPaths: ['shared.ts'] },
          { role: 'coder', task: 'OVERLAP_2', ownedPaths: ['shared.ts'] }
        ]
      })
      expect(overlapping.runs.map((r) => r.state)).toEqual(['waiting_merge', 'waiting_merge'])
      for (const run of overlapping.runs) {
        expect(await coordinator.runStore.getRun(run.runId)).toMatchObject({
          isolationMode: 'worktree',
          worktree: { state: 'ready_for_merge', mergePolicy: 'manual' }
        })
      }
      expect(blockedOutsideResults.some((msg) => msg.includes('File lease violation'))).toBe(true)
      expect(await readFile(join(mainCwd, 'shared.ts'), 'utf8')).toBe('export const v = 0\n')
      expect(await readFile(join(mainCwd, 'outside.ts'), 'utf8')).toBe('export const out = 0\n')

      for (const run of overlapping.runs) {
        await coordinator.discardWorktree(run.runId)
      }

      // 2. Omitted ownedPaths in a concurrent batch -> both auto-upgrade to manual-merge worktrees.
      const omitted = await coordinator.spawn({
        agents: [
          { role: 'coder', task: 'OMITTED_1' },
          { role: 'coder', task: 'OMITTED_2' }
        ]
      })
      expect(omitted.runs.map((r) => r.state)).toEqual(['waiting_merge', 'waiting_merge'])
      for (const run of omitted.runs) {
        expect(await coordinator.runStore.getRun(run.runId)).toMatchObject({
          isolationMode: 'worktree',
          worktree: { state: 'ready_for_merge', mergePolicy: 'manual' }
        })
      }
      expect(await readFile(join(mainCwd, 'shared.ts'), 'utf8')).toBe('export const v = 0\n')

      for (const run of omitted.runs) {
        await coordinator.discardWorktree(run.runId)
      }

      // 3. Second writable worker spawned while an unscoped shared-workspace coder is still active auto-isolates.
      const bgStarted = Promise.withResolvers<void>()
      const bgRelease = Promise.withResolvers<void>()
      const concurrentCoordinator = new SubagentCoordinator({
        sessionId: 'auto-isolate-active-bg',
        parentRegistry: registry,
        worktreePool: pool,
        fileLeases,
        provider: makeProvider(async (request) => {
          const text = collectTextFromRequest(request)
          const hasToolResult = request.messages.some((msg) => msg.role === 'tool')
          if (text.includes('BG_WRITER')) {
            bgStarted.resolve()
            await bgRelease.promise
            return streamParts(textChunk('Background shared edit done.'), finishPart('stop'))
          }
          if (!hasToolResult) {
            return streamParts(
              toolCallChunk('fg-w', 'Write', {
                file_path: 'shared.ts',
                content: 'export const v = 99\n'
              }),
              finishPart('tool-calls')
            )
          }
          return streamParts(textChunk('Second writer isolated.'), finishPart('stop'))
        })
      })
      const [bgRun] = (
        await concurrentCoordinator.spawn({
          role: 'coder',
          task: 'BG_WRITER edit in shared workspace',
          background: true
        })
      ).runs
      await bgStarted.promise
      try {
        expect((await concurrentCoordinator.runStore.getRun(bgRun.runId))?.isolationMode).toBe(
          'shared-workspace'
        )
        const [secondRun] = (
          await concurrentCoordinator.spawn({
            role: 'coder',
            task: 'SECOND_WRITER edit shared.ts',
            ownedPaths: ['shared.ts']
          })
        ).runs
        expect(secondRun.state).toBe('waiting_merge')
        expect(await concurrentCoordinator.runStore.getRun(secondRun.runId)).toMatchObject({
          isolationMode: 'worktree',
          worktree: { state: 'ready_for_merge', mergePolicy: 'manual' }
        })
        await concurrentCoordinator.discardWorktree(secondRun.runId)
      } finally {
        bgRelease.resolve()
        await concurrentCoordinator.wait({ runIds: [bgRun.runId] })
      }
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user finishes a worktree run when zero files changed, then the untouched worktree and leases auto-clean', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-clean-wt-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-clean-wt-pool-')
    await writeFile(join(mainCwd, 'readonly.ts'), 'export const ok = true\n', 'utf8')
    const { registry } = buildParentRegistry(mainCwd, true, { approvalMode: 'auto' })
    const fileLeases = new FileLeaseRegistry()
    const pool = new WorktreePool({ mainCwd, poolRootDir, fileLeases })

    const coordinator = new SubagentCoordinator({
      sessionId: 'clean-wt',
      parentRegistry: registry,
      worktreePool: pool,
      fileLeases,
      provider: createFauxChatProvider({
        responses: [
          fauxResponse([fauxToolCall('Read', { file_path: 'readonly.ts' })]),
          fauxResponse('No edits were required.')
        ]
      })
    })
    try {
      const [run] = (
        await coordinator.spawn({
          role: 'coder',
          task: 'Check readonly.ts and edit only if broken.',
          isolationMode: 'worktree',
          ownedPaths: ['readonly.ts'],
          mergePolicy: 'manual'
        })
      ).runs
      expect(run.state).toBe('completed')
      expect(run.worktree).toMatchObject({
        state: 'none',
        diffStat: { filesChanged: 0, paths: [] }
      })
      expect(run.worktree?.worktreePath).toBeUndefined()
      expect(pool.listActive()).toEqual([])
      expect(fileLeases.listActiveRunIds()).toEqual([])
    } finally {
      await pool.cleanupAll()
    }
  })

  it('user spawns a managed parallel batch when background is omitted, then all workers settle in foreground', async () => {
    const cwd = await createTemporaryWorkspace('mico-fg-parallel-batch-')
    const { registry } = buildParentRegistry(cwd)
    const started: string[] = []
    const bothStarted = Promise.withResolvers<void>()
    const releaseBoth = Promise.withResolvers<void>()
    const seenToolNames: string[][] = []

    const coordinator = new SubagentCoordinator({
      sessionId: 'fg-parallel-batch',
      managedDelegation: true,
      parentOrchestrationTools: ['SpawnAgent', 'SendAgent', 'WaitAgents'],
      parentRegistry: registry,
      forkStaggerMs: 0,
      getForkContext: () => ({
        messages: [
          { role: 'system', parts: [{ type: 'text', text: 'Shared parent system.' }] },
          { role: 'user', parts: [{ type: 'text', text: 'Warm context.' }] }
        ]
      }),
      provider: makeProvider(async (request) => {
        seenToolNames.push((request.tools ?? []).map((tool) => tool.name))
        const text = collectTextFromRequest(request)
        const tag = /BATCH_(\w+)/.exec(text)?.[1] ?? 'UNKNOWN'
        started.push(tag)
        if (started.length === 2) bothStarted.resolve()
        if (tag === 'A' || tag === 'B') await releaseBoth.promise
        return streamParts(textChunk(`Result ${tag}`), finishPart('stop'))
      })
    })
    const closeTurn = coordinator.openParentTurn(
      () => true,
      () => false
    )
    try {
      // Isolated parallel batch runs concurrently and settles directly in foreground.
      const batchPromise = coordinator.spawn(
        {
          agents: [
            { role: 'explorer', task: 'Run BATCH_A' },
            { role: 'explorer', task: 'Run BATCH_B' }
          ]
        },
        { receiveMessages: true }
      )
      await bothStarted.promise
      expect(started.sort()).toEqual(['A', 'B'])
      releaseBoth.resolve()
      const isolated = await batchPromise
      expect(isolated.runs).toMatchObject([
        { status: 'settled', state: 'completed', summary: 'Result A' },
        { status: 'settled', state: 'completed', summary: 'Result B' }
      ])
      expect(seenToolNames.slice(0, 2).every((names) => names.includes('MessageParent'))).toBe(true)

      // Fork parallel batch also awaits in foreground without injecting MessageParent into the cached tool prefix.
      seenToolNames.length = 0
      const forked = await coordinator.spawn(
        {
          agents: [
            { role: 'explorer', task: 'Run BATCH_F1', contextMode: 'fork' },
            { role: 'explorer', task: 'Run BATCH_F2', contextMode: 'fork' }
          ]
        },
        { receiveMessages: true }
      )
      expect(forked.runs).toMatchObject([
        {
          status: 'settled',
          state: 'completed',
          effectiveContextMode: 'fork',
          summary: 'Result F1'
        },
        {
          status: 'settled',
          state: 'completed',
          effectiveContextMode: 'fork',
          summary: 'Result F2'
        }
      ])
      expect(seenToolNames.every((names) => !names.includes('MessageParent'))).toBe(true)
    } finally {
      releaseBoth.resolve()
      closeTurn()
      await coordinator.drain()
    }
  })

  it('user interrupts a foreground batch when a worker asks or steering arrives, then active siblings promote', async () => {
    const cwd = await createTemporaryWorkspace('mico-fg-batch-promote-')
    const { registry } = buildParentRegistry(cwd)
    const fastSettled = Promise.withResolvers<void>()
    const slowStarted = Promise.withResolvers<void>()
    const slowRelease = Promise.withResolvers<void>()
    const askRelease = Promise.withResolvers<void>()

    const coordinator = new SubagentCoordinator({
      sessionId: 'fg-batch-promote',
      managedDelegation: true,
      parentOrchestrationTools: ['SpawnAgent', 'SendAgent'],
      parentRegistry: registry,
      provider: makeProvider(async (request) => {
        const text = collectTextFromRequest(request)
        if (text.includes('FAST_DONE')) {
          return streamParts(textChunk('Fast result'), finishPart('stop'))
        }
        if (text.includes('ASK_PARENT')) {
          if (!request.messages.some((m) => m.role === 'tool')) {
            await fastSettled.promise
            return streamParts(
              toolCallChunk('ask-1', 'MessageParent', {
                message: 'Need direction?',
                kind: 'blocked'
              }),
              finishPart('tool-calls')
            )
          }
          await askRelease.promise
          return streamParts(textChunk('Answered result'), finishPart('stop'))
        }
        slowStarted.resolve()
        await slowRelease.promise
        return streamParts(textChunk('Slow result'), finishPart('stop'))
      }),
      eventSink: {
        emit(event) {
          if (
            event.type === 'run_snapshot' &&
            event.run.task.includes('FAST_DONE') &&
            event.run.state === 'completed'
          ) {
            fastSettled.resolve()
          }
        }
      }
    })
    const closeTurn = coordinator.openParentTurn(
      () => true,
      () => false
    )
    try {
      // 1. Question from one worker promotes the still-running sibling while preserving the settled sibling's result.
      const qBatch = await coordinator.spawn(
        {
          agents: [
            { role: 'explorer', task: 'FAST_DONE' },
            { role: 'explorer', task: 'ASK_PARENT' }
          ]
        },
        { receiveMessages: true }
      )
      expect(qBatch.runs[0]).toMatchObject({
        status: 'settled',
        state: 'completed',
        summary: 'Fast result'
      })
      expect(qBatch.runs[1]).toMatchObject({
        status: 'running_in_background',
        promotedToBackground: true
      })
      const askRunId = qBatch.runs[1].runId
      const [pendingMsg] = coordinator.pendingWorkerMessages()
      expect(pendingMsg).toMatchObject({
        runId: askRunId,
        message: 'Need direction?',
        kind: 'blocked'
      })
      await coordinator.send(
        { runId: askRunId, message: 'Proceed.', replyTo: pendingMsg.messageId, wait: false },
        { receiveMessages: true }
      )
      askRelease.resolve()
      expect(await coordinator.wait({ runIds: [askRunId] })).toMatchObject({
        completed: [{ runId: askRunId, state: 'completed', summary: 'Answered result' }]
      })

      // 2. promoteForegroundWorkers() promotes active foreground workers non-destructively and returns promoted count.
      const slowBatchPromise = coordinator.spawn(
        {
          agents: [{ role: 'explorer', task: 'SLOW_WORKER' }]
        },
        { receiveMessages: true }
      )
      await slowStarted.promise
      expect(coordinator.promoteForegroundWorkers()).toBe(1)
      expect(coordinator.promoteForegroundWorkers()).toBe(0)
      const slowBatch = await slowBatchPromise
      expect(slowBatch.runs[0]).toMatchObject({
        status: 'running_in_background',
        promotedToBackground: true
      })
      slowRelease.resolve()
      expect(await coordinator.wait({ runIds: [slowBatch.runs[0].runId] })).toMatchObject({
        completed: [{ runId: slowBatch.runs[0].runId, state: 'completed', summary: 'Slow result' }]
      })
    } finally {
      fastSettled.resolve()
      askRelease.resolve()
      slowRelease.resolve()
      closeTurn()
      await coordinator.drain()
    }
  })

  it('user dispatches task nodes when prerequisites are verified, then outcomes sync and unlock next waves', async () => {
    const cwd = await createTemporaryWorkspace('mico-dag-dispatch-')
    await writeFile(join(cwd, 'feature.ts'), 'export const value = 1\n', 'utf8')
    const taskGraphStore = createInMemoryTaskGraphStore()
    const runStore = new InMemorySubagentRunStore()
    const observedPrompts: string[] = []
    let observedInProgressStatus: string | undefined
    let coordinator: SubagentCoordinator | undefined

    const provider = makeProvider(async (request) => {
      const text = collectTextFromRequest(request)
      observedPrompts.push(text)
      if (text.includes('Build feature')) {
        observedInProgressStatus = taskGraphStore
          .read()
          .nodes.find((node) => node.nodeId === 'code-1')?.status
        if (!text.includes('Updated feature.ts')) {
          const alreadyEdited = request.messages.some((message) => message.role === 'tool')
          if (!alreadyEdited) {
            return streamParts(
              toolCallChunk('write-feature', 'Write', {
                file_path: 'feature.ts',
                content: 'export const value = 2\n'
              }),
              finishPart('tool-calls')
            )
          }
        }
        return streamParts(textChunk('Implemented feature.ts cleanly.'), finishPart('stop'))
      }
      if (text.includes('Failing verification')) {
        throw new Error('Verification check failed on edge case.')
      }
      return streamParts(textChunk('Verified feature.ts passes.'), finishPart('stop'))
    })

    const registry = createWorkspaceTools(cwd, {
      approvalMode: 'auto',
      requestApproval: async () => true,
      taskGraphStore,
      sessionId: 'sess-dag',
      subagents: {
        provider,
        store: runStore,
        onCoordinatorCreated: (created) => {
          coordinator = created
        }
      }
    })

    const signal = new AbortController().signal

    // Seed DAG: code-1 (coder, shared-workspace, scopeFiles) -> verify-1 (verifier).
    const seeded = await registry.execute(
      {
        toolCallId: 'tg-seed',
        toolName: 'UpdateTaskGraph',
        input: {
          expectedGraphRevision: 0,
          upsertNodes: [
            {
              nodeId: 'code-1',
              title: 'Implement feature module',
              role: 'coder',
              isolationMode: 'shared-workspace',
              scopeFiles: ['feature.ts'],
              acceptanceCheck: 'feature.ts exports value = 2'
            },
            {
              nodeId: 'verify-1',
              title: 'Verify feature module',
              dependsOn: ['code-1'],
              role: 'verifier',
              isolationMode: 'shared-readonly',
              acceptanceCheck: 'Confirm value = 2'
            }
          ]
        }
      },
      signal
    )
    expect(seeded.result.isError).toBe(false)
    expect(JSON.parse(seeded.result.output).autoDispatchableNodeIds).toEqual(['code-1'])

    // Dispatching verify-1 before code-1 is verified is rejected cleanly.
    const blocked = await registry.execute(
      {
        toolCallId: 'spawn-blocked',
        toolName: 'SpawnAgent',
        input: {
          agents: [{ taskNodeId: 'verify-1', task: 'Verify before code finishes' }]
        }
      },
      signal
    )
    expect(blocked.result.isError).toBe(true)
    expect(blocked.result.output).toContain('code-1')

    // Dispatching code-1 inherits role, title, scopeFiles, isolationMode, and acceptanceCheck prompt note.
    const wave1 = await registry.execute(
      {
        toolCallId: 'spawn-wave1',
        toolName: 'SpawnAgent',
        input: {
          agents: [{ taskNodeId: 'code-1', task: 'Build feature' }]
        }
      },
      signal
    )
    expect(wave1.result.isError).toBe(false)
    const wave1Payload = JSON.parse(wave1.result.output)
    const codeRunId: string = wave1Payload.runId
    expect(wave1Payload).toMatchObject({
      role: 'coder',
      taskNodeId: 'code-1',
      state: 'completed'
    })
    expect(observedInProgressStatus).toBe('in_progress')
    expect(observedPrompts[0]).toContain(
      'Acceptance check for task node "code-1": feature.ts exports value = 2'
    )
    expect(await readFile(join(cwd, 'feature.ts'), 'utf8')).toBe('export const value = 2\n')

    const storedCodeRun = runStore.getRun(codeRunId)
    expect(storedCodeRun).toMatchObject({
      runId: codeRunId,
      role: 'coder',
      title: 'Implement feature module',
      taskNodeId: 'code-1',
      isolationMode: 'shared-workspace',
      state: 'completed'
    })
    expect(coordinator?.isVerifiedTaskReceipt(`subagent:${codeRunId}`, 'code-1')).toBe(true)
    expect(coordinator?.isVerifiedTaskReceipt(`subagent:${codeRunId}`, 'verify-1')).toBe(false)

    // TaskGraph automatically transitioned code-1 -> verified with subagent:<runId>, unlocking verify-1!
    const afterWave1 = await registry.execute(
      { toolCallId: 'tg-read-1', toolName: 'ReadTaskGraph', input: {} },
      signal
    )
    const afterWave1Data = JSON.parse(afterWave1.result.output)
    expect(afterWave1Data.autoDispatchableNodeIds).toEqual(['verify-1'])
    expect(
      afterWave1Data.nodes.find((n: { nodeId: string }) => n.nodeId === 'code-1')
    ).toMatchObject({
      status: 'verified',
      assignedRunId: codeRunId,
      evidenceReceiptId: `subagent:${codeRunId}`,
      attemptCount: 1
    })

    // Already-verified node cannot be dispatched again.
    const duplicateVerified = await registry.execute(
      {
        toolCallId: 'spawn-verified-again',
        toolName: 'SpawnAgent',
        input: {
          agents: [{ taskNodeId: 'code-1', task: 'Re-run verified node' }]
        }
      },
      signal
    )
    expect(duplicateVerified.result.isError).toBe(true)
    expect(duplicateVerified.result.output).toContain('verified')

    // Worker failure transitions verify-1 -> failed with concise notes, allowing localized replan.
    const failedWave2 = await registry.execute(
      {
        toolCallId: 'spawn-wave2-fail',
        toolName: 'SpawnAgent',
        input: {
          agents: [{ taskNodeId: 'verify-1', task: 'Failing verification' }]
        }
      },
      signal
    )
    expect(failedWave2.result.isError).toBe(false)
    const failedRunId: string = JSON.parse(failedWave2.result.output).runId
    const failedGraph = taskGraphStore.read()
    const failedNode = failedGraph.nodes.find((node) => node.nodeId === 'verify-1')
    expect(failedNode).toMatchObject({
      status: 'failed',
      assignedRunId: failedRunId,
      attemptCount: 1
    })
    expect(failedNode?.notes).toContain('Verification check failed on edge case.')

    const replanned = await registry.execute(
      {
        toolCallId: 'tg-replan',
        toolName: 'UpdateTaskGraph',
        input: {
          expectedGraphRevision: failedGraph.graphRevision,
          replanFailedNodeId: 'verify-1',
          upsertNodes: []
        }
      },
      signal
    )
    expect(replanned.result.isError).toBe(false)
    const replannedNode = taskGraphStore.read().nodes.find((node) => node.nodeId === 'verify-1')
    expect(replannedNode).toMatchObject({
      status: 'pending',
      role: 'verifier',
      isolationMode: 'shared-readonly'
    })
    expect(replannedNode?.assignedRunId).toBeUndefined()

    // Re-dispatching verify-1 after replan succeeds and verifies the whole DAG.
    const wave2Retry = await registry.execute(
      {
        toolCallId: 'spawn-wave2-pass',
        toolName: 'SpawnAgent',
        input: {
          agents: [{ taskNodeId: 'verify-1', task: 'Run clean verification' }]
        }
      },
      signal
    )
    expect(wave2Retry.result.isError).toBe(false)
    const passRunId: string = JSON.parse(wave2Retry.result.output).runId
    expect(taskGraphStore.read().nodes.find((node) => node.nodeId === 'verify-1')).toMatchObject({
      status: 'verified',
      assignedRunId: passRunId,
      evidenceReceiptId: `subagent:${passRunId}`,
      attemptCount: 2
    })
  })

  it('user merges or discards bound worktrees when reviewing changes, then linked task nodes update cleanly', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-dag-wt-')
    const poolRootDir = await createTemporaryWorkspace('mico-dag-wt-pool-')
    await writeFile(join(mainCwd, 'a.txt'), 'init-a\n', 'utf8')
    await writeFile(join(mainCwd, 'b.txt'), 'init-b\n', 'utf8')
    const pool = new WorktreePool({ mainCwd, poolRootDir })
    const taskGraphStore = createInMemoryTaskGraphStore()
    const runStore = new InMemorySubagentRunStore()
    let coordinator: SubagentCoordinator | undefined

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Write', { file_path: 'a.txt', content: 'merged-a\n' })]),
        fauxResponse('Edited a.txt.'),
        fauxResponse([fauxToolCall('Write', { file_path: 'b.txt', content: 'discarded-b\n' })]),
        fauxResponse('Edited b.txt.')
      ]
    })

    const registry = createWorkspaceTools(mainCwd, {
      approvalMode: 'auto',
      requestApproval: async () => true,
      taskGraphStore,
      sessionId: 'sess-wt-dag',
      subagents: {
        provider,
        store: runStore,
        worktreePool: pool,
        onCoordinatorCreated: (created) => {
          coordinator = created
        }
      }
    })

    const signal = new AbortController().signal
    try {
      await registry.execute(
        {
          toolCallId: 'tg-wt-seed',
          toolName: 'UpdateTaskGraph',
          input: {
            expectedGraphRevision: 0,
            upsertNodes: [
              {
                nodeId: 'edit-a',
                title: 'Update file A',
                role: 'coder',
                isolationMode: 'worktree',
                scopeFiles: ['a.txt'],
                acceptanceCheck: 'a.txt updated'
              },
              {
                nodeId: 'after-a',
                title: 'Follow-up after A',
                dependsOn: ['edit-a'],
                role: 'explorer'
              },
              {
                nodeId: 'edit-b',
                title: 'Update file B',
                role: 'coder',
                isolationMode: 'worktree',
                scopeFiles: ['b.txt'],
                acceptanceCheck: 'b.txt updated'
              }
            ]
          }
        },
        signal
      )

      const launchA = await registry.execute(
        {
          toolCallId: 'spawn-a',
          toolName: 'SpawnAgent',
          input: {
            agents: [{ taskNodeId: 'edit-a', task: 'Write merged-a', mergePolicy: 'manual' }]
          }
        },
        signal
      )
      expect(launchA.result.isError).toBe(false)
      const runAId: string = JSON.parse(launchA.result.output).runId
      expect(taskGraphStore.read().nodes.find((n) => n.nodeId === 'edit-a')).toMatchObject({
        status: 'in_progress',
        assignedRunId: runAId,
        notes: 'Changes ready for merge review.'
      })

      // Before merge, downstream after-a is NOT auto-dispatchable.
      const beforeMergeRead = await registry.execute(
        { toolCallId: 'read-before-merge', toolName: 'ReadTaskGraph', input: {} },
        signal
      )
      expect(JSON.parse(beforeMergeRead.result.output).autoDispatchableNodeIds).toEqual(['edit-b'])

      // Merging runA verifies edit-a and unlocks after-a in autoDispatchableNodeIds!
      const merged = await coordinator!.mergeWorktree(runAId)
      expect(merged.committed).toBe(true)
      expect(taskGraphStore.read().nodes.find((n) => n.nodeId === 'edit-a')).toMatchObject({
        status: 'verified',
        assignedRunId: runAId,
        evidenceReceiptId: `subagent:${runAId}`
      })
      const afterMergeRead = await registry.execute(
        { toolCallId: 'read-after-merge', toolName: 'ReadTaskGraph', input: {} },
        signal
      )
      expect(JSON.parse(afterMergeRead.result.output).autoDispatchableNodeIds).toEqual([
        'after-a',
        'edit-b'
      ])

      // Discarding runB marks edit-b as failed with discard note.
      const launchB = await registry.execute(
        {
          toolCallId: 'spawn-b',
          toolName: 'SpawnAgent',
          input: {
            agents: [{ taskNodeId: 'edit-b', task: 'Write discarded-b', mergePolicy: 'manual' }]
          }
        },
        signal
      )
      expect(launchB.result.isError).toBe(false)
      const runBId: string = JSON.parse(launchB.result.output).runId
      const discarded = await coordinator!.discardWorktree(runBId, 'Superseded approach')
      expect(discarded.discarded).toBe(true)
      expect(taskGraphStore.read().nodes.find((n) => n.nodeId === 'edit-b')).toMatchObject({
        status: 'failed',
        assignedRunId: runBId,
        notes: 'Worktree changes were discarded.'
      })
    } finally {
      await coordinator?.drain()
      await pool.cleanupAll()
    }
  })

  it('user spawns planner and reader workers when TaskGraph is enabled, then roles receive scoped DAG tools', async () => {
    const cwd = await createTemporaryWorkspace('mico-planner-dag-')
    const taskGraphStore = createInMemoryTaskGraphStore()
    const observedToolsByRole = new Map<string, string[]>()

    const provider = makeProvider(async (request) => {
      const prompt = collectTextFromRequest(request)
      const toolNames = (request.tools ?? []).map((tool) => tool.name)
      const roleMatch = /\((planner|explorer|verifier|adversary)\)/.exec(prompt)
      if (roleMatch) {
        observedToolsByRole.set(roleMatch[1], toolNames)
      }
      if (roleMatch?.[1] === 'planner' && !request.messages.some((m) => m.role === 'tool')) {
        return streamParts(
          toolCallChunk('planner-upd', 'UpdateTaskGraph', {
            expectedGraphRevision: 0,
            upsertNodes: [
              {
                nodeId: 'plan-1',
                title: 'Planned by planner role',
                role: 'coder',
                scopeFiles: ['src/app.ts']
              }
            ]
          }),
          finishPart('tool-calls')
        )
      }
      return streamParts(textChunk('Done.'), finishPart('stop'))
    })

    const registry = createWorkspaceTools(cwd, {
      approvalMode: 'auto',
      taskGraphStore,
      subagents: { provider }
    })

    const signal = new AbortController().signal
    const res = await registry.execute(
      {
        toolCallId: 'spawn-roles',
        toolName: 'SpawnAgent',
        input: {
          agents: [
            { role: 'planner', task: 'Create initial TaskGraph' },
            { role: 'explorer', task: 'Inspect graph' },
            { role: 'verifier', task: 'Verify graph' },
            { role: 'adversary', task: 'Audit graph' }
          ]
        }
      },
      signal
    )
    expect(res.result.isError).toBe(false)
    expect(observedToolsByRole.get('planner')).toEqual(
      expect.arrayContaining(['ReadTaskGraph', 'UpdateTaskGraph'])
    )
    for (const readerRole of ['explorer', 'verifier', 'adversary']) {
      expect(observedToolsByRole.get(readerRole)).toContain('ReadTaskGraph')
      expect(observedToolsByRole.get(readerRole)).not.toContain('UpdateTaskGraph')
    }
    expect(taskGraphStore.read().nodes.map((node) => node.nodeId)).toEqual(['plan-1'])
  })
})
