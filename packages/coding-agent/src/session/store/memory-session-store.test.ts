import { join } from 'node:path'
import {
  type ChatMessage,
  type ChatUserMessage,
  type ExecutionProfileSnapshot,
  RECORD_TASK_PROGRESS,
  type TaskProgress
} from '@mico/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { toProviderCheckpointContext } from '../../context/assembly/provider-messages'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { JsonlSessionStore } from '../tree/jsonl-session-store'
import { InMemorySessionStore } from './memory-session-store'

afterEach(removeTemporaryPaths)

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
  it('user submits a queue item when no queue exists, then no turn is recorded', () => {
    const store = createStore()
    const { id: sessionId } = store.createSession()
    const input = {
      sessionId,
      requestId: 'follow-up:q1',
      userMessage: userChat('Review'),
      profile: baseProfile
    }
    expect(() => store.previewTurn(input)).toThrow(/follow-up store/)
    expect(() => store.beginTurn({ ...input, source: { kind: 'queued', itemId: 'q1' } })).toThrow(
      /follow-up store/
    )
    expect(store.getDisplayMessages(sessionId)).toEqual([])
  })

  it('user completes a tool-using turn when running against InMemorySessionStore, then replay and display messages reflect the committed turn', () => {
    const store = createStore()
    const created = store.createSession({ cwd: '/workspace/app', projectId: 'proj-1' })

    const preview1 = store.previewTurn({
      sessionId: created.id,
      requestId: 'req-1',
      userMessage: userChat('Read main.ts')
    })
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
      profile: baseProfile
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

    const preview2 = store.previewTurn({
      sessionId: created.id,
      requestId: 'req-2',
      userMessage: userChat('Thanks')
    })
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
      profile: baseProfile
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

    expect(store.getRetryProfile(session.id, attempt1.runId)).toEqual(baseProfile)
    expect(store.getTree(session.id).size).toBe(0)

    const attempt2 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-2',
      userMessage: prompt,
      profile: altProfile,
      source: { kind: 'retry', runId: attempt1.runId }
    })
    expect(attempt2.turnId).toBe(attempt1.turnId)
    expect(attempt2.runId).not.toBe(attempt1.runId)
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

  it('user cancels when only one call has started, then replay distinguishes unknown and unstarted calls', () => {
    const store = createStore()
    const { id } = store.createSession()
    const run = store.beginTurn({
      sessionId: id,
      requestId: 'req-1',
      userMessage: userChat('Run two commands'),
      profile: baseProfile
    })
    run.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'first',
            toolName: 'Bash',
            argumentsJson: '{"command":"pwd"}'
          },
          {
            type: 'tool-call',
            toolCallId: 'next',
            toolName: 'Bash',
            argumentsJson: '{"command":"ls"}'
          }
        ]
      }
    })
    run.recordToolExecutionStarted({ index: 1, toolCallId: 'first', startedAt: 100 })
    run.cancel()

    expect(store.getTree(id).buildReplayMessages().at(-1)).toMatchObject({
      role: 'tool',
      parts: [
        {
          toolCallId: 'first',
          isError: true,
          output: expect.stringContaining('outcome is unknown')
        },
        { toolCallId: 'next', isError: true, output: expect.stringContaining('not executed') }
      ]
    })
  })

  it('user attempts to retry when a started tool never settled, then retry is blocked for unknown tool outcome', () => {
    const store = createStore()
    const session = store.createSession()
    const attempt = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-1',
      userMessage: userChat('Run script'),
      profile: baseProfile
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

    expect(() => store.getRetryProfile(session.id, attempt.runId)).toThrow(
      'tool execution outcome is unknown'
    )
    expect(() =>
      store.beginTurn({
        sessionId: session.id,
        requestId: 'req-2',
        userMessage: userChat('Run script'),
        profile: baseProfile,
        source: { kind: 'retry', runId: attempt.runId }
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
      profile: baseProfile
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

  it('user skips a pending correction when applying a batch, then the entire prefix stays pending', () => {
    const store = createStore()
    const { id: sessionId } = store.createSession()
    const requestId = 'req-1'
    const handle = store.beginTurn({
      sessionId,
      requestId,
      userMessage: userChat('Refactor'),
      profile: baseProfile
    })
    const steering = handle.steering!
    const receipts = ['a', 'b', 'c'].map((id) =>
      steering.receive({ sessionId, requestId, id, text: `Correction ${id}` })
    )
    expect(() => steering.apply(['a', 'c'])).toThrow('pending updates changed')
    expect(store.getSteeringReceipts(sessionId)).toEqual(receipts)
    handle.complete(assistantChat('Done'))
    expect(store.getTree(sessionId).buildReplayMessages()).toEqual([
      userChat('Refactor'),
      { role: 'assistant', parts: [{ type: 'text', text: 'Done' }] }
    ])
  })

  it('user compacts earlier turns with tail retention when history grows, then replay projects checkpoint plus retained turns and tracks coverage', () => {
    const store = createStore()
    const session = store.createSession({ cwd: '/workspace/app' })

    const runSimpleTurn = (
      requestId: string,
      prompt: string,
      reply: string,
      responseId?: string
    ): void => {
      const handle = store.beginTurn({
        sessionId: session.id,
        requestId,
        userMessage: userChat(prompt),
        profile: baseProfile
      })
      handle.recordModelStep({
        index: 1,
        assistant: responseId
          ? {
              role: 'assistant',
              provider: 'openai-responses',
              replay: { provider: 'openai-responses', responseId },
              providerMetadata: { custom: { note: requestId } },
              parts: [{ type: 'text', text: reply }]
            }
          : { role: 'assistant', parts: [{ type: 'text', text: reply }] }
      })
      handle.complete(assistantChat(reply))
    }

    expect(store.getCompactionSource(session.id)).toBeNull()
    expect(store.getLatestCheckpointCoverage(session.id)).toBe(0)

    runSimpleTurn('req-1', 'Turn 1', 'Answer 1', 'resp-turn-1')
    runSimpleTurn('req-2', 'Turn 2', 'Answer 2', 'resp-turn-2')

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
    // Retained Turn 2 strips pre-checkpoint OpenAI Responses replay while preserving metadata.
    const retainedAssistant = {
      role: 'assistant' as const,
      provider: 'openai-responses' as const,
      providerMetadata: { custom: { note: 'req-2' } },
      parts: [{ type: 'text' as const, text: 'Answer 2' }]
    }
    expect(store.getTree(session.id).buildReplayMessages()).toEqual([
      toProviderCheckpointContext('Summary of turn 1'),
      { role: 'user', parts: [{ type: 'text', text: 'Turn 2' }] },
      retainedAssistant
    ])
    const previewAfterCompact = store.previewTurn({
      sessionId: session.id,
      requestId: 'req-preview',
      userMessage: userChat('Next')
    })
    expect('replay' in previewAfterCompact.replayMessages[2]).toBe(false)

    // Chained second compaction sees Turn 2 under the first checkpoint without resurrecting Turn 1
    // and keeps the pre-checkpoint continuation ID stripped.
    const nextSource = store.getCompactionSource(session.id)
    expect(nextSource).not.toBeNull()
    expect(nextSource!.throughSequence).toBe(latest!.throughSequence)
    expect(nextSource!.messages).toEqual([
      toProviderCheckpointContext('Summary of turn 1'),
      { role: 'user', parts: [{ type: 'text', text: 'Turn 2' }] },
      retainedAssistant
    ])
    expect('replay' in nextSource!.messages[2]).toBe(false)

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
      profile: baseProfile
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
      profile: baseProfile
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
      profile: baseProfile
    })
    h1.complete(assistantChat('Reply 1'))
    const turn1Leaf = store.getTree(session.id).leafId

    const h2 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-2',
      userMessage: userChat('Branch A'),
      profile: baseProfile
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
      profile: baseProfile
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

  it('user branches away before retrying a failed turn when recovering, then the retry commits onto the turn base leaf', () => {
    const store = createStore()
    const session = store.createSession()

    const t1 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-1',
      userMessage: userChat('Turn 1'),
      profile: baseProfile
    })
    t1.complete(assistantChat('Reply 1'))
    const turn1Leaf = store.getTree(session.id).leafId

    const t2 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-2',
      userMessage: userChat('Turn 2'),
      profile: baseProfile
    })
    t2.complete(assistantChat('Reply 2'))
    const turn2Leaf = store.getTree(session.id).leafId

    const t3Attempt1 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-3',
      userMessage: userChat('Turn 3'),
      profile: baseProfile
    })
    t3Attempt1.fail({ code: 'provider_error', message: 'Temporary error' })

    // Move the active branch pointer away before retrying Turn 3.
    store.branchSession(session.id, turn1Leaf)
    expect(store.getTree(session.id).leafId).toBe(turn1Leaf)

    const t3Retry = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-4',
      userMessage: userChat('Turn 3'),
      profile: baseProfile,
      source: { kind: 'retry', runId: t3Attempt1.runId }
    })
    t3Retry.complete(assistantChat('Reply 3'))

    expect(store.getDisplayMessages(session.id)).toEqual([
      userChat('Turn 1'),
      assistantChat('Reply 1'),
      userChat('Turn 2'),
      assistantChat('Reply 2'),
      userChat('Turn 3'),
      assistantChat('Reply 3')
    ])
    expect(store.getTree(session.id).getChildren(turn2Leaf)).toHaveLength(1)
    expect(store.getTree(session.id).getChildren(turn1Leaf)).toHaveLength(1)
  })

  it('user switches branches or abandons a failed run when reading task progress, then sibling branches do not leak handoffs', () => {
    const store = createStore()
    const session = store.createSession({ cwd: '/workspace/app' })

    const settleProgress = (
      handle: ReturnType<InMemorySessionStore['beginTurn']>,
      toolCallId: string,
      progress: TaskProgress
    ): void => {
      handle.recordModelStep({
        index: 1,
        assistant: {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId,
              toolName: RECORD_TASK_PROGRESS,
              argumentsJson: JSON.stringify(progress)
            }
          ]
        }
      })
      handle.recordToolExecutionStarted({ index: 1, toolCallId, startedAt: 100 })
      handle.recordToolExecutionSettled({
        index: 1,
        result: {
          type: 'tool-result',
          toolCallId,
          toolName: RECORD_TASK_PROGRESS,
          output: JSON.stringify(progress),
          isError: false
        },
        trace: {
          toolCallId,
          toolName: RECORD_TASK_PROGRESS,
          input: progress,
          output: JSON.stringify(progress),
          isError: false,
          startedAt: 100,
          finishedAt: 105
        }
      })
    }

    const rootProgress: TaskProgress = {
      goal: 'Shared root goal',
      completed: ['Init'],
      next: ['Branch work'],
      blockers: []
    }
    const branchAProgress: TaskProgress = {
      goal: 'Branch A goal',
      completed: ['Branch A step'],
      next: ['Finish A'],
      blockers: []
    }
    const failedProgress: TaskProgress = {
      goal: 'Failed run goal',
      completed: [],
      next: ['Should not leak'],
      blockers: []
    }

    const h1 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-1',
      userMessage: userChat('Root turn'),
      profile: baseProfile
    })
    settleProgress(h1, 'tp-root', rootProgress)
    h1.complete(assistantChat('Root done'))
    const rootLeaf = store.getTree(session.id).leafId

    const h2 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-2',
      userMessage: userChat('Branch A turn'),
      profile: baseProfile
    })
    settleProgress(h2, 'tp-a', branchAProgress)
    h2.complete(assistantChat('Branch A done'))
    expect(store.readTaskProgress(session.id)).toEqual(branchAProgress)

    // Switching back to rootLeaf hides Branch A's handoff progress.
    store.branchSession(session.id, rootLeaf)
    expect(store.readTaskProgress(session.id)).toEqual(rootProgress)

    // An in-flight run sees its own progress while running, but failing never leaks it.
    const h3 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-3',
      userMessage: userChat('Failing branch B'),
      profile: baseProfile
    })
    settleProgress(h3, 'tp-fail', failedProgress)
    expect(store.readTaskProgress(session.id)).toEqual(failedProgress)
    h3.fail({ code: 'provider_error', message: 'Interrupted' })

    expect(store.readTaskProgress(session.id)).toEqual(rootProgress)
  })

  it('user resubmits when a run exists, then only the original can write', () => {
    const store = createStore()
    const session = store.createSession()
    const prompt = userChat('Idempotent check')

    const input = {
      sessionId: session.id,
      requestId: 'req-idem',
      userMessage: prompt,
      profile: baseProfile
    }
    const active = store.beginTurn(input)
    expect(store.previewTurn(input)).toMatchObject({
      existing: true,
      profile: active.profile
    })
    expect(() => store.beginTurn(input)).toThrow('Request ID is already in use.')
    active.complete(assistantChat('Completed once'))

    expect(() => store.beginTurn(input)).toThrow('Request ID was already used by a completed run.')

    const failed = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-fail',
      userMessage: userChat('Will fail'),
      profile: baseProfile
    })
    failed.fail({ code: 'provider_error', message: 'Boom' })

    expect(() =>
      store.beginTurn({
        sessionId: session.id,
        requestId: 'req-fail',
        userMessage: userChat('Will fail'),
        profile: baseProfile
      })
    ).toThrow('Request ID was already used by a failed run.')

    const retry = {
      ...input,
      requestId: 'retry',
      userMessage: userChat('Will fail'),
      source: { kind: 'retry' as const, runId: failed.runId }
    }
    const retried = store.beginTurn(retry)
    expect(() => store.beginTurn(retry)).toThrow('Request ID is already in use.')
    retried.complete(assistantChat('Recovered once'))
  })

  it('user runs governance observations and mid-turn compaction when using InMemorySessionStore, then taint constraints folds and leases hold', () => {
    const store = createStore()
    const session = store.createSession({ cwd: '/workspace/app' })

    expect(store.readSessionTaint(session.id)).toEqual({
      privateDataRead: false,
      untrustedExternalIngested: false,
      sensitivityTier: 'none',
      taintedTurnId: null
    })
    store.recordSessionTaint(session.id, { privateDataRead: true })
    store.recordSessionTaint(session.id, {
      privateDataRead: false,
      untrustedExternalIngested: true
    })
    expect(store.readSessionTaint(session.id)).toEqual({
      privateDataRead: true,
      untrustedExternalIngested: true,
      sensitivityTier: 'none',
      taintedTurnId: null
    })

    store.recordConstraint({
      sessionId: session.id,
      content: 'Never edit migrations.',
      scope: 'session'
    })
    store.recordConstraint({ sessionId: session.id, content: 'Never edit migrations.' })
    const constraints = store.listConstraints(session.id)
    expect(constraints.map((entry) => entry.content)).toEqual(['Never edit migrations.'])
    expect(Object.keys(constraints[0]).sort()).toEqual(['content', 'id', 'kind'])

    const foldRange = store.resolveFoldSequenceRange(session.id, ['c-1'])
    expect(foldRange).toEqual({ startSequence: 1, endSequence: 1 })
    store.recordContextFold({
      sessionId: session.id,
      startSequence: 1,
      endSequence: 1,
      summary: '[span-1] folded search output',
      retainedHandles: ['c-1'],
      estimatedSavedTokens: 120
    })
    expect(store.listContextFolds(session.id)).toHaveLength(1)

    const backing = store.getObservationBackingStore(session.id)
    backing.put('aaaaaaaaaaaaaaaaaaaaaaaa', 'line 1 alpha\nline 2 needle\nline 3 omega', {
      toolName: 'Read'
    })
    backing.put('bbbbbbbbbbbbbbbbbbbbbbbb', 'temporary output', { toolName: 'Bash' })
    expect(backing.has('aaaaaaaaaaaaaaaaaaaaaaaa')).toBe(true)
    expect(backing.search?.('needle')).toHaveLength(1)
    expect(backing.readLines?.('aaaaaaaaaaaaaaaaaaaaaaaa', 2, 3)?.text).toBe(
      'line 2 needle\nline 3 omega'
    )
    expect(backing.searchRegex?.('aaaaaaaaaaaaaaaaaaaaaaaa', 'line [23]')).toHaveLength(2)
    expect(backing.pinHandles?.(new Set(['aaaaaaaaaaaaaaaaaaaaaaaa']), 'ckpt-1')).toBe(1)
    expect(backing.has('aaaaaaaaaaaaaaaaaaaaaaaa')).toBe(true)
    expect(backing.has('bbbbbbbbbbbbbbbbbbbbbbbb')).toBe(false)

    store.recordAuthorizationDecision({
      sessionId: session.id,
      toolCallId: 'tc-1',
      toolName: 'Bash',
      argsSha256: 'abc',
      decision: 'user_denied',
      reason: 'Denied in test'
    })
    expect(store.getAuthorizationAudit(session.id)).toHaveLength(1)

    const turn1 = store.beginTurn({
      sessionId: session.id,
      requestId: 'mt-1',
      userMessage: userChat('Turn 1'),
      profile: baseProfile
    })
    turn1.complete(assistantChat('Turn 1 reply'))

    const turn2 = store.beginTurn({
      sessionId: session.id,
      requestId: 'mt-2',
      userMessage: userChat('Turn 2'),
      profile: baseProfile
    })
    expect(store.hasUnsettledToolOutcomes(session.id)).toBe(false)
    const source = store.getCompactionSource(session.id)
    expect(source).not.toBeNull()
    store.beginMidTurnCompaction(session.id)
    const midCheckpoint = store.acceptMidTurnContextCheckpoint({
      sessionId: session.id,
      coverage: { throughSequence: source!.throughSequence },
      sourceDigest: source!.sourceDigest,
      summary: 'Mid-turn checkpoint of Turn 1',
      trigger: 'auto'
    })
    store.endCompaction(session.id)
    expect(midCheckpoint.checkpointEventId).toBeTruthy()
    turn2.complete(assistantChat('Turn 2 reply'))
    expect(
      store
        .getTree(session.id)
        .buildReplayMessages()
        .some(
          (msg) =>
            msg.role === 'user' &&
            msg.parts[0]?.type === 'text' &&
            msg.parts[0].text.includes('Mid-turn checkpoint of Turn 1')
        )
    ).toBe(true)
  })

  it('user persists turns branches and checkpoints when backed by JsonlSessionStore, then flushing writes a reloadable JSONL tree', async () => {
    const dir = await createTemporaryWorkspace('mico-memory-store-jsonl-')
    const filePath = join(dir, 'session.jsonl')
    const jsonlStore = await JsonlSessionStore.open(filePath, {
      id: 'sess-jsonl',
      cwd: '/workspace/app',
      title: 'Backed session'
    })
    const store = createStore()
    const created = store.createSession({ jsonlStore })
    expect(created.id).toBe('sess-jsonl')

    const turn1 = store.beginTurn({
      sessionId: created.id,
      requestId: 'req-1',
      userMessage: userChat('First'),
      profile: baseProfile
    })
    turn1.complete(assistantChat('Reply 1'))
    const turn1Leaf = store.getTree(created.id).leafId

    const turn2 = store.beginTurn({
      sessionId: created.id,
      requestId: 'req-2',
      userMessage: userChat('Dead end'),
      profile: baseProfile
    })
    turn2.complete(assistantChat('Wrong path'))

    store.branchSession(created.id, turn1Leaf, { lesson: 'Avoid the dead end.' })

    const source = store.getCompactionSource(created.id)
    expect(source).not.toBeNull()
    store.acceptContextCheckpoint({
      sessionId: created.id,
      coverage: { throughSequence: source!.throughSequence },
      sourceDigest: source!.sourceDigest,
      summary: 'Summary of First',
      trigger: 'manual'
    })
    await store.flush(created.id)

    const reopened = await JsonlSessionStore.open(filePath)
    expect(reopened.tree.buildReplayMessages()).toEqual(
      store.getTree(created.id).buildReplayMessages()
    )
    expect(reopened.tree.getBranch().some((entry) => entry.type === 'branch_summary')).toBe(true)
    expect(reopened.tree.getBranch().some((entry) => entry.type === 'compaction')).toBe(true)
  })

  it('user escalates sensitivity tier and turn attribution when recording session taint, then upgrades stay monotonic and scoped', () => {
    const store = createStore()
    const session = store.createSession()
    const cleanSession = store.createSession()

    // 1. Turn 1 records workspace_source + untrusted external ingestion.
    store.recordSessionTaint(session.id, {
      sensitivityTier: 'workspace_source',
      untrustedExternalIngested: true,
      taintedTurnId: 'turn-1'
    })
    expect(store.readSessionTaint(session.id)).toEqual({
      privateDataRead: true,
      untrustedExternalIngested: true,
      sensitivityTier: 'workspace_source',
      taintedTurnId: 'turn-1'
    })

    // 2. Turn 2 escalates to sensitive_secret without untrusted ingestion:
    // upgrades tier monotonically while preserving Turn 1's untrusted attribution.
    store.recordSessionTaint(session.id, {
      sensitivityTier: 'sensitive_secret',
      untrustedExternalIngested: false,
      taintedTurnId: 'turn-2'
    })
    expect(store.readSessionTaint(session.id)).toEqual({
      privateDataRead: true,
      untrustedExternalIngested: true,
      sensitivityTier: 'sensitive_secret',
      taintedTurnId: 'turn-1'
    })

    // 3. Turn 2 actively ingests untrusted data: refreshes taintedTurnId to turn-2.
    store.recordSessionTaint(session.id, {
      untrustedExternalIngested: true,
      taintedTurnId: 'turn-2'
    })
    expect(store.readSessionTaint(session.id)).toEqual({
      privateDataRead: true,
      untrustedExternalIngested: true,
      sensitivityTier: 'sensitive_secret',
      taintedTurnId: 'turn-2'
    })

    // 4. Turn 3 downgrade attempt and blank turn ID never downgrade tier or clobber attribution.
    store.recordSessionTaint(session.id, {
      privateDataRead: false,
      sensitivityTier: 'workspace_source',
      untrustedExternalIngested: false,
      taintedTurnId: 'turn-3'
    })
    store.recordSessionTaint(session.id, {
      sensitivityTier: 'none',
      taintedTurnId: '   '
    })
    expect(store.readSessionTaint(session.id)).toEqual({
      privateDataRead: true,
      untrustedExternalIngested: true,
      sensitivityTier: 'sensitive_secret',
      taintedTurnId: 'turn-2'
    })

    // 5. Clean workspace escalation (without prior untrusted ingestion) advances taintedTurnId.
    store.recordSessionTaint(cleanSession.id, {
      sensitivityTier: 'workspace_source',
      untrustedExternalIngested: false,
      taintedTurnId: 'turn-1'
    })
    store.recordSessionTaint(cleanSession.id, {
      sensitivityTier: 'sensitive_secret',
      untrustedExternalIngested: true,
      taintedTurnId: 'turn-2'
    })
    expect(store.readSessionTaint(cleanSession.id)).toEqual({
      privateDataRead: true,
      untrustedExternalIngested: true,
      sensitivityTier: 'sensitive_secret',
      taintedTurnId: 'turn-2'
    })

    // 6. Resetting the session clears taint back to initial defaults.
    store.resetSession(session.id, { preserveId: true })
    expect(store.readSessionTaint(session.id)).toEqual({
      privateDataRead: false,
      untrustedExternalIngested: false,
      sensitivityTier: 'none',
      taintedTurnId: null
    })
  })
})
