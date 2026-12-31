import { computeArtifactHandle } from '@main/data/cas-blob-store'
import { SessionDatabase } from '@main/data/sessions/database'
import { runModelLoop } from '@mico/agent-core'
import { type ChatProvider, type ChatProviderMessage, providerFinish } from '@mico/ai-providers'
import type { ChatMessage, TurnFailure } from '@mico/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSessionStore,
  createTemporaryWorkspace,
  openSessionDatabase,
  removeTemporaryPaths,
  TEST_PROFILE,
  TOOL_CALL_FIXTURE
} from './__tests__/test-helpers'
import { SqliteSessionStore } from './sqlite-session-store'

const profile = TEST_PROFILE

const userMessage: ChatMessage = { role: 'user', parts: [{ type: 'text', text: 'first prompt' }] }
const secondPrompt: ChatMessage = { role: 'user', parts: [{ type: 'text', text: 'second prompt' }] }
const assistantMessage: ChatMessage = {
  role: 'assistant',
  parts: [{ type: 'text', text: 'first answer' }]
}

afterEach(removeTemporaryPaths)

async function createService(): Promise<{
  database: SessionDatabase
  service: SqliteSessionStore
}> {
  let nextId = 0
  let timestamp = 1_000
  const { database, runtime: service } = await createSessionStore({
    createId: () => `id-${++nextId}`,
    now: () => ++timestamp
  })
  return { database, service }
}

async function createSession(
  options: Partial<Parameters<SqliteSessionStore['createSession']>[0]> = {}
): Promise<{
  database: SessionDatabase
  service: SqliteSessionStore
  session: ReturnType<SqliteSessionStore['createSession']>
}> {
  const { database, service } = await createService()
  return {
    database,
    service,
    session: service.createSession({ title: 'Session', defaultProfile: profile, ...options })
  }
}

function startTurn(
  service: SqliteSessionStore,
  session: { id: string },
  requestId = 'request-1',
  message: ChatMessage = userMessage
): ReturnType<SqliteSessionStore['startTurn']> {
  return service.startTurn({ sessionId: session.id, requestId, userMessage: message, profile })
}

function completeRun(service: SqliteSessionStore, run: { runId: string }): void {
  service.finishRun(run.runId, { status: 'completed', assistant: assistantMessage })
}

function failRun(
  service: SqliteSessionStore,
  run: { runId: string },
  failure: TurnFailure = { code: 'provider_error', message: 'Offline' }
): void {
  service.finishRun(run.runId, { status: 'failed', failure })
}

