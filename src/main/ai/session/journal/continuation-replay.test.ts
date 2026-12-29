import { runModelLoop } from '@mico/agent-core'
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers/testing'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSessionStore,
  createTemporaryWorkspace,
  removeTemporaryPaths,
  TEST_PROFILE
} from '../__tests__/test-helpers'

afterEach(removeTemporaryPaths)

const userMessage = { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Review' }] }
const assistant = { role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'Draft' }] }

describe('SQLite continuation replay', () => {
  it('user retries when the app restarts, then continuations remain ordered and separate from intent', async () => {
    const directory = await createTemporaryWorkspace('mico-continue-')
    const { runtime, database } = await createSessionStore({ directory })
    const { id: sessionId } = runtime.createSession({
      title: 'Review',
      defaultProfile: TEST_PROFILE
    })
    const request = { sessionId, userMessage, profile: TEST_PROFILE }
    const run = runtime.beginTurn({ ...request, requestId: 'first' })
    run.recordModelStep({ index: 1, assistant })
    run.recordContinuationPrompt?.({ index: 1, text: 'Check A.' })
    run.recordContinuationPrompt?.({ index: 1, text: 'Check B.' })
    run.steering.receive({ sessionId, requestId: 'first', id: 'scope', text: 'Only Windows.' })
    run.steering.apply(['scope'])
    database.close()

    const { runtime: restored } = await createSessionStore({ directory })
    restored.recoverInterruptedRuns()
    const retry = restored.beginTurn({
      ...request,
      requestId: 'retry',
      source: { kind: 'retry', runId: run.runId }
    })
    expect(retry.replayMessages).toEqual([
      userMessage,
      assistant,
      ...['Check A.', 'Check B.', 'Only Windows.'].map((text) => ({
        role: 'user',
        parts: [{ type: 'text', text }]
      }))
    ])
    expect(restored.retainedIntents.list(sessionId).entries.map((entry) => entry.content)).toEqual([
      'Review',
      'Only Windows.'
    ])
    retry.complete(assistant)
    expect(restored.getCompactionSource(sessionId)?.messages.slice(0, 5)).toEqual(
      retry.replayMessages
    )
  })

  it('user continues when text is truncated, then recovery appears once in replay', async () => {
    const { runtime } = await createSessionStore()
    const { id: sessionId } = runtime.createSession({
      title: 'Review',
      defaultProfile: TEST_PROFILE
    })
    const request = { sessionId, userMessage, profile: TEST_PROFILE }
    const run = runtime.beginTurn({ ...request, requestId: 'first' })
    const provider = createFauxChatProvider({
      responses: [fauxResponse('Draft', { finishReason: 'length' }), fauxResponse('Done')]
    })
    await runModelLoop({
      provider,
      journal: run,
      onStep: run.recordStep,
      messages: run.replayMessages,
      signal: new AbortController().signal,
      thinkingEffort: 'none'
    })
    run.complete({ role: 'assistant', parts: [{ type: 'text', text: 'Done' }] })
    const replay = runtime.previewTurn({ sessionId, requestId: 'next', userMessage }).replayMessages
    const sent = provider.getState().requests[1].messages
    expect(replay.slice(0, -2)).toEqual(sent)
    expect(runtime.loadSession(sessionId).messages).toHaveLength(2)
  })

  it('user resumes old history when a continuation is corrupt, then replay stops', async () => {
    const { database, runtime } = await createSessionStore()
    const { id: sessionId } = runtime.createSession({
      title: 'Review',
      defaultProfile: TEST_PROFILE
    })
    const run = runtime.beginTurn({
      sessionId,
      userMessage,
      profile: TEST_PROFILE,
      requestId: 'first'
    })
    run.recordModelStep({ index: 1, assistant })
    // Rows from older hosts stored the built-in continuation directly on the accepted step.
    runtime.recordAgentStep(run.runId, {
      index: 1,
      assistant,
      toolResults: [],
      continuationPrompt: 'Continue the answer.'
    })
    run.recordContinuationPrompt?.({ index: 1, text: 'Recheck the answer.' })
    run.complete(assistant)
    const replay = () =>
      runtime.previewTurn({ sessionId, requestId: 'next', userMessage }).replayMessages
    expect(replay().slice(2, 4)).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Continue the answer.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Recheck the answer.' }] }
    ])
    database.connection
      .prepare(
        "UPDATE session_nodes SET meta_json = '{}' WHERE kind = 'continuation_injected' AND run_id = ?"
      )
      .run(run.runId)
    expect(replay).toThrow(/digest/)
  })
})
