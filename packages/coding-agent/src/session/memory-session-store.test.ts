import { createFauxChatProvider, fauxResponse, fauxText } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import type {
  ChatMessage,
  ChatUserMessage,
  ExecutionProfileSnapshot,
  TurnStreamEvent
} from '../contracts'
import { CodingAgent } from '../conversation/coding-agent'
import type { SessionModels } from '../conversation/model-profile'
import { toProviderCheckpointContext } from '../conversation/provider-messages'
import { RECORD_TASK_PROGRESS, type TaskProgress } from '../tools/task-progress-tool'
import { InMemorySessionStore } from './memory-session-store'

const baseProfile: ExecutionProfileSnapshot = {
  modelEntryId: 'model-1',
  providerId: 'ollama',
  modelId: 'qwen3',
  thinkingEffort: 'default',
  configurationDigest: 'digest-1'
}

const altProfile: ExecutionProfileSnapshot = {
  ...baseProfile,
  modelId: 'qwen3-coder',
  configurationDigest: 'digest-2'
}

function userChat(text: string): ChatUserMessage {
  return { role: 'user', parts: [{ type: 'text', text }] }
}

function assistantChat(text: string): ChatMessage {
  return {
    role: 'assistant',
    parts: [{ type: 'text', text }],
    metadata: { completionState: 'complete' }
  }
}

function createStore() {
  let seq = 0
  let clock = 10_000
  return new InMemorySessionStore({
    createId: () => `id-${++seq}`,
    now: () => (clock += 5)
  })
}