describe('SqliteSessionStore', () => {
  it('user retries a cited turn when a branch is hidden or deleted, then the original bounded source is only visible on its path', async () => {
    const { service, session } = await createSession()
    const sessionId = session.id
    const first = startTurn(service, session)
    completeRun(service, first)
    const head = service.listBranches(sessionId)[0].headNodeId
    if (!head) throw new Error('Missing fork point')
    const branch = service.branchSession(sessionId, head)
    const quote = 'Use the checked source.'
    const prompt: ChatMessage = {
      role: 'user',
      parts: [{ type: 'text', text: 'Before '.repeat(130) + quote + ' sk-' + 'x'.repeat(48) }]
    }
    const original = service.beginTurn({
      sessionId,
      requestId: 'branch',
      userMessage: prompt,
      profile
    })
    original.fail({ code: 'provider_error', message: 'Offline' })
    const retry = service.beginTurn({
      sessionId,
      requestId: 'retry',
      userMessage: prompt,
      profile,
      source: { kind: 'retry', runId: original.runId }
    })
    retry.complete(assistantMessage)
    const sourceEventSeq = retry.getSourceEventSeq?.()
    if (!sourceEventSeq) throw new Error('Expected user message event.')
    expect(original.getSourceEventSeq?.()).toBe(sourceEventSeq)
    const anchor = { sessionId, sourceEventSeq, sourceQuote: quote }
    const preview = service.getMemorySource(anchor, null)
    expect(preview).toMatchObject({ turnOrdinal: 2, quoteMatched: true, truncated: true })
    expect(preview?.excerpt).toContain(quote)
    expect(preview?.excerpt).not.toContain('x'.repeat(48))
    expect(preview?.excerpt.length).toBeLessThanOrEqual(640)
    expect(service.getMemorySource({ ...anchor, sourceEventSeq: 1 }, null)).toBeNull()
    service.switchBranch(sessionId, 'main')
    expect(service.getMemorySource(anchor, null)).toBeNull()
    service.switchBranch(sessionId, branch.id)
    service.deleteSession(sessionId)
    expect(service.getMemorySource(anchor, null)).toBeNull()
  })
  it('user reopens when a turn was interrupted, then an unapplied update never transfers to a retry', async () => {
    const { database, service, session } = await createSession()
    const request = { sessionId: session.id, requestId: 'draft', id: 'steer', text: 'Review tests' }
    const run = service.beginTurn({
      sessionId: session.id,
      requestId: request.requestId,
      userMessage,
      profile
    })
    const receipt = run.steering.receive(request)
    const reopened = new SqliteSessionStore({ database })
    expect(reopened.recoverInterruptedRuns()).toBe(1)
    expect(
      database.connection.prepare('SELECT status FROM runs WHERE id = ?').get(run.runId)
    ).toEqual({ status: 'interrupted' })
    expect(
      database.connection
        .prepare("SELECT * FROM session_nodes WHERE run_id = ? AND kind = 'run_failed'")
        .all(run.runId)
    ).toHaveLength(1)
    expect(reopened.listSteering(session.id)).toEqual([{ ...receipt, status: 'expired' }])
    const retry = reopened.beginTurn({
      sessionId: session.id,
      requestId: 'retry',
      userMessage,
      profile,
      source: { kind: 'retry', runId: run.runId }
    })
    expect(retry.replayMessages).toEqual([userMessage])
    expect(() => retry.steering.receive({ ...request, requestId: 'retry' })).toThrow(/already/)
  })

  it('user reorders messages when a move is stale, then saved edits and other queues stay intact', async () => {
    const { service, session } = await createSession()
    const sessionId = session.id
    const other = service.createSession({ title: 'Other', defaultProfile: profile })
    const first = { id: 'one', text: 'first prompt' }
    const second = { id: 'two', text: 'second prompt' }
    const third = { id: 'three', text: 'third prompt' }
    for (const item of [first, second, third]) {
      service.updateFollowUps({ sessionId, action: 'add', ...item })
      service.updateFollowUps({ sessionId: other.id, action: 'add', ...item })
    }
    const move = (firstId: string, secondId: string) =>
      service.updateFollowUps({ sessionId, action: 'swap', firstId, secondId })
    expect(() => move(first.id, third.id)).toThrow(/queue/i)
    const edited = { ...first, text: 'revised prompt' }
    service.updateFollowUps({ sessionId, action: 'edit', ...edited })
    expect(move(first.id, second.id)).toEqual([second, edited, third])
    expect(() => move(first.id, second.id)).toThrow(/queue/i)
    const run = service.startTurn({
      sessionId,
      requestId: 'follow-up:two',
      userMessage: secondPrompt,
      profile,
      source: { kind: 'queued', itemId: second.id }
    })
    expect(() => move(second.id, first.id)).toThrow(/queue/i)
    expect(service.loadSession(sessionId).followUps).toEqual([edited, third])
    expect(service.loadSession(other.id).followUps).toEqual([first, second, third])
    completeRun(service, run)
  })

  it('user queues follow-ups when a turn is busy, then only the current head can become a turn once', async () => {
    const { database, service, session } = await createSession()
    const sessionId = session.id
    const first = { id: crypto.randomUUID(), text: 'first prompt' }
    const second = { id: crypto.randomUUID(), text: 'second prompt' }
    const active = startTurn(service, session)
    const queueFirst = { sessionId, action: 'add' as const, ...first }
    service.updateFollowUps(queueFirst)
    service.updateFollowUps({ sessionId, action: 'add', ...second })
    expect(service.updateFollowUps(queueFirst)).toEqual([first, second])
    const send = (item: typeof first, message: ChatMessage) =>
      service.startTurn({
        sessionId,
        requestId: `follow-up:${item.id}`,
        userMessage: message,
        profile,
        source: { kind: 'queued', itemId: item.id }
      })
    expect(() => send(first, userMessage)).toThrow(/active run/)
    completeRun(service, active)
    const reopened = new SqliteSessionStore({ database })
    expect(reopened.loadSession(sessionId).followUps).toEqual([first, second])
    expect(() => send(second, secondPrompt)).toThrow(/queue/i)
    service.updateFollowUps({ sessionId, action: 'edit', id: first.id, text: 'changed' })
    expect(() => send(first, userMessage)).toThrow(/queue/i)
    service.updateFollowUps({ sessionId, action: 'remove', id: first.id })
    expect(() => send(first, userMessage)).toThrow(/queue/i)
    const sent = send(second, secondPrompt)
    expect(send(second, secondPrompt).runId).toBe(sent.runId)
    expect(reopened.updateFollowUps({ sessionId, action: 'add', ...second })).toEqual([])
    expect(reopened.loadSession(sessionId).messages).toEqual([
      userMessage,
      assistantMessage,
      secondPrompt
    ])
  })

  it('user sees the stream order preserved when the finalized reply embeds tool traces, then events do not duplicate it', async () => {
    const { service, session } = await createSession()
    const run = service.beginTurn({
      sessionId: session.id,
      requestId: 'request-1',
      userMessage,
      profile
    })
    run.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: 'Inspect the requested file first.' },
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Read',
            argumentsJson: '{"file_path":"package.json"}'
          }
        ]
      }
    })
    run.recordToolExecutionStarted({ index: 1, toolCallId: 'call-1', startedAt: 1 })
    run.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'call-1',
        toolName: 'Read',
        output: '{"name":"mico"}',
        isError: false
      },
      trace: {
        toolCallId: 'call-1',
        toolName: 'Read',
        input: { file_path: 'package.json' },
        isError: false,
        output: '{"name":"mico"}',
        startedAt: 1,
        finishedAt: 2
      }
    })
    run.complete({
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: 'Inspect the requested file first.' },
        {
          type: 'tool-trace',
          toolCallId: 'call-1',
          toolName: 'Read',
          input: { path: 'package.json' },
          state: 'output-available',
          output: 'Read 1 line.'
        },
        { type: 'text', text: 'Found the entry point.' },
        { type: 'text', text: 'first answer' }
      ]
    })

    expect(service.loadSession(session.id).messages).toEqual([
      userMessage,
      {
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: 'Inspect the requested file first.' },
          {
            type: 'tool-trace',
            toolCallId: 'call-1',
            toolName: 'Read',
            input: { path: 'package.json' },
            state: 'output-available',
            output: 'Read 1 line.'
          },
          { type: 'text', text: 'Found the entry point.' },
          { type: 'text', text: 'first answer' }
        ]
      }
    ])
  })

  it('user completes a retry when an earlier attempt settled tool work, then later turns replay settled steps and final reply', async () => {
    const { service, session } = await createSession()
    const first = service.beginTurn({
      sessionId: session.id,
      requestId: 'request-1',
      userMessage,
      profile
    })
    const assistant: Extract<ChatProviderMessage, { role: 'assistant' }> = {
      role: 'assistant',
      parts: [
        {
          type: 'reasoning',
          text: 'Inspect first.',
          providerMetadata: { anthropic: { signature: 'signature' } }
        },
        {
          type: 'tool-call',
          toolCallId: 'call-1',
          toolName: 'Read',
          argumentsJson: '{"file_path":"a.txt"}'
        }
      ]
    }
    first.recordModelStep({ index: 1, assistant })
    first.recordToolExecutionStarted({ index: 1, toolCallId: 'call-1', startedAt: 1 })
    first.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'call-1',
        toolName: 'Read',
        output: 'contents',
        isError: false
      },
      trace: {
        toolCallId: 'call-1',
        toolName: 'Read',
        input: { file_path: 'a.txt' },
        isError: false,
        output: 'contents',
        startedAt: 1,
        finishedAt: 2
      }
    })
    first.fail({ code: 'provider_error', message: 'Offline' })

    const retry = service.startTurn({
      sessionId: session.id,
      requestId: 'retry-1',
      userMessage,
      profile,
      source: { kind: 'retry', runId: first.runId }
    })
    expect(service.getReplayMessages(retry.runId)).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'first prompt' }] },
      assistant,
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'Read',
            output: 'contents',
            isError: false
          }
        ]
      }
    ])

    completeRun(service, retry)
    const next = startTurn(service, session, 'request-2')
    expect(service.getReplayMessages(next.runId)).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'first prompt' }] },
      assistant,
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'Read',
            output: 'contents',
            isError: false
          }
        ]
      },
      { role: 'assistant', parts: [{ type: 'text', text: 'first answer' }] },
      { role: 'user', parts: [{ type: 'text', text: 'first prompt' }] }
    ])
  })

  it('user keeps documents and reasoning when reloading and continuing, then the content stays intact', async () => {
    const { database, service, session } = await createSession()
    const attachedMessage: ChatMessage = {
      role: 'user',
      parts: [
        { type: 'text', text: 'Review this file.' },
        { type: 'reasoning', text: 'Private reasoning' },
        { type: 'document', name: 'index.ts', text: '  export {}\n' },
        { type: 'document', name: 'a&"b.ts', text: 'export {}' }
      ]
    }
    const expectedMessage = {
      role: 'user',
      parts: [
        { type: 'text', text: 'Review this file.' },
        { type: 'reasoning', text: 'Private reasoning' },
        { type: 'document', name: 'index.ts', text: '  export {}\n' },
        { type: 'document', name: 'a&"b.ts', text: 'export {}' }
      ]
    }
    const firstRun = startTurn(service, session, 'request-1', attachedMessage)
    failRun(service, firstRun, { code: 'provider_error', message: 'Offline' })

    const reloaded = new SqliteSessionStore({ database })
    expect(reloaded.loadSession(session.id).messages).toEqual([expectedMessage])
    expect(() =>
      reloaded.startTurn({
        profile,
        source: { kind: 'retry', runId: firstRun.runId },
        sessionId: session.id,
        requestId: 'wrong-document',
        userMessage: {
          ...attachedMessage,
          parts: [{ type: 'document', name: 'index.ts', text: 'different' }]
        }
      })
    ).toThrow(/different user message/)
    const retried = reloaded.startTurn({
      profile,
      source: { kind: 'retry', runId: firstRun.runId },
      sessionId: session.id,
      requestId: 'retry-1',
      userMessage: attachedMessage
    })
    expect(reloaded.getReplayMessages(retried.runId)).toEqual([
      {
        role: 'user',
        parts: [
          { type: 'text', text: 'Review this file.' },
          { type: 'text', text: '<document name="index.ts">\n  export {}\n\n</document>' },
          { type: 'text', text: '<document name="a&amp;&quot;b.ts">\nexport {}\n</document>' }
        ]
      }
    ])
    reloaded.finishRun(retried.runId, { status: 'completed', assistant: assistantMessage })
    const next = startTurn(reloaded, session, 'request-2')
    expect(reloaded.getReplayMessages(next.runId)).toEqual([
      {
        role: 'user',
        parts: [
          { type: 'text', text: 'Review this file.' },
          { type: 'text', text: '<document name="index.ts">\n  export {}\n\n</document>' },
          { type: 'text', text: '<document name="a&amp;&quot;b.ts">\nexport {}\n</document>' }
        ]
      },
      assistantMessage,
      userMessage
    ])
  })

  it.each([
    ['Grep', 'src/main.ts:1:marker'],
    ['Glob', 'src/main.ts']
  ])(
    'user reopens a chat when %s completed, then the search results remain visible',
    async (toolName, output) => {
      const { database, service, session } = await createSession()
      const run = service.beginTurn({
        sessionId: session.id,
        requestId: 'request-1',
        userMessage,
        profile
      })
      const input = { pattern: toolName === 'Grep' ? 'marker' : '**/*.ts' }
      run.recordModelStep({
        index: 1,
        assistant: {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'search-1',
              toolName,
              argumentsJson: JSON.stringify(input)
            }
          ]
        }
      })
      run.recordToolExecutionStarted({ index: 1, toolCallId: 'search-1', startedAt: 1_010 })
      run.recordToolExecutionSettled({
        index: 1,
        result: {
          type: 'tool-result',
          toolCallId: 'search-1',
          toolName,
          output,
          isError: false
        },
        trace: {
          toolCallId: 'search-1',
          toolName,
          input,
          isError: false,
          output,
          startedAt: 1_010,
          finishedAt: 1_020
        }
      })
      run.complete(assistantMessage)

      const reopened = new SqliteSessionStore({ database })
      expect(reopened.loadSession(session.id).messages.at(-1)?.parts[0]).toMatchObject({
        type: 'tool-trace',
        toolName,
        presentation: { type: 'search', content: output, isTruncated: false }
      })
    }
  )

  it('user sees completed tool traces when reloading a session, then they appear in the transcript', async () => {
    const { database, service, session } = await createSession()
    const run = service.beginTurn({
      sessionId: session.id,
      requestId: 'request-1',
      userMessage,
      profile
    })
    const input = { file_path: 'notes.md', content: 'private draft' }
    run.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Write',
            argumentsJson: JSON.stringify(input)
          }
        ]
      }
    })
    run.recordToolExecutionStarted({ index: 1, toolCallId: 'call-1', startedAt: 1_010 })
    run.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'call-1',
        toolName: 'Write',
        output: 'Successfully wrote notes.md.',
        isError: false
      },
      trace: {
        toolCallId: 'call-1',
        toolName: 'Write',
        input,
        isError: false,
        output: 'Successfully wrote notes.md.',
        startedAt: 1_010,
        finishedAt: 1_020
      }
    })
    run.complete(assistantMessage)

    const reloaded = new SqliteSessionStore({ database })
    expect(reloaded.loadSession(session.id).messages).toEqual([
      userMessage,
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-trace',
            toolCallId: 'call-1',
            toolName: 'Write',
            input: { path: 'notes.md' },
            presentation: {
              type: 'write',
              content: 'private draft',
              isTruncated: false,
              operation: 'unknown'
            },
            state: 'output-available',
            output: 'Wrote notes.md.'
          },
          { type: 'text', text: 'first answer' }
        ]
      }
    ])
  })

  it('user sees a truncated write preview when the recorded content exceeds the limit, then only the head is kept', async () => {
    const { service, session } = await createSession()
    const run = service.beginTurn({
      sessionId: session.id,
      requestId: 'request-1',
      userMessage,
      profile
    })
    const input = { file_path: 'notes.md', content: 'a'.repeat(64 * 1024 + 1) }
    run.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Write',
            argumentsJson: JSON.stringify(input)
          }
        ]
      }
    })
    run.recordToolExecutionStarted({ index: 1, toolCallId: 'call-1', startedAt: 1_010 })
    run.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'call-1',
        toolName: 'Write',
        output: 'Successfully wrote notes.md.',
        isError: false
      },
      trace: {
        toolCallId: 'call-1',
        toolName: 'Write',
        input,
        isError: false,
        output: 'Successfully wrote notes.md.',
        startedAt: 1_010,
        finishedAt: 1_020
      }
    })
    run.complete(assistantMessage)

    expect(service.loadSession(session.id).messages.at(-1)).toMatchObject({
      role: 'assistant',
      parts: [
        {
          type: 'tool-trace',
          toolCallId: 'call-1',
          presentation: {
            type: 'write',
            content: 'a'.repeat(64 * 1024),
            isTruncated: true
          }
        },
        { type: 'text', text: 'first answer' }
      ]
    })
  })

  it('user sees the project context preserved when loading a project, then projectId and cwd return', async () => {
    const { service, session } = await createSession({
      title: 'Project chat',
      projectId: 'project-1',
      cwd: '/projects/one'
    })

    expect(service.loadSession(session.id)).toMatchObject({
      projectId: 'project-1',
      cwd: '/projects/one'
    })
  })

  it('user sees no project scope when loading a legacy session, then projectId and cwd are null', async () => {
    const { service, session } = await createSession({ title: 'Legacy chat' })

    expect(service.loadSession(session.id)).toMatchObject({ projectId: null, cwd: null })
  })

  it('user sees the manual title kept when a generated title matches it, then the rename is skipped', async () => {
    const { service, session } = await createSession({ title: 'New chat' })

    service.renameSession(session.id, 'Manual title')

    expect(
      service.renameSessionIfCurrentTitle(session.id, 'New chat', 'Generated title')
    ).toBeNull()
    expect(service.loadSession(session.id).title).toBe('Manual title')
  })

  it('user gets a separate run when the same request ID repeats in another session, then identities stay scoped per session', async () => {
    const { service, session } = await createSession({ title: 'First' })
    const otherSession = service.createSession({ title: 'Second', defaultProfile: profile })
    const first = startTurn(service, session)

    const second = startTurn(service, otherSession)

    expect(second.runId).not.toBe(first.runId)
    expect(service.loadSession(otherSession.id).messages).toEqual([userMessage])
  })

  it('user sees replay rejected when a payload no longer matches its digest, then a digest error is thrown', async () => {
    const { database, service, session } = await createSession()
    const run = startTurn(service, session)
    database.connection
      .prepare('UPDATE turns SET user_message_digest = ? WHERE id = ?')
      .run('0'.repeat(64), run.turnId)

    expect(() => service.getReplayMessages(run.runId)).toThrow(/digest/i)
  })

  it('user cannot start a second run when one is active, then another session can still start', async () => {
    const { service, session: firstSession } = await createSession({ title: 'First' })
    const secondSession = service.createSession({ title: 'Second', defaultProfile: profile })
    startTurn(service, firstSession)

    expect(() => startTurn(service, firstSession, 'request-2')).toThrow(/active run/i)
    startTurn(service, secondSession, 'request-3')

    expect(service.loadSession(secondSession.id).messages).toEqual([userMessage])
  })

  it('user gets the original run when repeating a request ID, then no extra user message is recorded', async () => {
    const { service, session } = await createSession()
    const first = startTurn(service, session)
    const repeated = startTurn(service, session)

    expect(repeated).toEqual(first)
    expect(service.loadSession(session.id).messages).toEqual([
      { role: 'user', parts: userMessage.parts }
    ])
  })

  it('user gets a rejection when repeating a request ID with changed input, then the changes are refused', async () => {
    const { service, session } = await createSession()
    startTurn(service, session)

    expect(() =>
      startTurn(service, session, 'request-1', {
        role: 'user',
        parts: [{ type: 'text', text: 'different prompt' }]
      })
    ).toThrow(/different turn input/i)
    expect(() =>
      service.startTurn({
        sessionId: session.id,
        requestId: 'request-1',
        userMessage,
        profile: { ...profile, modelId: 'different-model' }
      })
    ).toThrow(/different turn input/i)
  })

  it('user gets the original context when re-sending a completed request ID, then the same run returns', async () => {
    const { service, session } = await createSession()
    const first = startTurn(service, session)
    completeRun(service, first)
    const second = startTurn(service, session, 'request-2', secondPrompt)
    completeRun(service, second)

    expect(service.getReplayMessages(first.runId)).toEqual([userMessage])
    expect(startTurn(service, session)).toEqual(first)
  })

  it('user gets one model_request_started event when notified twice, then duplicates are ignored', async () => {
    const { database, service, session } = await createSession()
    const run = startTurn(service, session)

    service.markRequestStarted(run.runId)
    service.markRequestStarted(run.runId)

    expect(
      database.connection
        .prepare("SELECT * FROM session_nodes WHERE run_id = ? AND kind = 'model_request_started'")
        .all(run.runId)
    ).toHaveLength(1)
    expect(
      database.connection
        .prepare('SELECT request_started_at FROM runs WHERE id = ?')
        .pluck()
        .get(run.runId)
    ).not.toBeNull()
  })

  it('user gets one terminal event per run when finishRun repeats, then messages build without duplicates', async () => {
    const { database, service, session } = await createSession()
    const completed = startTurn(service, session)
    completeRun(service, completed)
    completeRun(service, completed)
    const failed = startTurn(service, session, 'request-2', secondPrompt)
    failRun(service, failed)
    failRun(service, failed)

    expect(service.loadSession(session.id).messages).toEqual([
      userMessage,
      assistantMessage,
      {
        role: 'user',
        parts: [{ type: 'text', text: 'second prompt' }]
      }
    ])
    expect(
      database.connection
        .prepare("SELECT * FROM session_nodes WHERE run_id = ? AND kind = 'run_completed'")
        .all(completed.runId)
    ).toHaveLength(1)
    expect(
      database.connection
        .prepare("SELECT * FROM session_nodes WHERE run_id = ? AND kind = 'run_failed'")
        .all(failed.runId)
    ).toHaveLength(1)
  })

  it('user gets the session removed when deleting a completed session, then its turns and events go too', async () => {
    const { database, service, session } = await createSession()
    const run = startTurn(service, session)
    completeRun(service, run)

    service.deleteSession(session.id)

    expect(service.listSessions()).toEqual([])
    expect(() => service.loadSession(session.id)).toThrow('Session does not exist.')
    expect(database.connection.prepare('SELECT * FROM runs').all()).toEqual([])
    expect(database.connection.prepare('SELECT * FROM session_nodes').all()).toEqual([])
    expect(database.connection.prepare('SELECT * FROM turns').all()).toEqual([])
    expect(database.connection.prepare('SELECT * FROM blobs').all()).toEqual([])
  })

  it('user cannot delete a session when a run is active, then the deletion is refused', async () => {
    const { service, session } = await createSession()
    startTurn(service, session)

    expect(() => service.deleteSession(session.id)).toThrow('Session has an active run.')
    expect(service.listSessions()).toHaveLength(1)
  })

  it('user streams invalid usage when a step finishes, then the runner rejects without persisting an event', async () => {
    const { database, service, session } = await createSession()
    const run = service.beginTurn({
      sessionId: session.id,
      requestId: 'first',
      userMessage,
      profile
    })
    const provider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async () =>
        (async function* () {
          yield { type: 'text-delta' as const, id: 'answer', delta: 'done' }
          yield providerFinish({ reason: 'stop', usage: { inputTokens: Number.NaN } })
        })()
    }
    await expect(
      runModelLoop({
        provider,
        messages: run.replayMessages,
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        emit: () => undefined,
        journal: {
          recordModelStep: run.recordModelStep,
          recordToolExecutionStarted: run.recordToolExecutionStarted,
          recordToolExecutionSettled: run.recordToolExecutionSettled
        }
      })
    ).rejects.toThrow(/inputTokens/)
    expect(
      database.connection.prepare('SELECT * FROM model_steps WHERE run_id = ?').all(run.runId)
    ).toEqual([])
  })

  it('user streams cacheWriteTokens when a step finishes, then valid counts persist and invalid counts are rejected', async () => {
    const { database, service, session } = await createSession()
    const run = service.beginTurn({
      sessionId: session.id,
      requestId: 'cache-write-tokens',
      userMessage,
      profile
    })

    run.recordModelStep({
      index: 1,
      assistant: { role: 'assistant', parts: [{ type: 'text', text: 'cached' }] },
      usage: { inputTokens: 12, outputTokens: 4, cacheWriteTokens: 80, totalTokens: 16 }
    })

    expect(() =>
      run.recordModelStep({
        index: 2,
        assistant: { role: 'assistant', parts: [{ type: 'text', text: 'invalid' }] },
        usage: { inputTokens: 12, cacheWriteTokens: -1 }
      })
    ).toThrow(/cacheWriteTokens/)

    const stepRows = database.connection
      .prepare(
        `SELECT step_index, input_tokens, output_tokens, cache_write_tokens, total_tokens
         FROM model_steps
         WHERE run_id = ?
         ORDER BY session_sequence`
      )
      .all(run.runId)
    expect(stepRows).toEqual([
      {
        step_index: 1,
        input_tokens: 12,
        output_tokens: 4,
        cache_write_tokens: 80,
        total_tokens: 16
      }
    ])
  })

  it('user keeps the aborted prompt when no assistant text came, then the next turn includes only it', async () => {
    const { service, session } = await createSession()
    const cancelled = startTurn(service, session)
    service.finishRun(cancelled.runId, { status: 'cancelled' })

    const nextMessage: ChatMessage = {
      role: 'user',
      parts: [{ type: 'text', text: 'second prompt' }]
    }
    const next = startTurn(service, session, 'request-2', nextMessage)

    expect(service.loadSession(session.id).messages).toEqual([userMessage, nextMessage])
    expect(service.getReplayMessages(next.runId)).toEqual([userMessage, nextMessage])
  })

  it('user retries when a run fails, then the attempt keeps the original turn', async () => {
    const { database, service, session } = await createSession()
    const failed = startTurn(service, session)
    failRun(service, failed)

    const retried = service.startTurn({
      profile,
      source: { kind: 'retry', runId: failed.runId },
      sessionId: session.id,
      requestId: 'request-2',
      userMessage
    })

    expect(
      database.connection.prepare('SELECT attempt, turn_id FROM runs ORDER BY attempt').all()
    ).toEqual([
      { attempt: 1, turn_id: failed.turnId },
      { attempt: 2, turn_id: failed.turnId }
    ])
    expect(
      database.connection
        .prepare("SELECT * FROM session_nodes WHERE kind = 'user_message_recorded'")
        .all()
    ).toHaveLength(1)
    expect(retried.turnId).toBe(failed.turnId)
    expect(service.getReplayMessages(retried.runId)).toEqual([userMessage])
    completeRun(service, retried)
    expect(service.loadSession(session.id).messages).toEqual([userMessage, assistantMessage])
  })

  it('user gets the original retry when repeating a retry request ID, then changed input is rejected', async () => {
    const { database, service, session } = await createSession()
    const failed = startTurn(service, session)
    failRun(service, failed)
    const request = {
      profile,
      source: { kind: 'retry' as const, runId: failed.runId },
      sessionId: session.id,
      requestId: 'request-2',
      userMessage
    }
    const retried = service.startTurn(request)

    expect(service.startTurn(request)).toEqual(retried)
    expect(() =>
      service.startTurn({
        ...request,
        userMessage: { role: 'user', parts: [{ type: 'text', text: 'different prompt' }] }
      })
    ).toThrow(/different user message/i)
    expect(database.connection.prepare('SELECT id FROM runs').all()).toHaveLength(2)
  })

  it('user cannot retry an earlier failure when a later turn completed, then stale recovery is rejected', async () => {
    const { service, session } = await createSession()
    const failed = startTurn(service, session)
    failRun(service, failed)
    const later = startTurn(service, session, 'later', secondPrompt)
    completeRun(service, later)
    expect(() =>
      service.startTurn({
        sessionId: session.id,
        requestId: 'stale',
        userMessage,
        profile,
        source: { kind: 'retry', runId: failed.runId }
      })
    ).toThrow(/latest/)
    expect(service.loadSession(session.id).recovery).toBeNull()
  })

  it('user replays multi-step tool turns when settlements arrive out of order, then duplicates are idempotent and conflicts fail', async () => {
    const { service, session } = await createSession()
    const run = service.beginTurn({
      sessionId: session.id,
      requestId: 'journal-multi-step',
      userMessage,
      profile
    })
    const stepOne = {
      index: 1,
      assistant: {
        role: 'assistant' as const,
        parts: [
          {
            type: 'tool-call' as const,
            toolCallId: 'call-1',
            toolName: 'Read',
            argumentsJson: '{}'
          },
          {
            type: 'tool-call' as const,
            toolCallId: 'call-2',
            toolName: 'Read',
            argumentsJson: '{}'
          }
        ]
      }
    }
    const callOneStart = { index: 1, toolCallId: 'call-1', startedAt: 100 }
    const callTwoStart = { index: 1, toolCallId: 'call-2', startedAt: 101 }
    const callOneSettled = {
      index: 1,
      result: {
        type: 'tool-result' as const,
        toolCallId: 'call-1',
        toolName: 'Read',
        output: 'first-file',
        isError: false
      },
      trace: {
        toolCallId: 'call-1',
        toolName: 'Read',
        input: { file_path: 'a.ts' },
        output: 'first-file',
        isError: false,
        startedAt: 100,
        finishedAt: 120
      }
    }
    const callTwoSettled = {
      index: 1,
      result: {
        type: 'tool-result' as const,
        toolCallId: 'call-2',
        toolName: 'Read',
        output: 'second-file',
        isError: false
      },
      trace: {
        toolCallId: 'call-2',
        toolName: 'Read',
        input: { file_path: 'b.ts' },
        output: 'second-file',
        isError: false,
        startedAt: 101,
        finishedAt: 110
      }
    }

    run.recordModelStep(stepOne)
    run.recordModelStep(stepOne)
    expect(() =>
      run.recordModelStep({
        index: 1,
        assistant: { role: 'assistant', parts: [{ type: 'text', text: 'different' }] }
      })
    ).toThrow('Tool journal identity already has different content.')

    expect(() =>
      run.recordToolExecutionStarted({ index: 1, toolCallId: 'unknown-call', startedAt: 99 })
    ).toThrow('Tool execution has no accepted call.')

    run.recordToolExecutionStarted(callOneStart)
    run.recordToolExecutionStarted(callOneStart)
    expect(() => run.recordToolExecutionStarted({ ...callOneStart, startedAt: 999 })).toThrow(
      'Tool journal identity already has different content.'
    )

    run.recordToolExecutionStarted(callTwoStart)
    // Settle call-2 before call-1 to verify replay preserves submission order.
    run.recordToolExecutionSettled(callTwoSettled)
    run.recordToolExecutionSettled(callOneSettled)
    run.recordToolExecutionSettled(callOneSettled)
    expect(() =>
      run.recordToolExecutionSettled({
        ...callOneSettled,
        result: { ...callOneSettled.result, output: 'mutated' },
        trace: { ...callOneSettled.trace, output: 'mutated' }
      })
    ).toThrow('Tool journal identity already has different content.')

    run.steering.receive({
      sessionId: session.id,
      requestId: 'journal-multi-step',
      id: 'steer-1',
      text: 'Also check tests'
    })
    run.steering.apply(['steer-1'])
    run.recordModelStep({
      index: 2,
      assistant: { role: 'assistant', parts: [{ type: 'text', text: 'Checked both files.' }] }
    })
    run.complete({ role: 'assistant', parts: [{ type: 'text', text: 'Checked both files.' }] })

    const next = startTurn(service, session, 'follow-up-after-journal', secondPrompt)
    expect(service.getReplayMessages(next.runId)).toEqual([
      userMessage,
      stepOne.assistant,
      { role: 'tool', parts: [callOneSettled.result, callTwoSettled.result] },
      { role: 'user', parts: [{ type: 'text', text: 'Also check tests' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Checked both files.' }] },
      secondPrompt
    ])
  })

  it('user inspects recovery when a tool outcome is missing or tampered, then retry blocks or fails digest check', async () => {
    const { service, session } = await createSession()
    const run = service.beginTurn({
      sessionId: session.id,
      requestId: 'unknown-tool-check',
      userMessage,
      profile
    })
    run.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'Bash', argumentsJson: '{}' }]
      }
    })
    run.recordToolExecutionStarted({ index: 1, toolCallId: 'call-1', startedAt: 100 })
    run.fail({ code: 'provider_error', message: 'Interrupted' })

    expect(service.loadSession(session.id).recovery).toMatchObject({
      runId: run.runId,
      canRetry: false,
      blockedReason: expect.stringMatching(/outcome is unknown/i)
    })

    // Settled tool allows recovery, unless its persisted digest was tampered with.
    const {
      database: cleanDb,
      service: cleanService,
      session: cleanSession
    } = await createSession()
    const settledRun = cleanService.beginTurn({
      sessionId: cleanSession.id,
      requestId: 'settled-tool-check',
      userMessage,
      profile
    })
    settledRun.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'Read', argumentsJson: '{}' }]
      }
    })
    settledRun.recordToolExecutionStarted({ index: 1, toolCallId: 'call-1', startedAt: 100 })
    settledRun.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'call-1',
        toolName: 'Read',
        output: 'ok',
        isError: false
      },
      trace: {
        toolCallId: 'call-1',
        toolName: 'Read',
        input: { file_path: 'a.ts' },
        output: 'ok',
        isError: false,
        startedAt: 100,
        finishedAt: 105
      }
    })
    settledRun.fail({ code: 'provider_error', message: 'Offline' })

    expect(cleanService.loadSession(cleanSession.id).recovery).toMatchObject({
      runId: settledRun.runId,
      canRetry: true
    })

    cleanDb.connection
      .prepare("UPDATE tool_ledger SET is_error = 1 WHERE run_id = ? AND tool_call_id = 'call-1'")
      .run(settledRun.runId)

    expect(() => cleanService.loadSession(cleanSession.id)).toThrow(/digest/i)
  })

  it('user cannot delete a session when pre-turn work is active, then deletion succeeds once idle', async () => {
    const busySessions = new Set<string>()
    const { runtime: service } = await createSessionStore({
      assertSessionIdle: (sessionId) => {
        if (busySessions.has(sessionId)) throw new Error('Session is busy preparing a turn.')
      }
    })
    const session = service.createSession({ title: 'Session', defaultProfile: profile })

    busySessions.add(session.id)
    expect(() => service.deleteSession(session.id)).toThrow('Session is busy preparing a turn.')
    expect(service.listSessions()).toHaveLength(1)

    busySessions.delete(session.id)
    service.deleteSession(session.id)
    expect(service.listSessions()).toEqual([])
  })

  it('user switches branches when tools spill results, then previews and searches follow the visible runs', async () => {
    const { service, session } = await createSession()
    const backing = service.getObservationBackingStore(session.id)
    const spill = (text: string, toolName = 'Read'): string => {
      const handle = computeArtifactHandle(text)
      backing.put(handle, text, { toolName })
      return handle
    }
    const first = startTurn(service, session)
    const shared = spill('shared ancestor output')
    completeRun(service, first)
    const head = service.listBranches(session.id)[0].headNodeId
    if (!head) throw new Error('Expected a completed branch head.')
    const child = service.branchSession(session.id, head, { name: 'research' })
    const second = startTurn(service, session, 'child')
    const privateHandle = spill('private branch marker')
    const repeated = spill('identical payload', 'Bash')
    expect(backing.get(privateHandle)).toBe('private branch marker')
    expect(backing.get(shared)).toBe('shared ancestor output')
    completeRun(service, second)
    service.switchBranch(session.id, 'main')

    expect(backing.has(privateHandle)).toBe(false)
    expect(backing.get(privateHandle)).toBeUndefined()
    expect(backing.readLines(privateHandle, 1, 1)).toBeUndefined()
    expect(backing.searchRegex(privateHandle, 'marker')).toBeUndefined()
    expect(backing.search('marker')).toEqual([])
    expect(backing.search('marker', { handle: privateHandle })).toEqual([])
    expect(backing.pinHandles(new Set([privateHandle]), 'checkpoint')).toBe(0)
    expect(service.readArtifactPreview({ sessionId: session.id, handle: privateHandle })).toBeNull()
    expect(backing.has(repeated)).toBe(false)
    const third = startTurn(service, session, 'main-again')
    expect(() => backing.put(privateHandle, 'different content')).toThrow(/different content/)
    expect(backing.has(privateHandle)).toBe(false)
    const later = spill('parent after fork marker')
    spill('identical payload', 'Grep')
    completeRun(service, third)
    expect(backing.search('marker', { limit: 1 })).toMatchObject([{ handle: later }])
    expect(backing.search('identical')).toMatchObject([{ handle: repeated, toolName: 'Grep' }])
    service.switchBranch(session.id, child.id)
    expect(backing.get(later)).toBeUndefined()
    expect(backing.search('identical')).toMatchObject([{ handle: repeated, toolName: 'Bash' }])
    expect(backing.search('marker')).toMatchObject([{ handle: privateHandle }])
    expect(service.readArtifactPreview({ sessionId: session.id, handle: shared })?.text).toBe(
      'shared ancestor output'
    )
  })

  it('user settles a large tool output when recording steps, then CAS stores it once and FTS5 survives restart', async () => {
    const directory = await createTemporaryWorkspace('mico-cas-dedup-')
    const { database, runtime: service } = await createSessionStore({ directory })
    const session = service.createSession({ title: 'CAS Session', defaultProfile: profile })
    const largeOutput = [
      ...Array.from({ length: 80 }, (_, index) => `row-${index + 1}: repeated diagnostic payload`),
      'row-81: UNIQUE_SENTINEL_TOKEN_9871 found in module',
      ...Array.from({ length: 80 }, (_, index) => `row-${index + 82}: repeated trailing payload`)
    ].join('\n')
    const expectedHandle = computeArtifactHandle(largeOutput)

    const run = service.beginTurn({
      sessionId: session.id,
      requestId: 'cas-turn',
      userMessage,
      profile
    })
    const toolStepAssistant: Extract<ChatProviderMessage, { role: 'assistant' }> = {
      role: 'assistant',
      parts: [
        {
          type: 'tool-call',
          toolCallId: 'call-large',
          toolName: 'Read',
          argumentsJson: '{"file_path":"big.log"}'
        }
      ]
    }
    const toolResult = {
      type: 'tool-result' as const,
      toolCallId: 'call-large',
      toolName: 'Read',
      output: largeOutput,
      isError: false
    }
    run.recordModelStep({ index: 1, assistant: toolStepAssistant })
    run.recordToolExecutionStarted({ index: 1, toolCallId: 'call-large', startedAt: 10 })
    run.recordToolExecutionSettled({
      index: 1,
      result: toolResult,
      trace: {
        toolCallId: 'call-large',
        toolName: 'Read',
        input: { file_path: 'big.log' },
        output: largeOutput,
        isError: false,
        startedAt: 10,
        finishedAt: 20
      }
    })
    run.complete(assistantMessage)

    // The ledger, artifact and untruncated Read presentation share one blob.
    const stored = database.connection
      .prepare(
        `SELECT a.handle, b.compression, b.raw_bytes, b.ref_count,
                t.trace_meta_json AS trace, l.trace_meta_json AS ledger
         FROM tool_ledger l
         JOIN tool_traces t USING (session_id, run_id, step_index, tool_call_id)
         JOIN artifact_handles a ON a.session_id = l.session_id AND a.handle = l.result_handle
         JOIN blobs b ON b.digest = l.result_blob_digest AND b.digest = a.blob_digest
                     AND b.digest = t.presentation_blob_digest
         WHERE l.run_id = ? AND l.step_index = 1 AND l.tool_call_id = ?`
      )
      .all(run.runId, toolResult.toolCallId)
    expect(stored).toMatchObject([
      {
        handle: expectedHandle,
        compression: 'gzip',
        raw_bytes: Buffer.byteLength(largeOutput, 'utf8'),
        ref_count: 3
      }
    ])
    expect(JSON.stringify(stored)).not.toContain('UNIQUE_SENTINEL_TOKEN_9871')

    // Reopen database from disk and verify replay, transcript, and observation backing store.
    database.close()
    const reopenedDb = await openSessionDatabase(directory)
    const reopened = new SqliteSessionStore({ database: reopenedDb })

    const next = reopened.beginTurn({
      sessionId: session.id,
      requestId: 'cas-turn-2',
      userMessage: secondPrompt,
      profile
    })
    expect(next.replayMessages).toContainEqual({ role: 'tool', parts: [toolResult] })
    next.complete(assistantMessage)

    const backing = reopened.getObservationBackingStore(session.id)
    expect(backing.has(expectedHandle)).toBe(true)
    expect(backing.get(expectedHandle)).toBe(largeOutput)
    expect(backing.search('UNIQUE_SENTINEL_TOKEN_9871')[0]).toMatchObject({
      handle: expectedHandle,
      toolName: 'Read'
    })
  })

  it('user starts compaction across store instances when a lease expires, then durable fencing blocks stale commits and releases', async () => {
    let clock = 10_000
    const { database } = await createSessionStore()
    const storeA = new SqliteSessionStore({
      database,
      now: () => clock,
      ownerId: 'process-a',
      compactionLeaseTtlMs: 1_000
    })
    const storeB = new SqliteSessionStore({
      database,
      now: () => clock,
      ownerId: 'process-b',
      compactionLeaseTtlMs: 1_000
    })
    const session = storeA.createSession({ title: 'Leased', defaultProfile: profile })
    const run = startTurn(storeA, session)
    completeRun(storeA, run)
    const source = storeA.getCompactionSource(session.id)
    if (!source) throw new Error('Expected compaction source.')

    storeA.beginCompaction(session.id)
    const leaseA = storeA.getActiveLease(session.id, 'compaction')
    expect(leaseA?.ownerId).toBe('process-a')

    // Another store instance sees the durable lease and blocks competing compaction, sends, and deletes.
    expect(() => storeB.beginCompaction(session.id)).toThrow(
      'A summary is already running for this session.'
    )
    expect(() => startTurn(storeB, session, 'blocked-send')).toThrow(/summary is running/i)
    expect(() => storeB.deleteSession(session.id)).toThrow('A summary is running for this session.')

    // Advance past lease TTL so storeB acquires a strictly higher fencing epoch.
    clock = 11_500
    storeB.beginCompaction(session.id)
    const leaseB = storeB.getActiveLease(session.id, 'compaction')
    expect(leaseB?.ownerId).toBe('process-b')
    expect(leaseB?.leaseEpoch).toBeGreaterThan(leaseA?.leaseEpoch ?? 0)

    // Stale storeA is fenced from accepting a checkpoint or releasing storeB's lease.
    expect(() =>
      storeA.acceptContextCheckpoint({
        sessionId: session.id,
        summary: 'Stale summary.',
        coverage: { throughSequence: source.throughSequence },
        sourceDigest: source.sourceDigest
      })
    ).toThrow(/fenced/i)
    storeA.endCompaction(session.id)
    expect(storeB.getActiveLease(session.id, 'compaction')?.ownerId).toBe('process-b')

    // Current owner storeB commits and releases cleanly.
    const accepted = storeB.acceptContextCheckpoint({
      sessionId: session.id,
      summary: 'Fresh summary.',
      coverage: { throughSequence: source.throughSequence },
      sourceDigest: source.sourceDigest
    })
    expect(accepted.checkpointEventId).toBeTruthy()
    storeB.endCompaction(session.id)
    expect(storeB.getActiveLease(session.id, 'compaction')).toBeNull()
  })

  it('user resolves interrupted calls out of order when recovering, then retry waits for both and replays in call order', async () => {
    const { service, session } = await createSession()
    const run = service.beginTurn({
      sessionId: session.id,
      requestId: 'reconcile-flow',
      userMessage,
      profile
    })
    const assistant: Extract<ChatProviderMessage, { role: 'assistant' }> = {
      role: 'assistant',
      parts: [
        {
          type: 'tool-call',
          toolCallId: 'call-read',
          toolName: 'Read',
          argumentsJson: '{"file_path":"report.txt"}'
        },
        {
          type: 'tool-call',
          toolCallId: 'call-bash',
          toolName: 'Bash',
          argumentsJson: '{"command":"npm test"}'
        }
      ]
    }
    run.recordModelStep({ index: 1, assistant })
    run.recordToolExecutionStarted({ index: 1, toolCallId: 'call-read', startedAt: 99 })
    run.recordToolExecutionStarted({ index: 1, toolCallId: 'call-bash', startedAt: 100 })
    expect(service.recoverInterruptedRuns()).toBe(1)

    expect(service.loadSession(session.id).recovery).toMatchObject({
      runId: run.runId,
      canRetry: false,
      blockedReason: expect.stringMatching(/outcome is unknown/i)
    })

    // Explicitly reconcile the unknown execution as completed with verified output.
    const reconciled = service.reconcileToolExecution({
      sessionId: session.id,
      runId: run.runId,
      stepIndex: 1,
      toolCallId: 'call-bash',
      outcome: 'completed',
      output: 'All 42 tests passed.',
      note: 'User confirmed test output in terminal',
      actor: 'user'
    })
    expect(reconciled).toMatchObject({
      state: 'reconciled_completed',
      isError: false,
      reconcileNote: 'User confirmed test output in terminal',
      reconciledBy: 'user'
    })

    expect(() => service.getRetryProfile(session.id, run.runId)).toThrow(/outcome is unknown/i)
    service.reconcileToolExecution({
      sessionId: session.id,
      runId: run.runId,
      stepIndex: 1,
      toolCallId: 'call-read',
      outcome: 'not_executed',
      note: 'Report was never read.'
    })

    expect(service.loadSession(session.id).recovery).toMatchObject({
      runId: run.runId,
      canRetry: true
    })
    const retry = service.beginTurn({
      sessionId: session.id,
      requestId: 'reconcile-retry',
      userMessage,
      profile,
      source: { kind: 'retry', runId: run.runId }
    })
    expect(retry.replayMessages).toEqual([
      userMessage,
      assistant,
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call-read',
            toolName: 'Read',
            output: 'Report was never read.',
            isError: true
          },
          {
            type: 'tool-result',
            toolCallId: 'call-bash',
            toolName: 'Bash',
            output: 'All 42 tests passed.',
            isError: false
          }
        ]
      }
    ])
  })

  it('user branches a session and records constraints and folds when compacting and restarting, then branch heads and overlays persist cleanly', async () => {
    const directory = await createTemporaryWorkspace('mico-branch-constraints-')
    const { database, runtime: service } = await createSessionStore({ directory })
    const session = service.createSession({ title: 'Branching', defaultProfile: profile })

    const first = startTurn(service, session, 'turn-1')
    completeRun(service, first)
    const c1 = service.recordConstraint({
      sessionId: session.id,
      kind: 'user_constraint',
      scope: 'repo',
      content: 'Never modify vendored tools/',
      priority: 200
    })
    const c2 = service.recordConstraint({
      sessionId: session.id,
      kind: 'style_rule',
      content: 'Prefer strict zod schemas',
      priority: 100
    })
    expect(service.listConstraints(session.id).map((item) => item.id)).toEqual([c1.id, c2.id])

    // Supersede c2 and record a context fold before compaction.
    const c2Next = service.supersedeConstraint(session.id, c2.id, {
      content: 'Prefer strict zod schemas with zero casts'
    })
    const fold = service.recordContextFold({
      sessionId: session.id,
      runId: first.runId,
      startSequence: 1,
      endSequence: 3,
      summary: 'Folded exploratory discovery reads.',
      retainedHandles: ['aaaaaaaaaaaaaaaaaaaaaaaa'],
      estimatedSavedTokens: 1_250
    })

    // Compact turn 1 — quarantined constraints and folds remain intact.
    const source = service.getCompactionSource(session.id)
    if (!source) throw new Error('Expected compaction source.')
    service.acceptContextCheckpoint({
      sessionId: session.id,
      summary: 'Checkpoint summary.',
      coverage: { throughSequence: source.throughSequence },
      sourceDigest: source.sourceDigest
    })

    // Fork a new branch from the final node of turn 1.
    // SAFETY: fixed SELECT returns the latest session_node id for turn 1.
    const forkNode = database.connection
      .prepare(
        'SELECT id FROM session_nodes WHERE session_id = ? ORDER BY session_sequence DESC LIMIT 1'
      )
      .get(session.id) as { id: string }
    const branch = service.branchSession(session.id, forkNode.id, { name: 'experiment' })
    expect(branch).toMatchObject({
      parentBranchId: 'main',
      forkNodeId: forkNode.id,
      headNodeId: forkNode.id,
      name: 'experiment'
    })

    // New turn on 'experiment' advances experiment head while 'main' stays at forkNode.
    const inherited = service.loadSession(session.id).messages
    const inheritedReplay = service.previewTurn({
      sessionId: session.id,
      requestId: 'check',
      userMessage: secondPrompt
    }).replayMessages
    const second = startTurn(service, session, 'turn-2', secondPrompt)
    completeRun(service, second)
    expect(service.loadSession(session.id).messages.length).toBeGreaterThan(inherited.length)
    const branchesAfterTurn = service.listBranches(session.id)
    const mainBranch = branchesAfterTurn.find((item) => item.id === 'main')
    const expBranch = branchesAfterTurn.find((item) => item.id === branch.id)
    expect(mainBranch?.headNodeId).toBe(forkNode.id)
    expect(expBranch?.headNodeId).not.toBe(forkNode.id)

    // Forked branch inherited active constraints independently; revoking on experiment leaves main intact.
    const expConstraints = service.listConstraints(session.id)
    expect(expConstraints.map((item) => item.content)).toEqual([
      'Never modify vendored tools/',
      'Prefer strict zod schemas with zero casts'
    ])
    expect(service.revokeConstraint(session.id, expConstraints[0].id)).toBe(true)
    expect(service.listConstraints(session.id, { branchId: 'main' })).toHaveLength(2)
    expect(service.listConstraints(session.id, { branchId: branch.id })).toHaveLength(1)

    // Switch back to main, reopen DB from disk, and verify constraints & folds persisted cleanly.
    service.switchBranch(session.id, 'main')
    expect(service.loadSession(session.id).messages).toEqual(inherited)
    expect(
      service.previewTurn({ sessionId: session.id, requestId: 'check', userMessage: secondPrompt })
        .replayMessages
    ).toEqual(inheritedReplay)
    expect(service.getCompactionSource(session.id)?.throughSequence).toBe(source.throughSequence)
    database.close()
    const reopenedDb = await openSessionDatabase(directory)
    const reopened = new SqliteSessionStore({ database: reopenedDb })

    expect(reopened.listConstraints(session.id).map((item) => item.content)).toEqual([
      'Never modify vendored tools/',
      'Prefer strict zod schemas with zero casts'
    ])
    expect(reopened.listConstraints(session.id, { includeInactive: true })).toHaveLength(3)
    expect(reopened.listContextFolds(session.id)).toEqual([
      expect.objectContaining({
        id: fold.id,
        summary: 'Folded exploratory discovery reads.',
        retainedHandles: ['aaaaaaaaaaaaaaaaaaaaaaaa'],
        estimatedSavedTokens: 1_250,
        status: 'active'
      })
    ])
    expect(reopened.revertContextFold(session.id, fold.id)).toBe(true)
    expect(reopened.listContextFolds(session.id)).toEqual([])
    expect(c2Next.status).toBe('active')
  })

  it('user branches a session when a structured Task DAG exists, then forked branch inherits an independent copy of nodes and edges', async () => {
    const directory = await createTemporaryWorkspace('mico-branch-task-dag-')
    const { database, runtime: service } = await createSessionStore({ directory })
    const session = service.createSession({ title: 'DAG Branching', defaultProfile: profile })

    const first = startTurn(service, session, 'dag-turn-1')
    completeRun(service, first)

    const mainStore = service.getTaskGraphStore(session.id)
    const seeded = await mainStore.update({
      expectedGraphRevision: 0,
      upsertNodes: [
        {
          nodeId: 'n1',
          title: 'Design schema',
          status: 'verified',
          role: 'planner',
          assignedRunId: 'run-plan-1',
          isolationMode: 'shared-readonly',
          evidenceReceiptId: 'rcpt-1'
        },
        {
          nodeId: 'n2',
          title: 'Implement store',
          status: 'pending',
          dependsOn: ['n1'],
          role: 'coder',
          isolationMode: 'worktree'
        }
      ]
    })
    expect(seeded.ok).toBe(true)

    // SAFETY: fixed SELECT returns the latest session_node id for turn 1.
    const forkNode = database.connection
      .prepare(
        'SELECT id FROM session_nodes WHERE session_id = ? ORDER BY session_sequence DESC LIMIT 1'
      )
      .get(session.id) as { id: string }
    const branch = service.branchSession(session.id, forkNode.id, {
      name: 'alt-plan',
      activate: true
    })

    // Forked branch inherits nodes, edges, and orchestration metadata independently.
    const forkedStore = service.getTaskGraphStore(session.id)
    const forkedBefore = await forkedStore.read()
    expect(forkedBefore.nodes.map((node) => node.nodeId)).toEqual(['n1', 'n2'])
    expect(forkedBefore.nodes.find((node) => node.nodeId === 'n1')).toMatchObject({
      role: 'planner',
      assignedRunId: 'run-plan-1',
      isolationMode: 'shared-readonly'
    })
    expect(forkedBefore.nodes.find((node) => node.nodeId === 'n2')).toMatchObject({
      dependsOn: ['n1'],
      role: 'coder',
      isolationMode: 'worktree'
    })

    const updatedFork = await forkedStore.update({
      expectedGraphRevision: forkedBefore.graphRevision,
      upsertNodes: [{ nodeId: 'n3', title: 'Add benchmark', status: 'pending', dependsOn: ['n2'] }]
    })
    expect(updatedFork.ok).toBe(true)

    // Mutating alt-plan leaves main untouched.
    expect(service.taskGraph.read(session.id, 'main').nodes.map((node) => node.nodeId)).toEqual([
      'n1',
      'n2'
    ])
    expect(service.taskGraph.read(session.id, branch.id).nodes.map((node) => node.nodeId)).toEqual([
      'n1',
      'n2',
      'n3'
    ])
  })

  async function startApprovedRead(ttlMs: number) {
    const directory = await createTemporaryWorkspace('mico-approved-read-')
    const { toolCallId, toolName, input, startedAt, finishedAt } = TOOL_CALL_FIXTURE.trace
    let now = startedAt
    const { database, runtime } = await createSessionStore({ directory, now: () => now })
    const { id: sessionId } = runtime.createSession({ title: 'Read', defaultProfile: profile })
    const run = runtime.beginTurn({
      sessionId,
      requestId: 'read',
      userMessage,
      profile
    })
    run.recordModelStep({ index: 1, assistant: TOOL_CALL_FIXTURE.assistant })
    const call = { sessionId, runId: run.runId, toolCallId, toolName, reason: 'Review this file.' }
    const approval = runtime.durableApprovals.hibernatePending({
      ...call,
      ownerId: 'window',
      args: input,
      cwd: '/workspace',
      ttlMs
    })
    const { approvalId } = approval
    runtime.durableApprovals.decide(approvalId, 'window', { decision: 'approved' })
    runtime.recordAuthorizationDecision({
      ...call,
      argsSha256: approval.argsSha256,
      decision: 'user_approved'
    })
    run.recordToolExecutionStarted({ index: 1, toolCallId, startedAt })
    now = finishedAt
    return { database, directory, sessionId, run, approvalId }
  }

  it('user restarts when a tool settled at approval expiry, then its result replays without an authorization witness', async () => {
    const { database, directory, sessionId, run, approvalId } = await startApprovedRead(1)
    run.recordToolExecutionSettled(TOOL_CALL_FIXTURE.settlement)
    run.recordToolExecutionSettled(TOOL_CALL_FIXTURE.settlement)
    database.close()

    const { runtime } = await createSessionStore({ directory })
    runtime.recoverInterruptedRuns()
    expect(runtime.durableApprovals.get(approvalId)).toMatchObject({
      status: 'expired',
      ownerId: null,
      dischargedAt: null,
      witnessDigest: null
    })
    expect(runtime.authorizationLedger.listDecisions(sessionId)).toMatchObject([
      { decision: 'user_approved', dischargedAt: null, witnessDigest: null }
    ])
    expect(runtime.loadSession(sessionId).messages.at(-1)?.parts).toMatchObject([
      { type: 'tool-trace', toolCallId: 'read' }
    ])
    const retry = runtime.beginTurn({
      sessionId,
      requestId: 'retry',
      userMessage,
      profile,
      source: { kind: 'retry', runId: run.runId }
    })
    expect(retry.replayMessages).toEqual([
      userMessage,
      TOOL_CALL_FIXTURE.assistant,
      { role: 'tool', parts: [TOOL_CALL_FIXTURE.result] }
    ])
  })

  it.each([
    {
      failure: 'expiry',
      ttlMs: 1,
      update: "status ON durable_approvals WHEN NEW.status = 'expired'"
    },
    { failure: 'ledger', ttlMs: 2, update: 'witness_digest ON authorization_decisions' }
  ])(
    'user restarts when the $failure write fails, then the unsettled call needs review and neither witness survives',
    async ({ ttlMs, update }) => {
      const { database, directory, sessionId, run, approvalId } = await startApprovedRead(ttlMs)
      database.connection.exec(`CREATE TEMP TRIGGER fail_settlement BEFORE UPDATE OF ${update}
      BEGIN SELECT RAISE(ABORT, 'settlement write failed'); END;`)
      expect(() => run.recordToolExecutionSettled(TOOL_CALL_FIXTURE.settlement)).toThrow(
        'settlement write failed'
      )
      database.close()

      const { runtime } = await createSessionStore({ directory })
      runtime.recoverInterruptedRuns()
      expect(runtime.durableApprovals.get(approvalId)).toMatchObject({
        status: 'approved',
        dischargedAt: null,
        witnessDigest: null
      })
      expect(runtime.authorizationLedger.listDecisions(sessionId)).toMatchObject([
        { dischargedAt: null, witnessDigest: null }
      ])
      expect(runtime.durableApprovals.listInterruptedReminders(sessionId)).toEqual([])
      expect(runtime.toolRecovery({ action: 'review', sessionId }).next).toMatchObject({
        runId: run.runId,
        toolCallId: 'read',
        remaining: 1
      })
      expect(() => runtime.getRetryProfile(sessionId, run.runId)).toThrow(/outcome is unknown/i)
    }
  )

  it('user settles tool executions when authorization decisions exist, then authorized calls discharge deterministically and denied stay blank', async () => {
    const { service, session } = await createSession()
    const run = service.beginTurn({
      sessionId: session.id,
      requestId: 'auth-discharge-turn',
      userMessage,
      profile
    })
    run.recordModelStep({
      index: 1,
      assistant: {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'tc-ok',
            toolName: 'Bash',
            argumentsJson: '{"command":"echo ok"}'
          },
          {
            type: 'tool-call',
            toolCallId: 'tc-denied',
            toolName: 'Bash',
            argumentsJson: '{"command":"echo denied"}'
          },
          {
            type: 'tool-call',
            toolCallId: 'tc-mod-blocked',
            toolName: 'Write',
            argumentsJson: '{"file_path":"a.txt","content":"hi"}'
          }
        ]
      }
    })

    service.recordAuthorizationDecision({
      sessionId: session.id,
      runId: run.runId,
      toolCallId: 'tc-ok',
      toolName: 'Bash',
      argsSha256: '1'.repeat(64),
      decision: 'user_approved',
      reason: 'Approved echo.'
    })
    service.recordAuthorizationDecision({
      sessionId: session.id,
      runId: run.runId,
      toolCallId: 'tc-denied',
      toolName: 'Bash',
      argsSha256: '2'.repeat(64),
      decision: 'user_denied',
      reason: 'Denied echo.'
    })
    service.recordAuthorizationDecision({
      sessionId: session.id,
      runId: run.runId,
      toolCallId: 'tc-mod-blocked',
      toolName: 'Write',
      argsSha256: '3'.repeat(64),
      decision: 'user_modified',
      reason: 'User modified write.'
    })

    // Mirror an approved durable approval for both tc-ok and tc-mod-blocked.
    const okDurable = service.durableApprovals.hibernatePending({
      sessionId: session.id,
      runId: run.runId,
      toolCallId: 'tc-ok',
      toolName: 'Bash',
      args: { command: 'echo ok' },
      cwd: '/workspace',
      reason: 'Approve',
      ownerId: 'window-1'
    })
    service.durableApprovals.decide(okDurable.approvalId, 'window-1', { decision: 'approved' })

    const blockedDurable = service.durableApprovals.hibernatePending({
      sessionId: session.id,
      runId: run.runId,
      toolCallId: 'tc-mod-blocked',
      toolName: 'Write',
      args: { file_path: 'a.txt', content: 'hi' },
      cwd: '/workspace',
      reason: 'Approve',
      ownerId: 'window-1'
    })
    service.durableApprovals.decide(blockedDurable.approvalId, 'window-1', { decision: 'approved' })

    const okSettlement = {
      index: 1,
      result: {
        type: 'tool-result' as const,
        toolCallId: 'tc-ok',
        toolName: 'Bash',
        output: 'ok\n',
        isError: false
      },
      trace: {
        toolCallId: 'tc-ok',
        toolName: 'Bash',
        input: { command: 'echo ok' },
        output: 'ok\n',
        isError: false,
        startedAt: 1000,
        finishedAt: 1050,
        durationMs: 50
      }
    }
    run.recordToolExecutionStarted({ index: 1, toolCallId: 'tc-ok', startedAt: 1000 })
    run.recordToolExecutionSettled(okSettlement)
    // Replaying identical settlement must remain idempotent.
    run.recordToolExecutionSettled(okSettlement)

    run.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'tc-denied',
        toolName: 'Bash',
        output: 'Permission denied.',
        isError: true
      },
      trace: {
        toolCallId: 'tc-denied',
        toolName: 'Bash',
        input: { command: 'echo denied' },
        output: 'Permission denied.',
        isError: true,
        errorKind: 'denied',
        startedAt: 1100,
        finishedAt: 1105,
        durationMs: 5
      }
    })

    run.recordToolExecutionSettled({
      index: 1,
      result: {
        type: 'tool-result',
        toolCallId: 'tc-mod-blocked',
        toolName: 'Write',
        output: 'Blocked by beforeToolCall.',
        isError: true
      },
      trace: {
        toolCallId: 'tc-mod-blocked',
        toolName: 'Write',
        input: { file_path: 'a.txt', content: 'hi' },
        output: 'Blocked by beforeToolCall.',
        isError: true,
        errorKind: 'blocked',
        startedAt: 1200,
        finishedAt: 1205,
        durationMs: 5
      }
    })

    const decisions = service.authorizationLedger.listDecisions(session.id)
    const okDecision = decisions.find((entry) => entry.toolCallId === 'tc-ok')
    const deniedDecision = decisions.find((entry) => entry.toolCallId === 'tc-denied')
    const modBlockedDecision = decisions.find((entry) => entry.toolCallId === 'tc-mod-blocked')

    expect(okDecision?.dischargedAt).toBe(1050)
    expect(okDecision?.witnessDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(deniedDecision?.dischargedAt).toBeNull()
    expect(deniedDecision?.witnessDigest).toBeNull()
    expect(modBlockedDecision?.dischargedAt).toBeNull()
    expect(modBlockedDecision?.witnessDigest).toBeNull()

    expect(service.durableApprovals.get(okDurable.approvalId)).toMatchObject({
      status: 'discharged',
      witnessDigest: okDecision?.witnessDigest
    })
    expect(service.durableApprovals.get(blockedDurable.approvalId)).toMatchObject({
      status: 'cancelled',
      witnessDigest: null
    })
    expect(service.authorizationLedger.verifyChain(session.id)).toEqual({ valid: true, count: 3 })
  })

  it('user starts turns and retries when recording retained intents, then verbatim turns survive compaction without duplicate entries', async () => {
    const { service, session } = await createSession()
    const firstMessage = {
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'Refactor storage only; never touch renderer files.' }]
    }

    const firstRequest = {
      sessionId: session.id,
      requestId: 'retained-turn-1',
      userMessage: firstMessage,
      profile
    }
    const firstAttempt = service.beginTurn({ ...firstRequest })
    expect(service.startTurn(firstRequest).runId).toBe(firstAttempt.runId)
    expect(() => service.beginTurn({ ...firstRequest })).toThrow(/already used/i)
    firstAttempt.fail({ code: 'provider_error', message: 'Transient outage.' })

    // Retrying the failed turn must also not duplicate the original user intent.
    const retryAttempt = service.beginTurn({
      sessionId: session.id,
      requestId: 'retained-turn-1-retry',
      userMessage: firstMessage,
      profile,
      source: { kind: 'retry', runId: firstAttempt.runId }
    })
    retryAttempt.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Completed storage refactor.' }]
    })

    const source = service.getCompactionSource(session.id)
    expect(source).not.toBeNull()
    if (source !== null) {
      service.acceptContextCheckpoint({
        sessionId: session.id,
        summary: 'Summary dropping early restrictions.',
        coverage: { throughSequence: source.throughSequence },
        sourceDigest: source.sourceDigest,
        trigger: 'manual'
      })
    }

    const secondTurn = service.beginTurn({
      sessionId: session.id,
      requestId: 'retained-turn-2',
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Now verify the database migrations.' }]
      },
      profile
    })
    secondTurn.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Verified.' }]
    })

    const retained = service.retainedIntents.list(session.id)
    expect(retained.integrityValid).toBe(true)
    expect(retained.truncated).toBe(false)
    expect(retained.totalCount).toBe(2)
    expect(
      retained.entries.map((entry) => ({
        seq: entry.seq,
        kind: entry.kind,
        content: entry.content
      }))
    ).toEqual([
      {
        seq: 1,
        kind: 'user_message',
        content: 'Refactor storage only; never touch renderer files.'
      },
      {
        seq: 2,
        kind: 'user_message',
        content: 'Now verify the database migrations.'
      }
    ])
  })

  it('user records classifier and policy authorization decisions when auditing calls, then decisionSource and rationale attribute cleanly', async () => {
    const { service, session } = await createSession()

    service.recordAuthorizationDecision({
      sessionId: session.id,
      toolCallId: 'tc-cls-allow',
      toolName: 'Edit',
      argsSha256: '1'.repeat(64),
      decision: 'auto_approved',
      reason: 'classifier: Scoped workspace edit matches user goal.'
    })
    service.recordAuthorizationDecision({
      sessionId: session.id,
      toolCallId: 'tc-cls-deny',
      toolName: 'Bash',
      argsSha256: '2'.repeat(64),
      decision: 'policy_blocked',
      reason: 'classifier: Violates explicit user restriction on deployments.'
    })
    service.recordAuthorizationDecision({
      sessionId: session.id,
      toolCallId: 'tc-usr-allow',
      toolName: 'Write',
      argsSha256: '3'.repeat(64),
      decision: 'user_approved',
      reason: 'User approved file write.'
    })
    service.recordAuthorizationDecision({
      sessionId: session.id,
      toolCallId: 'tc-pol-allow',
      toolName: 'Read',
      argsSha256: '4'.repeat(64),
      decision: 'auto_approved',
      reason: 'Auto-approved Read by active permission policy.'
    })

    const decisions = service.authorizationLedger.listDecisions(session.id)
    expect(
      decisions.map((entry) => ({
        toolCallId: entry.toolCallId,
        actor: entry.actor,
        decisionSource: entry.decisionSource,
        rationale: entry.rationale
      }))
    ).toEqual([
      {
        toolCallId: 'tc-cls-allow',
        actor: 'classifier',
        decisionSource: 'classifier',
        rationale: 'Scoped workspace edit matches user goal.'
      },
      {
        toolCallId: 'tc-cls-deny',
        actor: 'classifier',
        decisionSource: 'classifier',
        rationale: 'Violates explicit user restriction on deployments.'
      },
      {
        toolCallId: 'tc-usr-allow',
        actor: 'user',
        decisionSource: 'user',
        rationale: null
      },
      {
        toolCallId: 'tc-pol-allow',
        actor: 'policy',
        decisionSource: 'policy',
        rationale: null
      }
    ])
    expect(service.authorizationLedger.verifyChain(session.id)).toEqual({ valid: true, count: 4 })
  })

  it('user checks session counts when creating and deleting sessions, then countSessions reflects exact stored total', async () => {
    const { service } = await createService()
    expect(service.countSessions()).toBe(0)

    const first = service.createSession({ title: 'First', defaultProfile: profile })
    const second = service.createSession({ title: 'Second', defaultProfile: profile })
    expect(service.countSessions()).toBe(2)

    service.deleteSession(first.id)
    expect(service.countSessions()).toBe(1)

    service.deleteSession(second.id)
    expect(service.countSessions()).toBe(0)
  })
})
