import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SubagentSendResult } from '../../ports/subagent-orchestrator'
import type { SubagentRunSettlement } from '../../ports/subagent-run-store'
import { registerTool } from '../../tools/core/contract'
import { createReadTool } from '../../tools/filesystem/read-tool'
import { createWriteTool } from '../../tools/filesystem/write-tool'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import {
  DEFAULT_SUBAGENT_PROFILES,
  type SubagentEventRecord,
  type SubagentRunRecord,
  type SubagentStreamEvent
} from '@mico/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { WorktreePool } from '../isolation/worktree-pool'
import { SubagentCoordinator } from './coordinator'
import { InMemorySubagentRunStore } from './state/in-memory-run-store'
import { ToolRegistry } from '../../tools/core/registry'

afterEach(removeTemporaryPaths)

async function registry() {
  const cwd = await createTemporaryWorkspace('mico-settlement-')
  return new ToolRegistry(cwd, [registerTool(createReadTool())])
}

describe('Subagent settlement', () => {
  it('user leaves a decision open when the wait expires, then the checkpoint releases its worker slot', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('MessageParent', { kind: 'blocked', message: 'Which release?' })
        ]),
        fauxResponse('The version is still unknown.'),
        fauxResponse('Independent review complete.')
      ]
    })
    const coordinator = new SubagentCoordinator({
      parentRegistry: await registry(),
      parentOrchestrationTools: ['SpawnAgent', 'SendAgent', 'WaitAgents'],
      sessionId: 'decision-deadline',
      coordination: true,
      managedDelegation: true,
      maxActiveWorkers: 1,
      decisionTimeoutMs: 10,
      provider
    })
    const close = coordinator.openParentTurn(
      () => true,
      () => false
    )
    try {
      const [worker] = (await coordinator.spawn({ task: 'Inspect', background: true })).runs
      const { completed } = await coordinator.wait({ runIds: [worker.runId], timeoutMs: 2000 })
      expect(completed).toMatchObject([
        { state: 'needs_decision', summary: 'The version is still unknown.' }
      ])
      expect(provider.getState().requests[1].toolChoice).toBe('none')
      expect(coordinator.activeWorkerCount).toBe(0)
      await expect(coordinator.spawn({ task: 'Review' })).resolves.toMatchObject({
        runs: [{ state: 'completed' }]
      })
    } finally {
      close()
      await coordinator.drain()
    }
  })

  it('user answers immediately when a question appears, then the answer reaches the worker once', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('MessageParent', { kind: 'blocked', message: 'Which release?' })
        ]),
        fauxResponse('Reviewed.')
      ]
    })
    let answer: Promise<SubagentSendResult> | undefined
    const coordinator = new SubagentCoordinator({
      parentRegistry: await registry(),
      parentOrchestrationTools: ['SpawnAgent', 'SendAgent', 'WaitAgents'],
      sessionId: 'immediate-answer',
      coordination: true,
      managedDelegation: true,
      provider,
      eventSink: {
        emit(event) {
          if (event.type !== 'event' || event.event.payload?.kind !== 'blocked') return
          answer = coordinator.send(
            {
              runId: event.event.runId,
              intent: 'reply',
              replyTo: event.event.id,
              message: 'Release 3.'
            },
            { source: 'user' }
          )
        }
      }
    })
    const close = coordinator.openParentTurn(
      () => true,
      () => false
    )
    try {
      const [worker] = (
        await coordinator.spawn({ task: 'Inspect', background: true }, { receiveMessages: true })
      ).runs
      await coordinator.waitForWorkerActivity(new AbortController().signal)
      await expect(answer).resolves.toMatchObject({ delivery: 'steered' })
      await coordinator.wait({ runIds: [worker.runId] })
      expect(
        JSON.stringify(provider.getState().requests.at(-1)?.messages).split('Release 3.')
      ).toHaveLength(2)
    } finally {
      close()
      await coordinator.drain()
    }
  })

  it('user resumes an old worker when a competing request is under review, then the winning instruction survives', async () => {
    const store = new InMemorySubagentRunStore()
    const parentRegistry = await registry()
    const sessionId = 'legacy-assignment'
    const provider = createFauxChatProvider({
      responses: [fauxResponse('First.'), fauxResponse('Second.')]
    })
    const options = { parentRegistry, sessionId, provider, runStore: store }
    const original = new SubagentCoordinator(options)
    const [legacy] = (await original.spawn({ task: 'Review' })).runs
    const review = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let queuedHistory = ''
    const coordinator = new SubagentCoordinator({
      ...options,
      coordination: true,
      onBeforeDelegate: async ({ task }) => {
        if (task === 'Old request') {
          review.resolve()
          await release.promise
        }
      },
      eventSink: {
        emit(event) {
          if (event.type === 'run_snapshot' && event.run.state === 'queued') {
            queuedHistory = JSON.stringify(store.loadWorkerHistory(legacy.runId)?.messages)
          }
        }
      }
    })
    const target = { runId: legacy.runId, intent: 'resume' as const, wait: true }
    const pending = coordinator.send({ ...target, message: 'Old request' })
    try {
      await review.promise
      const resumed = await coordinator.send({ ...target, message: 'Confirmed decision' })
      expect(resumed.assignmentId).toBeTruthy()
      expect(queuedHistory).toContain('Confirmed decision')
      release.resolve()
      await expect(pending).rejects.toThrow(/changed during review/)
      expect(store.getRun(legacy.runId)).toMatchObject({
        assignmentId: resumed.assignmentId,
        summary: 'Second.'
      })
      expect(provider.getState().callCount).toBe(2)
    } finally {
      release.resolve()
      await coordinator.drain()
    }
  })

  it.each([
    { maxSteps: 1, message: 'Include evidence', calls: 2, summary: 'With evidence' },
    { maxSteps: 4, message: 'Include evidence', calls: 2, summary: 'With evidence' },
    { maxSteps: 4, message: '', calls: 1, summary: 'Original' }
  ])(
    'user requests wrap-up when the step limit is $maxSteps, then receives "$summary" without duplicate requests',
    async ({ maxSteps, message, calls, summary }) => {
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const provider = createFauxChatProvider({
        responses: [fauxResponse('Original'), fauxResponse('With evidence')]
      })
      const coordinator = new SubagentCoordinator({
        parentRegistry: await registry(),
        sessionId: 'steer-and-wrap',
        provider: {
          ...provider,
          async stream(request) {
            started.resolve()
            await release.promise
            return provider.stream(request)
          }
        }
      })
      const [{ runId }] = (await coordinator.spawn({ task: 'Inspect', maxSteps, background: true }))
        .runs
      await started.promise
      if (message) await coordinator.send({ runId, message })
      const stopped = coordinator.stop({ runId, mode: 'wrap_up' })
      release.resolve()
      await expect(stopped).resolves.toMatchObject({ state: 'partial_budget', summary })
      const { requests } = provider.getState()
      expect(requests).toHaveLength(calls)
      expect(requests.slice(1).map((request) => request.toolChoice)).toEqual(
        message ? ['none'] : []
      )
      const history = await coordinator.runStore.loadWorkerHistory(runId)
      expect(
        history?.messages.filter(
          (item) =>
            item.role === 'user' &&
            item.parts.some((part) => part.type === 'text' && part.text === message)
        )
      ).toHaveLength(calls - 1)
      expect(await coordinator.runStore.consumePendingSteering(runId)).toEqual([])
    }
  )

  it('user sends at completion when the worker finishes, then the next assignment runs once', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxResponse('Original'), fauxResponse('Verified')]
    })
    let followUp: Promise<SubagentSendResult> | undefined
    const queued: SubagentRunRecord[] = []
    const coordinator = new SubagentCoordinator({
      parentRegistry: await registry(),
      sessionId: 'send-at-completion',
      maxActiveWorkers: 1,
      turnLimits: { maxTasks: 2 },
      provider,
      eventSink: {
        emit(event) {
          if (event.type === 'run_snapshot' && event.run.state === 'queued') queued.push(event.run)
          if (event.type === 'run_snapshot' && event.run.state === 'completed' && !followUp) {
            followUp = coordinator.send({ runId: event.run.runId, message: 'Verify', wait: true })
          }
        }
      }
    })
    const [{ runId }] = (await coordinator.spawn({ task: 'Inspect' })).runs
    await expect(followUp).resolves.toMatchObject({
      runId,
      delivery: 'resumed',
      summary: 'Verified',
      stepsUsed: 2
    })
    expect(provider.getState().requests.at(-1)?.messages.at(-1)?.parts).toEqual([
      { type: 'text', text: 'Verify' }
    ])
    await expect(coordinator.sendOperation(runId)).rejects.toThrow(/worker limit/)
    expect(queued.at(-1)?.summary).toBeUndefined()
    expect(queued.at(-1)?.finishedAt).toBeUndefined()
    expect(await coordinator.runStore.consumePendingSteering(runId)).toEqual([])
  })

  it('user waits when exit review is pending, then only the reviewed report is visible', async () => {
    const reviewing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const events: SubagentStreamEvent[] = []
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('MessageParent', { message: 'unreviewed report' })]),
        fauxResponse('{"private":"unreviewed report"}')
      ]
    })
    const coordinator = new SubagentCoordinator({
      parentRegistry: await registry(),
      sessionId: 'exit-review',
      profiles: [
        { ...DEFAULT_SUBAGENT_PROFILES.explorer, allowedTools: ['Read', 'MessageParent'] }
      ],
      replaceBuiltInProfiles: true,
      parentOrchestrationTools: ['WaitAgents', 'SendAgent'],
      provider,
      eventSink: { emit: (event) => events.push(event) },
      delay: async () => {},
      onAfterDelegate: async () => {
        reviewing.resolve()
        await release.promise
        return { action: 'redact', summary: 'Reviewed' }
      }
    })
    const [{ runId }] = (
      await coordinator.spawn({ task: 'Inspect', outputFormat: 'json', background: true })
    ).runs
    await reviewing.promise
    try {
      const status = await coordinator.wait(
        { runIds: [runId], timeoutMs: 1000 },
        { receiveMessages: true }
      )
      expect(status).toMatchObject({ completed: [], pending: [{ runId }], timedOut: true })
      expect(status.messages).toBeUndefined()
      expect(provider.getState().requests[0].tools?.map((tool) => tool.name)).not.toContain(
        'MessageParent'
      )
      await expect(coordinator.send({ runId, message: 'Check again' })).rejects.toThrow(
        /WaitAgents/
      )
      expect(await coordinator.runStore.consumePendingSteering(runId)).toEqual([])
    } finally {
      release.resolve()
      await coordinator.wait({ runIds: [runId] })
    }
    const { completed } = await coordinator.wait({ runIds: [runId] })
    expect(completed).toMatchObject([{ state: 'completed', summary: 'Reviewed' }])
    expect(completed[0].structuredOutput).toBeUndefined()
    expect(JSON.stringify(events)).not.toContain('unreviewed report')
  })

  it.each([
    { failure: 'review blocks the report', reason: 'Report rejected' },
    { failure: 'saving fails', reason: 'Cannot save changes.' },
    { failure: 'the worker disappears', reason: 'worker was removed' },
    { failure: 'verification is cancelled', reason: 'Stopped during verification.' },
    { failure: 'the activity log fails after commit', reason: undefined }
  ])(
    'user auto-merges when $failure, then the file matches the saved decision',
    async ({ failure, reason }) => {
      const mainCwd = await createTemporaryWorkspace('mico-rollback-main-')
      const poolRootDir = await createTemporaryWorkspace('mico-rollback-pool-')
      const draft = join(mainCwd, 'draft.txt')
      await writeFile(draft, 'Original')
      const pool = new WorktreePool({ mainCwd, poolRootDir })
      class RunStore extends InMemorySubagentRunStore {
        override appendEvent(event: SubagentEventRecord) {
          if (
            failure === 'the activity log fails after commit' &&
            event.kind === 'worktree_updated' &&
            event.state === 'completed'
          ) {
            throw new Error('Activity log unavailable.')
          }
          super.appendEvent(event)
        }
        override settleRun(runId: string, settlement: SubagentRunSettlement) {
          if (settlement.state === 'completed') {
            if (failure === 'saving fails') throw new Error('Cannot save changes.')
            if (failure === 'the worker disappears') return null
          }
          return super.settleRun(runId, settlement)
        }
      }
      const runStore = new RunStore()
      const events: SubagentStreamEvent[] = []
      const cancel = failure === 'verification is cancelled'
      const coordinator: SubagentCoordinator = new SubagentCoordinator({
        parentRegistry: new ToolRegistry(mainCwd, [registerTool(createWriteTool())], {
          approvalMode: 'auto'
        }),
        runStore,
        worktreePool: pool,
        sessionId: 'rollback',
        createRunId: () => 'draft-run',
        patchTransaction: {
          runVerifyCommand: async () => {
            void coordinator.stop({ runId: 'draft-run', reason: 'Stopped during verification.' })
            return { exitCode: 0, stdout: 'Verified', stderr: '' }
          }
        },
        provider: createFauxChatProvider({
          responses: [
            fauxResponse([fauxToolCall('Write', { file_path: 'draft.txt', content: 'Changed' })]),
            fauxResponse('Updated draft.')
          ]
        }),
        eventSink: { emit: (event) => events.push(event) },
        onAfterDelegate: () =>
          failure === 'review blocks the report'
            ? { action: 'block', reason: 'Report rejected' }
            : undefined
      })
      try {
        const [run] = (
          await coordinator.spawn({
            role: 'coder',
            task: 'Write a draft',
            isolationMode: 'worktree',
            verifyCommand: cancel ? 'check' : undefined,
            ownedPaths: ['draft.txt']
          })
        ).runs
        const committed = reason === undefined
        expect(await readFile(draft, 'utf8')).toBe(committed ? 'Changed' : 'Original')
        expect(run.state).toBe(committed ? 'completed' : cancel ? 'aborted' : 'failed')
        expect(runStore.getRun(run.runId)?.worktree?.state).toBe(committed ? 'merged' : 'discarded')
        expect(run.error?.includes(reason ?? '')).toBe(committed ? undefined : true)
        expect(JSON.stringify(events).includes('Committed 1 file')).toBe(committed)
        expect(pool.listActive()).toEqual([])
      } finally {
        await pool.cleanupAll()
      }
    }
  )

  it('user reviews a patch when its report is blocked, then only the isolated changes remain available', async () => {
    const mainCwd = await createTemporaryWorkspace('mico-review-main-')
    const poolRootDir = await createTemporaryWorkspace('mico-review-pool-')
    const spills: string[] = []
    const events: SubagentStreamEvent[] = []
    const coordinator = new SubagentCoordinator({
      parentRegistry: new ToolRegistry(mainCwd, [registerTool(createWriteTool())], {
        approvalMode: 'auto'
      }),
      worktreePool: new WorktreePool({ mainCwd, poolRootDir }),
      sessionId: 'review-patch',
      provider: createFauxChatProvider({
        responses: [
          fauxResponse([fauxToolCall('Write', { file_path: 'draft.txt', content: 'Draft' })]),
          fauxResponse('unreviewed report'.repeat(1024))
        ]
      }),
      eventSink: { emit: (event) => events.push(event) },
      onSpillArtifact: (content) => {
        spills.push(content)
        return undefined
      },
      onAfterDelegate: () => ({ action: 'block', reason: 'Report rejected' })
    })
    const [{ runId }] = (
      await coordinator.spawn({
        role: 'coder',
        task: 'Write a draft',
        ownedPaths: ['draft.txt'],
        mergePolicy: 'manual'
      })
    ).runs
    const { completed } = await coordinator.wait({ runIds: [runId] })
    expect(completed).toMatchObject([{ state: 'failed', summary: 'Report rejected' }])
    expect(spills).toEqual([])
    expect(JSON.stringify(events)).not.toContain('unreviewed report')
    expect(await coordinator.sendOperation(runId)).toMatchObject({
      kind: 'delegate-writable',
      ownedPaths: ['draft.txt']
    })
    expect((await coordinator.inspectWorktreeDiff(runId)).diffStat.paths).toEqual(['draft.txt'])
    expect((await coordinator.discardWorktree(runId)).discarded).toBe(true)
  })
})