describe('InMemorySessionStore', () => {
  it('user completes a tool-using turn when running against InMemorySessionStore, then replay and display messages reflect the committed turn', () => {
    const store = createStore()
    const created = store.createSession({ cwd: '/workspace/app', projectId: 'proj-1' })

    const preview1 = store.previewTurn(created.id, 'req-1', userChat('Read main.ts'))
    expect(preview1.existing).toBe(false)
    expect(preview1.cwd).toBe('/workspace/app')
    expect(preview1.projectId).toBe('proj-1')
    expect(preview1.replayMessages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Read main.ts' }] }
    ])

    const handle = store.beginTurn({
      sessionId: created.id,
      requestId: 'req-1',
      userMessage: userChat('Read main.ts'),
      profile: baseProfile,
      retry: false
    })
    expect(handle.shouldGenerateTitle).toBe(true)
    expect(handle.turnContextEnd).toBe(1)

    handle.recordContext([
      { role: 'user', parts: [{ type: 'text', text: 'Loaded skill context' }] }
    ])
    handle.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/main.ts"}'
          }
        ]
      }
    })
    handle.recordToolExecutionStarted({ index: 1, toolCallId: 'call-1', startedAt: 10_050 })
    handle.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'call-1',
        toolName: 'Read',
        output: 'export const x = 1',
        isError: false
      },
      trace: {
        toolCallId: 'call-1',
        toolName: 'Read',
        input: { file_path: 'src/main.ts' },
        output: 'export const x = 1',
        isError: false,
        startedAt: 10_050,
        finishedAt: 10_060
      }
    })
    handle.recordModelStep({
      index: 2,
      assistant: {
        role: 'assistant',
        parts: [{ type: 'text', text: 'main.ts exports x = 1.' }]
      }
    })
    handle.complete(assistantChat('main.ts exports x = 1.'))

    expect(store.getDisplayMessages(created.id)).toEqual([
      userChat('Read main.ts'),
      assistantChat('main.ts exports x = 1.')
    ])

    const preview2 = store.previewTurn(created.id, 'req-2', userChat('Thanks'))
    expect(preview2.replayMessages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Read main.ts' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Loaded skill context' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/main.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'Read',
            output: 'export const x = 1',
            isError: false
          }
        ]
      },
      { role: 'assistant', parts: [{ type: 'text', text: 'main.ts exports x = 1.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Thanks' }] }
    ])

    const renamed = store.renameSessionIfCurrentTitle(created.id, 'New chat', 'Inspect main.ts')
    expect(renamed?.title).toBe('Inspect main.ts')
    expect(store.renameSessionIfCurrentTitle(created.id, 'New chat', 'Other')).toBeNull()

    store.updateDefaultProfileIfCurrent(created.id, null, baseProfile)
    expect(store.getDefaultProfile(created.id)).toEqual(baseProfile)
    store.updateDefaultProfileIfCurrent(created.id, null, altProfile)
    expect(store.getDefaultProfile(created.id)).toEqual(baseProfile)
    store.updateDefaultProfile(created.id, altProfile)
    expect(store.getDefaultProfile(created.id)).toEqual(altProfile)
    expect(store.listSessions().map((s) => s.id)).toEqual([created.id])
  })

  it('user retries a failed turn when earlier tool steps settled, then retry preserves profile, context, and settled steps', () => {
    const store = createStore()
    const session = store.createSession()
    const prompt = userChat('Fix build')

    const attempt1 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-1',
      userMessage: prompt,
      profile: baseProfile,
      retry: false
    })
    attempt1.recordContext([{ role: 'user', parts: [{ type: 'text', text: 'Skill body' }] }])
    attempt1.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'Read',
            argumentsJson: '{"file_path":"a.ts"}'
          }
        ]
      }
    })
    attempt1.recordToolExecutionStarted({ index: 1, toolCallId: 'c1', startedAt: 100 })
    attempt1.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'Read',
        output: 'file contents',
        isError: false
      },
      trace: {
        toolCallId: 'c1',
        toolName: 'Read',
        input: { file_path: 'a.ts' },
        output: 'file contents',
        isError: false,
        startedAt: 100,
        finishedAt: 110
      }
    })
    attempt1.fail({ code: 'provider_error', message: 'Temporary failure' })

    expect(store.getRetryProfile(session.id)).toEqual(baseProfile)
    expect(store.getTree(session.id).size).toBe(0)

    const attempt2 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-2',
      userMessage: prompt,
      profile: altProfile,
      retry: true
    })
    expect(attempt2.profile).toEqual(baseProfile)
    expect(attempt2.contextMessages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Skill body' }] }
    ])
    expect(attempt2.turnContextEnd).toBe(2)
    expect(attempt2.replayMessages).toHaveLength(4)

    attempt2.recordModelStep({
      index: 1,
      assistant: { role: 'assistant', parts: [{ type: 'text', text: 'Build fixed.' }] }
    })
    attempt2.complete(assistantChat('Build fixed.'))

    expect(store.getDisplayMessages(session.id)).toEqual([prompt, assistantChat('Build fixed.')])
    expect(store.getTree(session.id).buildReplayMessages()).toHaveLength(5)
  })

  it('user attempts to retry when a started tool never settled, then retry is blocked for unknown tool outcome', () => {
    const store = createStore()
    const session = store.createSession()
    const attempt = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-1',
      userMessage: userChat('Run script'),
      profile: baseProfile,
      retry: false
    })
    attempt.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'Bash',
            argumentsJson: '{"command":"echo hi"}'
          }
        ]
      }
    })
    attempt.recordToolExecutionStarted({ index: 1, toolCallId: 'c1', startedAt: 100 })
    attempt.fail({ code: 'process_interrupted', message: 'Crashed' })

    expect(() => store.getRetryProfile(session.id)).toThrow('tool execution outcome is unknown')
    expect(() =>
      store.beginTurn({
        sessionId: session.id,
        requestId: 'req-2',
        userMessage: userChat('Run script'),
        profile: baseProfile,
        retry: true
      })
    ).toThrow('tool execution outcome is unknown')
  })

  it('user sends duplicate and pending steering updates when a turn runs, then receive and apply stay idempotent and unapplied updates expire', () => {
    const store = createStore()
    const session = store.createSession()
    const handle = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-1',
      userMessage: userChat('Refactor module'),
      profile: baseProfile,
      retry: false
    })

    const steering = handle.steering
    expect(steering).toBeDefined()

    const r1 = steering!.receive({
      sessionId: session.id,
      requestId: 'req-1',
      id: 'steer-1',
      text: 'Keep exports unchanged'
    })
    const r1Dup = steering!.receive({
      sessionId: session.id,
      requestId: 'req-1',
      id: 'steer-1',
      text: 'Keep exports unchanged'
    })
    expect(r1Dup).toEqual(r1)
    expect(() =>
      steering!.receive({
        sessionId: session.id,
        requestId: 'req-1',
        id: 'steer-1',
        text: 'Conflicting text'
      })
    ).toThrow('already in use')

    steering!.receive({
      sessionId: session.id,
      requestId: 'req-1',
      id: 'steer-2',
      text: 'Never applied'
    })

    handle.recordModelStep({
      index: 1,
      assistant: { role: 'assistant', parts: [{ type: 'text', text: 'Step 1' }] }
    })
    steering!.apply(['steer-1'])
    steering!.apply(['steer-1'])
    handle.recordModelStep({
      index: 2,
      assistant: { role: 'assistant', parts: [{ type: 'text', text: 'Done with constraint' }] }
    })
    handle.complete(assistantChat('Done with constraint'))

    expect(
      store.getSteeringReceipts(session.id).map((r) => ({ id: r.id, status: r.status }))
    ).toEqual([
      { id: 'steer-1', status: 'applied' },
      { id: 'steer-2', status: 'expired' }
    ])
    expect(store.getTree(session.id).buildReplayMessages()).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Refactor module' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Step 1' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Keep exports unchanged' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Done with constraint' }] }
    ])
  })

  it('user compacts earlier turns with tail retention when history grows, then replay projects checkpoint plus retained turns and tracks coverage', () => {
    const store = createStore()
    const session = store.createSession({ cwd: '/workspace/app' })

    const runSimpleTurn = (requestId: string, prompt: string, reply: string): void => {
      const handle = store.beginTurn({
        sessionId: session.id,
        requestId,
        userMessage: userChat(prompt),
        profile: baseProfile,
        retry: false
      })
      handle.recordModelStep({
        index: 1,
        assistant: { role: 'assistant', parts: [{ type: 'text', text: reply }] }
      })
      handle.complete(assistantChat(reply))
    }

    expect(store.getCompactionSource(session.id)).toBeNull()
    expect(store.getLatestCheckpointCoverage(session.id)).toBe(0)

    runSimpleTurn('req-1', 'Turn 1', 'Answer 1')
    runSimpleTurn('req-2', 'Turn 2', 'Answer 2')

    const latest = store.getCompactionSource(session.id)
    expect(latest).not.toBeNull()
    expect(latest!.messages).toHaveLength(4)
    expect(latest!.sourceDigest).toMatch(/^[a-f0-9]{64}$/)

    const previous = store.getCompactionSource(session.id, {
      beforeSequence: latest!.throughSequence
    })
    expect(previous).not.toBeNull()
    expect(previous!.throughSequence).toBeLessThan(latest!.throughSequence)
    expect(previous!.messages).toHaveLength(2)

    store.beginCompaction(session.id)
    expect(() => store.beginCompaction(session.id)).toThrow('already running')
    store.recordCompactionNotice({
      sessionId: session.id,
      coverage: { throughSequence: previous!.throughSequence },
      sourceDigest: previous!.sourceDigest,
      reason: 'cancelled',
      message: 'User cancelled first attempt'
    })
    expect(store.getCompactionNotices(session.id)).toHaveLength(1)

    expect(() =>
      store.acceptContextCheckpoint({
        sessionId: session.id,
        coverage: { throughSequence: previous!.throughSequence },
        sourceDigest: '0'.repeat(64),
        summary: 'Summary of turn 1',
        trigger: 'manual'
      })
    ).toThrow('source digest')

    const accepted = store.acceptContextCheckpoint({
      sessionId: session.id,
      coverage: { throughSequence: previous!.throughSequence },
      sourceDigest: previous!.sourceDigest,
      summary: 'Summary of turn 1',
      trigger: 'manual'
    })
    store.endCompaction(session.id)

    expect(accepted.checkpointEventId).toBeTruthy()
    expect(store.getLatestCheckpointCoverage(session.id)).toBe(previous!.throughSequence)
    expect(store.getTree(session.id).buildReplayMessages()).toEqual([
      toProviderCheckpointContext('Summary of turn 1'),
      { role: 'user', parts: [{ type: 'text', text: 'Turn 2' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Answer 2' }] }
    ])

    // Chained second compaction sees Turn 2 under the first checkpoint without resurrecting Turn 1.
    const nextSource = store.getCompactionSource(session.id)
    expect(nextSource).not.toBeNull()
    expect(nextSource!.throughSequence).toBe(latest!.throughSequence)
    expect(nextSource!.messages).toEqual([
      toProviderCheckpointContext('Summary of turn 1'),
      { role: 'user', parts: [{ type: 'text', text: 'Turn 2' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Answer 2' }] }
    ])

    store.acceptContextCheckpoint({
      sessionId: session.id,
      coverage: { throughSequence: nextSource!.throughSequence },
      sourceDigest: nextSource!.sourceDigest,
      summary: 'Summary of turns 1 and 2',
      trigger: 'auto'
    })
    expect(store.getLatestCheckpointCoverage(session.id)).toBe(nextSource!.throughSequence)
    expect(store.getTree(session.id).buildReplayMessages()).toEqual([
      toProviderCheckpointContext('Summary of turns 1 and 2')
    ])
  })

  it('user settles RecordTaskProgress tools when saving handoffs, then readTaskProgress and post-compaction turns expose the latest valid handoff', () => {
    const store = createStore()
    const session = store.createSession({ cwd: '/workspace/app' })
    const progress: TaskProgress = {
      goal: 'Migrate session store',
      completed: ['Implemented SessionTree'],
      next: ['Add JsonlSessionStore'],
      blockers: []
    }

    const handle = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-1',
      userMessage: userChat('Track progress'),
      profile: baseProfile,
      retry: false
    })
    handle.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'tp-1',
            toolName: RECORD_TASK_PROGRESS,
            argumentsJson: JSON.stringify(progress)
          },
          {
            type: 'tool-call',
            toolCallId: 'tp-2',
            toolName: RECORD_TASK_PROGRESS,
            argumentsJson: '{}'
          }
        ]
      }
    })
    handle.recordToolExecutionStarted({ index: 1, toolCallId: 'tp-1', startedAt: 100 })
    handle.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'tp-1',
        toolName: RECORD_TASK_PROGRESS,
        output: JSON.stringify(progress),
        isError: false
      },
      trace: {
        toolCallId: 'tp-1',
        toolName: RECORD_TASK_PROGRESS,
        input: progress,
        output: JSON.stringify(progress),
        isError: false,
        startedAt: 100,
        finishedAt: 105
      }
    })
    handle.recordToolExecutionStarted({ index: 1, toolCallId: 'tp-2', startedAt: 106 })
    handle.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'tp-2',
        toolName: RECORD_TASK_PROGRESS,
        output: 'Validation failed',
        isError: true
      },
      trace: {
        toolCallId: 'tp-2',
        toolName: RECORD_TASK_PROGRESS,
        input: {},
        output: 'Validation failed',
        isError: true,
        startedAt: 106,
        finishedAt: 107
      }
    })
    handle.complete(assistantChat('Progress saved.'))

    expect(store.readTaskProgress(session.id)).toEqual(progress)

    const source = store.getCompactionSource(session.id)
    expect(source).not.toBeNull()
    store.acceptContextCheckpoint({
      sessionId: session.id,
      coverage: { throughSequence: source!.throughSequence },
      sourceDigest: source!.sourceDigest,
      summary: 'Checkpoint after progress save',
      trigger: 'manual'
    })

    const nextHandle = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-2',
      userMessage: userChat('Continue'),
      profile: baseProfile,
      retry: false
    })
    expect(nextHandle.checkpointTaskProgress).toEqual(progress)
    nextHandle.complete(assistantChat('Continuing.'))
  })

  it('user branches a session back to an earlier turn when exploring another path, then display messages and compaction follow the active branch', () => {
    const store = createStore()
    const session = store.createSession()

    const h1 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-1',
      userMessage: userChat('Turn 1'),
      profile: baseProfile,
      retry: false
    })
    h1.complete(assistantChat('Reply 1'))
    const turn1Leaf = store.getTree(session.id).leafId

    const h2 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-2',
      userMessage: userChat('Branch A'),
      profile: baseProfile,
      retry: false
    })
    h2.complete(assistantChat('Reply A'))

    store.branchSession(session.id, turn1Leaf)
    expect(store.getDisplayMessages(session.id)).toEqual([
      userChat('Turn 1'),
      assistantChat('Reply 1')
    ])

    const h3 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-3',
      userMessage: userChat('Branch B'),
      profile: baseProfile,
      retry: false
    })
    h3.complete(assistantChat('Reply B'))

    expect(store.getDisplayMessages(session.id)).toEqual([
      userChat('Turn 1'),
      assistantChat('Reply 1'),
      userChat('Branch B'),
      assistantChat('Reply B')
    ])
    expect(store.getTree(session.id).getLeaves()).toHaveLength(2)
  })

  it('user runs CodingAgent turns and manual compaction when backed by InMemorySessionStore, then turns and summary succeed without SQLite', async () => {
    const store = createStore()
    const session = store.createSession({ title: 'New chat' })
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxText('First reply')]),
        fauxResponse([fauxText('Greeting title')]),
        fauxResponse([fauxText('Second reply')]),
        fauxResponse([fauxText('Compacted conversation summary')])
      ]
    })
    const configuration = {
      provider: 'ollama' as const,
      baseUrl: 'http://localhost:11434',
      modelId: 'qwen3'
    }
    const models: SessionModels = {
      resolveForSession: () => ({
        provider,
        configuration,
        modelEntryId: baseProfile.modelEntryId
      }),
      resolveForProfile: () => ({
        provider,
        configuration,
        modelEntryId: baseProfile.modelEntryId
      }),
      getCapabilities: provider.getModelCapabilities,
      getChatConfigurationForModelEntry: () => configuration,
      toProfile: (_configuration, _modelEntryId, thinkingEffort) => ({
        ...baseProfile,
        thinkingEffort
      })
    }
    const agent = new CodingAgent({
      runtime: store,
      models,
      requestApproval: async () => false
    })

    const runTurn = async (requestId: string, text: string): Promise<TurnStreamEvent[]> => {
      const events: TurnStreamEvent[] = []
      const done = Promise.withResolvers<void>()
      agent.startTurn(
        {
          ownerId: 'cli',
          request: { sessionId: session.id, requestId, userMessage: userChat(text) }
        },
        (event) => {
          events.push(event)
          if (event.type === 'finish' || event.type === 'error' || event.type === 'cancelled') {
            done.resolve()
          }
        }
      )
      await done.promise
      return events
    }

    const events1 = await runTurn('req-1', 'Hello')
    expect(events1.at(-1)).toEqual({ type: 'finish', requestId: 'req-1' })

    const events2 = await runTurn('req-2', 'Follow up')
    expect(events2.at(-1)).toEqual({ type: 'finish', requestId: 'req-2' })

    const outcome = await agent.compact(session.id)
    expect(outcome.status).toBe('accepted')
    expect(store.getLatestCheckpointCoverage(session.id)).toBeGreaterThan(0)
    expect(store.getDisplayMessages(session.id)).toHaveLength(4)

    await agent.drain()
  })
})
