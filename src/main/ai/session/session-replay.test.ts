import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type ChatProvider,
  type ChatProviderMessage,
  type ProviderStreamPart,
  providerFinish
} from '@mico/ai-providers'
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkspaceTools } from '@mico/agent-runtime'
import { runModelLoop } from '@mico/agent-core'
import { CasBlobStore } from '@main/data/cas-blob-store'
import type { SessionDatabase } from '@main/data/sessions/database'
import { reconstructUsageFromRow } from './journal/event-integrity'
import { SqliteSessionStore } from './sqlite-session-store'
import {
  TEST_PROFILE,
  createSessionStore,
  createTemporaryWorkspace,
  openSessionDatabase,
  removeTemporaryPaths
} from './__tests__/test-helpers'

const prompt = { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Read the file.' }] }
const STEP_ONE_USAGE = { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
const STEP_TWO_USAGE = { inputTokens: 200, outputTokens: 50, reasoningTokens: 10, totalTokens: 260 }
afterEach(removeTemporaryPaths)

async function setup() {
  const { database, runtime: service } = await createSessionStore()
  const session = service.createSession({ title: 'Replay', defaultProfile: TEST_PROFILE })
  const begin = (requestId: string, runId?: string) =>
    service.beginTurn({
      sessionId: session.id,
      requestId,
      userMessage: prompt,
      profile: TEST_PROFILE,
      source: runId ? { kind: 'retry', runId } : undefined
    })
  return { database, service, session, begin }
}
function scripted(turns: ProviderStreamPart[][]): ChatProvider {
  let index = 0
  return {
    getModelCapabilities: async () => null,
    stream: async () =>
      (async function* () {
        yield* turns[index++]
      })()
  }
}
function response(
  text: string,
  id: string,
  reason: 'stop' | 'length' = 'stop'
): ProviderStreamPart[] {
  return [
    { type: 'text-delta', id, delta: text },
    providerFinish({
      reason,
      continuation: { provider: 'openai-responses', responseId: id }
    })
  ]
}

function readAcceptedModelSteps(database: SessionDatabase) {
  const blobs = new CasBlobStore(database.connection)
  const rows = database.connection
    .prepare<
      [],
      {
        step_index: number
        assistant_blob_digest: string
        input_tokens: number | null
        output_tokens: number | null
        reasoning_tokens: number | null
        cached_input_tokens: number | null
        cache_write_tokens: number | null
        total_tokens: number | null
      }
    >(
      `SELECT step_index, assistant_blob_digest,
              input_tokens, output_tokens, reasoning_tokens,
              cached_input_tokens, cache_write_tokens, total_tokens
       FROM model_steps
       WHERE source_kind = 'model_step'
       ORDER BY session_sequence`
    )
    .all()
  return rows.map((row) => {
    const assistant = JSON.parse(blobs.getText(row.assistant_blob_digest) ?? '{}')
    const usage = reconstructUsageFromRow(row)
    if (usage === undefined) return { index: row.step_index, assistant }
    return { index: row.step_index, assistant, usage }
  })
}

describe('Session replay', () => {
  it('user redirects work when a handoff is saved, then only an applied update retires its reminder until refreshed', async () => {
    const { service } = await setup()
    const cwd = await createTemporaryWorkspace('mico-handoff-')
    const { id: sessionId } = service.createSession({
      title: 'Handoff',
      defaultProfile: TEST_PROFILE,
      projectId: 'project',
      cwd
    })
    const begin = (requestId: string, runId?: string) =>
      service.beginTurn({
        sessionId,
        requestId,
        userMessage: prompt,
        profile: TEST_PROFILE,
        source: runId ? { kind: 'retry', runId } : undefined
      })
    const answer = { role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'Done.' }] }
    const checkpoint = () => {
      const source = service.getCompactionSource(sessionId)!
      service.acceptContextCheckpoint({
        sessionId,
        sourceDigest: source.sourceDigest,
        coverage: { throughSequence: source.throughSequence },
        summary: 'Work in progress.'
      })
    }
    const save = async (run: ReturnType<typeof begin>, goal: string) => {
      await runModelLoop({
        provider: scripted([
          [
            {
              type: 'tool-input-available',
              toolCallId: 'save',
              toolName: 'RecordTaskProgress',
              input: { goal, completed: [], next: ['Inspect file'], blockers: [] }
            },
            providerFinish({ reason: 'tool-calls' })
          ],
          response('Done.', 'final')
        ]),
        messages: run.replayMessages,
        registry: createWorkspaceTools(cwd, {
          readTaskProgress: () => service.readTaskProgress(sessionId)
        }),
        journal: run,
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        emit: () => undefined,
        onStep: run.recordStep
      })
      run.complete(answer)
      checkpoint()
    }

    await save(begin('save'), 'Edit the file')
    const first = begin('first')
    const correction = { sessionId, requestId: 'first', id: 'pending', text: 'Review only' }
    first.steering.receive(correction)
    expect(
      service.readTaskProgress(sessionId, service.getLatestCheckpointCoverage(sessionId))?.goal
    ).toBe('Edit the file')
    first.fail({ code: 'provider_error', message: 'Offline' })
    const retry = begin('retry', first.runId)
    expect(retry.checkpointTaskProgress?.goal).toBe('Edit the file')
    retry.recordModelStep({ index: 1, assistant: answer })
    retry.steering.receive({ ...correction, requestId: 'retry', id: 'applied' })
    retry.steering.apply(['applied'])
    retry.complete(answer)

    expect(
      service.readTaskProgress(sessionId, service.getLatestCheckpointCoverage(sessionId))
    ).toBeNull()
    checkpoint()
    const revised = begin('revised')
    expect(revised.checkpointTaskProgress).toBeNull()
    expect(service.readTaskProgress(sessionId)?.goal).toBe('Edit the file')
    await save(revised, 'Review only')
    expect(begin('continue').checkpointTaskProgress?.goal).toBe('Review only')
  })

  it('user retries after restart when context was accepted, then the original snapshot replays once', async () => {
    const directory = await createTemporaryWorkspace('mico-context-')
    const { database, runtime: service } = await createSessionStore({ directory })
    const session = service.createSession({ title: 'Context', defaultProfile: TEST_PROFILE })
    const first = service.beginTurn({
      sessionId: session.id,
      requestId: 'first',
      userMessage: prompt,
      profile: TEST_PROFILE
    })
    const context: Array<
      Extract<ChatProviderMessage, { role: 'system' | 'user' }> & { role: 'user' }
    > = [{ role: 'user', parts: [{ type: 'text', text: 'Accepted skill body: café' }] }]
    first.recordContext(context)
    first.recordContext(context)
    expect(() =>
      first.recordContext([{ role: 'user', parts: [{ type: 'text', text: 'Replacement' }] }])
    ).toThrow(/context.*accepted/i)
    first.fail({ code: 'provider_error', message: 'Offline' })
    database.close()

    const reopened = await openSessionDatabase(directory)
    const runtime = new SqliteSessionStore({ database: reopened })
    const retry = runtime.beginTurn({
      sessionId: session.id,
      requestId: 'retry',
      userMessage: prompt,
      profile: TEST_PROFILE,
      source: { kind: 'retry', runId: first.runId }
    })
    expect(retry.contextMessages).toEqual(context)
    expect(retry.replayMessages).toEqual([prompt, ...context])
    retry.recordContext(context)
    expect(() => retry.recordContext([])).toThrow(/context.*accepted/i)
    const answer = {
      role: 'assistant' as const,
      parts: [{ type: 'text' as const, text: 'Answer' }]
    }
    retry.complete(answer)
    const next = runtime.beginTurn({
      sessionId: session.id,
      requestId: 'next',
      userMessage: prompt,
      profile: TEST_PROFILE
    })
    expect(next.contextMessages).toBeUndefined()
    expect(next.replayMessages).toEqual([prompt, ...context, answer, prompt])
    expect(runtime.loadSession(session.id).messages).toEqual([prompt, answer, prompt])
    expect(
      reopened.connection
        .prepare("SELECT COUNT(*) FROM session_nodes WHERE kind = 'turn_context_recorded'")
        .pluck()
        .get()
    ).toBe(1)
  })

  it('user retries when context was never accepted, then the snapshot remains unaccepted', async () => {
    const { begin } = await setup()
    const first = begin('first')
    expect(first.contextMessages).toBeUndefined()
    first.fail({ code: 'provider_error', message: 'Offline' })

    const retry = begin('retry', first.runId)

    expect(retry.contextMessages).toBeUndefined()
    expect(retry.replayMessages).toEqual([prompt])
    retry.recordContext([])
    retry.fail({ code: 'provider_error', message: 'Offline' })
    expect(begin('accepted-retry', retry.runId).contextMessages).toEqual([])
  })

  it('user accepts empty context when no skill is invoked, then retries cannot replace the snapshot', async () => {
    const { begin } = await setup()
    const first = begin('first')
    first.recordContext([])
    first.fail({ code: 'provider_error', message: 'Offline' })
    const retry = begin('retry', first.runId)
    expect(retry.contextMessages).toEqual([])
    expect(() =>
      retry.recordContext([{ role: 'user', parts: [{ type: 'text', text: 'New body' }] }])
    ).toThrow(/context.*accepted/i)
    expect(retry.replayMessages).toEqual([prompt])
  })

  it('user continues after tools when starting another turn, then the final response identity remains', async () => {
    const { database, session, begin } = await setup()
    const cwd = await createTemporaryWorkspace('mico-replay-')
    await writeFile(join(cwd, 'a.txt'), 'contents')
    const handle = begin('first')
    let visibleText = ''
    await runModelLoop({
      provider: scripted([
        [
          { type: 'text-delta', id: 'intro', delta: 'Inspecting.' },
          {
            type: 'tool-input-available',
            toolCallId: 'read',
            toolName: 'Read',
            input: { file_path: 'a.txt' },
            dynamic: true
          },
          providerFinish({
            reason: 'tool-calls',
            continuation: {
              provider: 'openai-responses',
              responseId: 'tool-response'
            }
          })
        ],
        response('Final answer.', 'final-response')
      ]),
      messages: handle.replayMessages,
      registry: createWorkspaceTools(cwd),
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      emit: (chunk) => {
        if (chunk.type === 'text-delta') visibleText += chunk.delta
      },
      onStep: handle.recordStep,
      onToolResult: handle.recordTrace
    })
    handle.complete({ role: 'assistant', parts: [{ type: 'text', text: visibleText }] })
    const reloaded = new SqliteSessionStore({ database })
    const next = reloaded.beginTurn({
      sessionId: session.id,
      requestId: 'next',
      userMessage: prompt,
      profile: TEST_PROFILE
    })
    expect(next.replayMessages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'user'
    ])
    expect(next.replayMessages[2]).toMatchObject({ role: 'tool', parts: [{ output: 'contents' }] })
    expect(next.replayMessages[3]).toEqual({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Final answer.' }],
      replay: { provider: 'openai-responses', responseId: 'final-response' }
    })
  })

  it.each(['completed', 'failed', 'cancelled'] as const)(
    'user resumes a %s answer when continuing, then recorded responses occur once',
    async (status) => {
      const { begin } = await setup()
      const handle = begin('first')
      let visibleText = ''
      await runModelLoop({
        provider: scripted([response('Partial ', 'partial', 'length'), response('final', 'final')]),
        messages: handle.replayMessages,
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        emit: (chunk) => {
          if (chunk.type === 'text-delta') visibleText += chunk.delta
        },
        onStep: handle.recordStep
      })
      const visible = {
        role: 'assistant' as const,
        parts: [{ type: 'text' as const, text: visibleText }]
      }
      if (status === 'failed') handle.fail({ code: 'provider_error', message: 'Offline' })
      else if (status === 'cancelled') handle.cancel(visible)
      else handle.complete(visible)
      const next = begin('next', status === 'failed' ? handle.runId : undefined)
      expect(next.replayMessages).toEqual([
        prompt,
        {
          role: 'assistant',
          parts: [{ type: 'text', text: 'Partial ' }],
          replay: { provider: 'openai-responses', responseId: 'partial' }
        },
        {
          role: 'user',
          parts: [
            {
              type: 'text',
              text: 'Output token limit hit. Resume directly from where you stopped. Do not apologize or recap.'
            }
          ]
        },
        {
          role: 'assistant',
          parts: [{ type: 'text', text: 'final' }],
          replay: { provider: 'openai-responses', responseId: 'final' }
        },
        ...(status === 'failed' ? [] : [prompt])
      ])
    }
  )

  it.each(['failed', 'cancelled'] as const)(
    'user stops an incomplete %s stream when continuing, then only settled responses replay',
    async (status) => {
      const { database, begin } = await setup()
      const handle = begin('first')
      let index = 0
      const provider: ChatProvider = {
        getModelCapabilities: async () => null,
        stream: async () =>
          (async function* () {
            if (index++ === 0) yield* response('Partial ', 'partial', 'length')
            else {
              yield { type: 'text-delta' as const, id: 'unfinished', delta: 'unfinished' }
              throw new Error('Stream interrupted')
            }
          })()
      }
      await expect(
        runModelLoop({
          provider,
          messages: handle.replayMessages,
          thinkingEffort: 'none',
          signal: new AbortController().signal,
          emit: () => undefined,
          onStep: handle.recordStep
        })
      ).rejects.toThrow('Stream interrupted')
      if (status === 'failed') handle.fail({ code: 'provider_error', message: 'Offline' })
      else
        handle.cancel({ role: 'assistant', parts: [{ type: 'text', text: 'Partial unfinished' }] })
      expect(
        database.connection
          .prepare(
            "SELECT COUNT(*) FROM model_steps WHERE run_id = ? AND source_kind = 'agent_step'"
          )
          .pluck()
          .get(handle.runId)
      ).toBe(1)
      const messages = begin('next', status === 'failed' ? handle.runId : undefined).replayMessages
      expect(messages[1]).toMatchObject({ replay: { responseId: 'partial' } })
      expect(messages.filter((message) => message.role === 'assistant')).toEqual([
        {
          role: 'assistant',
          parts: [{ type: 'text', text: 'Partial ' }],
          replay: { provider: 'openai-responses', responseId: 'partial' }
        },
        ...(status === 'cancelled'
          ? [{ role: 'assistant', parts: [{ type: 'text', text: 'unfinished' }] }]
          : [])
      ])
    }
  )

  it.each(['completed', 'cancelled'] as const)(
    'user continues a truncated %s reply when text was already recorded, then replay adds no duplicate',
    async (status) => {
      const { begin } = await setup()
      const handle = begin('first')
      const text = 'Inspecting the complete file.'
      const assistant: Extract<ChatProviderMessage, { role: 'assistant' }> = {
        role: 'assistant',
        parts: [
          { type: 'text', text },
          {
            type: 'tool-call',
            toolCallId: 'read',
            toolName: 'Read',
            argumentsJson: '{}'
          }
        ]
      }
      const tool = {
        type: 'tool-result' as const,
        toolCallId: 'read',
        toolName: 'Read',
        output: 'contents',
        isError: false
      }
      handle.recordStep({ index: 1, assistant, toolResults: [tool] })
      const visible = {
        role: 'assistant' as const,
        parts: [{ type: 'text' as const, text: 'Inspect…' }]
      }
      if (status === 'completed') handle.complete(visible)
      else handle.cancel(visible)
      expect(begin('next').replayMessages).toEqual([
        prompt,
        assistant,
        { role: 'tool', parts: [tool] },
        prompt
      ])
    }
  )

  it('user continues legacy tool history when a final reply exists, then only new reply text is appended', async () => {
    const { service, begin } = await setup()
    const handle = begin('first')
    const assistant: Extract<ChatProviderMessage, { role: 'assistant' }> = {
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Inspecting.' },
        {
          type: 'tool-call',
          toolCallId: 'read',
          toolName: 'Read',
          argumentsJson: '{}'
        }
      ]
    }
    service.recordAgentStep(handle.runId, {
      index: 1,
      assistant,
      toolResults: [
        {
          type: 'tool-result',
          toolCallId: 'read',
          toolName: 'Read',
          output: 'contents',
          isError: false
        }
      ]
    })
    handle.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Inspecting.Final answer.' }]
    })
    expect(begin('next').replayMessages).toEqual([
      prompt,
      assistant,
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'read',
            toolName: 'Read',
            output: 'contents',
            isError: false
          }
        ]
      },
      { role: 'assistant', parts: [{ type: 'text', text: 'Final answer.' }] },
      prompt
    ])
  })

  it('user keeps per-step usage across a restart when a run spans tool and final steps, then each accepted step records its own usage', async () => {
    const directory = await createTemporaryWorkspace('mico-usage-restart-')
    const workspace = await createTemporaryWorkspace('mico-usage-workspace-')
    await writeFile(join(workspace, 'a.txt'), 'contents')
    const { database, runtime: service } = await createSessionStore({ directory })
    const session = service.createSession({ title: 'Usage', defaultProfile: TEST_PROFILE })
    const handle = service.beginTurn({
      sessionId: session.id,
      requestId: 'first',
      userMessage: prompt,
      profile: TEST_PROFILE
    })
    await runModelLoop({
      provider: scripted([
        [
          // SAFETY: this fixture matches the provider's documented completed tool-call chunk.
          {
            type: 'tool-input-available',
            toolCallId: 'read',
            toolName: 'Read',
            input: { file_path: 'a.txt' },
            dynamic: true
          },
          providerFinish({ reason: 'tool-calls', usage: STEP_ONE_USAGE })
        ],
        [
          { type: 'text-delta', id: 'final', delta: 'Final answer.' },
          providerFinish({ reason: 'stop', usage: STEP_TWO_USAGE })
        ]
      ]),
      messages: handle.replayMessages,
      registry: createWorkspaceTools(workspace),
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      emit: () => undefined,
      onStep: handle.recordStep,
      onToolResult: handle.recordTrace,
      journal: {
        recordModelStep: handle.recordModelStep,
        recordToolExecutionStarted: handle.recordToolExecutionStarted,
        recordToolExecutionSettled: handle.recordToolExecutionSettled
      }
    })
    handle.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Final answer.' }]
    })

    database.close()
    const reopened = await openSessionDatabase(directory)
    const runtime = new SqliteSessionStore({ database: reopened })
    const accepted = readAcceptedModelSteps(reopened)
    expect(accepted).toEqual([
      {
        index: 1,
        assistant: {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'read',
              toolName: 'Read',
              argumentsJson: '{"file_path":"a.txt"}'
            }
          ]
        },
        usage: STEP_ONE_USAGE
      },
      {
        index: 2,
        assistant: { role: 'assistant', parts: [{ type: 'text', text: 'Final answer.' }] },
        usage: STEP_TWO_USAGE
      }
    ])
    const next = runtime.beginTurn({
      sessionId: session.id,
      requestId: 'next',
      userMessage: prompt,
      profile: TEST_PROFILE
    })
    expect(next.replayMessages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'user'
    ])
  })

  it('user gets one usage record when a model request fails before any chunk and retries, then the accepted step carries the retried attempt only', async () => {
    const { database, begin } = await setup()
    const handle = begin('first')
    let attempts = 0
    const provider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async () => {
        if (++attempts === 1) throw new TypeError('fetch failed')
        return (async function* () {
          yield { type: 'text-delta' as const, id: 'answer', delta: 'done' }
          yield providerFinish({ reason: 'stop', usage: { inputTokens: 5, outputTokens: 3 } })
        })()
      }
    }
    await runModelLoop({
      provider,
      messages: handle.replayMessages,
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      emit: () => undefined,
      journal: {
        recordModelStep: handle.recordModelStep,
        recordToolExecutionStarted: handle.recordToolExecutionStarted,
        recordToolExecutionSettled: handle.recordToolExecutionSettled
      }
    })
    handle.complete({ role: 'assistant', parts: [{ type: 'text', text: 'done' }] })

    const accepted = readAcceptedModelSteps(database)
    expect(accepted).toEqual([
      {
        index: 1,
        assistant: { role: 'assistant', parts: [{ type: 'text', text: 'done' }] },
        usage: { inputTokens: 5, outputTokens: 3 }
      }
    ])
  })

  it('user keeps completed step usage when cancelling after one step, then the cancelled run retains the recorded usage', async () => {
    const { database, begin } = await setup()
    const handle = begin('first')
    const controller = new AbortController()
    let requested = false
    const provider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async () =>
        (async function* () {
          if (!requested) {
            requested = true
            yield { type: 'text-delta' as const, id: 'partial', delta: 'Partial ' }
            yield providerFinish({ reason: 'length', usage: { inputTokens: 11, outputTokens: 7 } })
            return
          }
          yield { type: 'text-delta' as const, id: 'unfinished', delta: 'unfinished' }
          controller.abort()
          throw new Error('Stream interrupted')
        })()
    }
    await expect(
      runModelLoop({
        provider,
        messages: handle.replayMessages,
        thinkingEffort: 'none',
        signal: controller.signal,
        emit: () => undefined,
        journal: {
          recordModelStep: handle.recordModelStep,
          recordToolExecutionStarted: handle.recordToolExecutionStarted,
          recordToolExecutionSettled: handle.recordToolExecutionSettled
        }
      })
    ).rejects.toThrow('aborted')
    handle.cancel({ role: 'assistant', parts: [{ type: 'text', text: 'Partial unfinished' }] })

    const accepted = readAcceptedModelSteps(database)
    expect(accepted).toEqual([
      {
        index: 1,
        assistant: { role: 'assistant', parts: [{ type: 'text', text: 'Partial ' }] },
        usage: { inputTokens: 11, outputTokens: 7 }
      }
    ])
  })

  it('user gets no usage recorded when the provider finishes without usage, then the accepted step stays usage-free', async () => {
    const { database, begin } = await setup()
    const handle = begin('first')
    await runModelLoop({
      provider: scripted([response('done', 'answer')]),
      messages: handle.replayMessages,
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      emit: () => undefined,
      journal: {
        recordModelStep: handle.recordModelStep,
        recordToolExecutionStarted: handle.recordToolExecutionStarted,
        recordToolExecutionSettled: handle.recordToolExecutionSettled
      }
    })
    handle.complete({ role: 'assistant', parts: [{ type: 'text', text: 'done' }] })

    const accepted = readAcceptedModelSteps(database)
    expect(accepted).toEqual([
      {
        index: 1,
        assistant: {
          role: 'assistant',
          parts: [{ type: 'text', text: 'done' }],
          replay: { provider: 'openai-responses', responseId: 'answer' }
        }
      }
    ])
    expect(Object.hasOwn(accepted[0], 'usage')).toBe(false)
  })
})
