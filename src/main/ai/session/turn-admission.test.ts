import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers/testing'
import { CodingAgent } from '@mico/coding-agent'
import { queuedTurnRequestId } from '@mico/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createModels,
  createSessionStore,
  disableTitles,
  isolatedSkillPreferences,
  removeTemporaryPaths,
  runTurn,
  TEST_PROFILE
} from './__tests__/test-helpers'
import { ToolApprovals } from './governance/approvals'

const userMessage = { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Review' }] }

describe('SQLite turn admission', () => {
  afterEach(removeTemporaryPaths)

  it('user sends when queue keys differ, then the queue and history stay intact', async () => {
    const { runtime } = await createSessionStore()
    const { id: sessionId } = runtime.createSession({
      title: 'Review',
      defaultProfile: TEST_PROFILE
    })
    const head = { id: 'q1', text: 'Review' }
    runtime.updateFollowUps({ sessionId, action: 'add', ...head })
    const input = {
      sessionId,
      requestId: queuedTurnRequestId(head.id),
      userMessage,
      profile: TEST_PROFILE
    }
    expect(() => runtime.startTurn(input)).toThrow(/turn source/)
    expect(() =>
      runtime.beginTurn({ ...input, source: { kind: 'queued', itemId: 'other' } })
    ).toThrow(/turn source/)
    expect(runtime.loadSession(sessionId)).toMatchObject({ messages: [], followUps: [head] })
  })

  it('user edits a queue when admission is pending, then stale text is rejected', async () => {
    const { runtime } = await createSessionStore()
    const { id: sessionId } = runtime.createSession({
      title: 'Review',
      defaultProfile: TEST_PROFILE
    })
    const head = { id: 'follow-up:one', text: 'Review' }
    const requestId = queuedTurnRequestId(head.id)
    const input = {
      sessionId,
      requestId,
      userMessage,
      profile: TEST_PROFILE,
      source: { kind: 'queued' as const, itemId: head.id }
    }
    runtime.updateFollowUps({ sessionId, action: 'add', ...head })
    runtime.previewTurn(input)
    runtime.updateFollowUps({ sessionId, action: 'edit', id: head.id, text: 'New text' })

    expect(() => runtime.beginTurn(input)).toThrow(/queue changed/i)
    expect(runtime.loadSession(sessionId).messages).toEqual([])
    const edited = { role: 'user' as const, parts: [{ type: 'text' as const, text: 'New text' }] }
    const run = runtime.beginTurn({ ...input, userMessage: edited })
    run.fail({ code: 'provider_error', message: 'Offline' })
    expect(runtime.updateFollowUps({ sessionId, action: 'add', ...head })).toEqual([])
    expect(runtime.loadSession(sessionId).messages).toEqual([edited])
  })

  it('user retries when two runs failed, then only the last can be retried', async () => {
    const { runtime } = await createSessionStore()
    const { id: sessionId } = runtime.createSession({
      title: 'Review',
      defaultProfile: TEST_PROFILE
    })
    const input = { sessionId, userMessage, profile: TEST_PROFILE }
    const failure = { code: 'provider_error' as const, message: 'Offline' }
    const first = runtime.beginTurn({ ...input, requestId: 'first' })
    first.fail(failure)
    const retry = runtime.beginTurn({
      ...input,
      requestId: 'second',
      source: { kind: 'retry', runId: first.runId }
    })
    retry.fail(failure)
    expect(() =>
      runtime.beginTurn({
        ...input,
        requestId: 'third',
        source: { kind: 'retry', runId: first.runId }
      })
    ).toThrow(/latest/i)
    const latest = runtime.beginTurn({
      ...input,
      requestId: 'third',
      source: { kind: 'retry', runId: retry.runId }
    })
    latest.complete({ role: 'assistant', parts: [{ type: 'text', text: 'Done' }] })
    expect(new Set([first.runId, retry.runId, latest.runId]).size).toBe(3)
    expect([retry.turnId, latest.turnId]).toEqual([first.turnId, first.turnId])
    expect(runtime.loadSession(sessionId).messages).toHaveLength(2)
  })

  it('user resends a request when its answer is saved, then the model runs only once', async () => {
    const { runtime } = await createSessionStore()
    const session = runtime.createSession({ title: 'Review', defaultProfile: null })
    const provider = createFauxChatProvider({
      responses: [fauxResponse('Done'), fauxResponse('Again')]
    })
    const agent = new CodingAgent({
      requestApproval: new ToolApprovals().request,
      models: await createModels(() => provider),
      runtime,
      skillPreferences: isolatedSkillPreferences,
      getTitleOptions: disableTitles
    })
    const request = { sessionId: session.id, requestId: 'review', userMessage }
    try {
      expect((await runTurn(agent, request)).at(-1)).toEqual({
        type: 'finish',
        requestId: 'review'
      })
      const saved = runtime.loadSession(session.id).messages
      expect(await runTurn(agent, request)).toEqual([
        expect.objectContaining({ type: 'error', admissionRejected: true, requestId: 'review' })
      ])
      expect(provider.getState().callCount).toBe(1)
      expect(runtime.loadSession(session.id).messages).toEqual(saved)
    } finally {
      await agent.drain()
      agent.dispose()
    }
  })

  it('user resubmits a retry when it is running, then only the original attempt can finish', async () => {
    const { runtime } = await createSessionStore()
    const { id: sessionId } = runtime.createSession({
      title: 'Review',
      defaultProfile: TEST_PROFILE
    })
    const input = { sessionId, userMessage, profile: TEST_PROFILE }
    const original = runtime.beginTurn({ ...input, requestId: 'first' })
    original.fail({ code: 'provider_error', message: 'Offline' })
    const retry = {
      ...input,
      requestId: 'retry',
      source: { kind: 'retry' as const, runId: original.runId }
    }
    const run = runtime.beginTurn(retry)
    expect(() => runtime.beginTurn(retry)).toThrow(/already used/i)
    expect(runtime.startTurn(retry).runId).toBe(run.runId)
    run.complete({ role: 'assistant', parts: [{ type: 'text', text: 'Done' }] })
    expect(runtime.loadSession(sessionId).messages).toHaveLength(2)
  })

  it('user resumes a queue when admission fails, then the message stays available', async () => {
    const { database, runtime } = await createSessionStore()
    const { id: sessionId } = runtime.createSession({
      title: 'Review',
      defaultProfile: TEST_PROFILE
    })
    const head = { id: 'next', text: 'Review' }
    runtime.updateFollowUps({ sessionId, action: 'add', ...head })
    const input = {
      sessionId,
      requestId: 'follow-up:next',
      source: { kind: 'queued' as const, itemId: head.id },
      userMessage,
      profile: TEST_PROFILE
    }
    database.connection.exec(`CREATE TEMP TRIGGER fail_request_start
      BEFORE UPDATE OF request_started_at ON runs
      BEGIN SELECT RAISE(ABORT, 'Request start failed'); END`)
    expect(() => runtime.beginTurn(input)).toThrow('Request start failed')
    expect(runtime.loadSession(sessionId)).toMatchObject({ followUps: [head], messages: [] })
    expect(runtime.getActiveLease(sessionId, 'run')).toBeNull()
    expect(runtime.retainedIntents.list(sessionId).entries).toHaveLength(0)

    database.connection.exec('DROP TRIGGER fail_request_start')
    runtime
      .beginTurn(input)
      .complete({ role: 'assistant', parts: [{ type: 'text', text: 'Done' }] })
    expect(runtime.loadSession(sessionId).followUps).toBeUndefined()
    expect(runtime.retainedIntents.list(sessionId).entries).toHaveLength(1)
  })
})
