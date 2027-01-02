import { createHash } from 'node:crypto'
import { CasBlobStore } from '@main/data/sessions/cas-blobs'
import { SessionDatabase } from '@main/data/sessions/database'
import {
  type ChatProvider,
  type ProviderStreamChunk,
  type ProviderStreamPart,
  providerFinish
} from '@mico/ai-providers'
import { CodingAgent } from '@mico/coding-agent'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createModels,
  createSessionStore,
  createTemporaryWorkspace,
  openSessionDatabase,
  removeTemporaryPaths,
  streamFrom,
  TEST_PROFILE,
  textReply
} from './__tests__/test-helpers'
import { ToolApprovals } from './governance/approvals'
import { SqliteSessionStore } from './store/sqlite-session-store'

const configuration = {
  provider: 'ollama' as const,
  baseUrl: 'http://localhost:11434',
  modelId: 'qwen3:8b'
}

const userMessage = {
  role: 'user' as const,
  parts: [{ type: 'text' as const, text: 'Inspect the failing test' }]
}
const assistantMessage = {
  role: 'assistant' as const,
  parts: [{ type: 'text' as const, text: 'First answer.' }]
}

afterEach(removeTemporaryPaths)

function textDelta(delta: string): ProviderStreamChunk {
  return { type: 'text-delta', id: 'text-1', delta }
}

function createProvider(stream: ChatProvider['stream']): ChatProvider {
  return { getModelCapabilities: () => Promise.resolve(null), stream }
}

/** Streams whose acquisition the test controls, so cancellation can race the request. */
function deferredStream() {
  const deferred = Promise.withResolvers<ProviderStreamPart[]>()
  const stream: ChatProvider['stream'] = async () => streamFrom(await deferred.promise)
  return { stream, resolve: deferred.resolve }
}

type Harness = {
  database: SessionDatabase
  runtime: SqliteSessionStore
  session: ReturnType<SqliteSessionStore['createSession']>
  compactor: CodingAgent
}

async function createHarness(options: { stream?: ChatProvider['stream'] } = {}): Promise<Harness> {
  const { database, runtime } = await createSessionStore()
  const session = runtime.createSession({ title: 'Session', defaultProfile: TEST_PROFILE })
  const stream: ChatProvider['stream'] = async (input) => {
    const delegate = options.stream ?? (() => textReply('Summary.'))
    return delegate(input)
  }
  const compactor = await createCompactor({ runtime, stream })
  return {
    database,
    runtime,
    session,
    compactor
  }
}

async function createCompactor({
  runtime,
  stream
}: {
  runtime: SqliteSessionStore
  stream: ChatProvider['stream']
}): Promise<CodingAgent> {
  const models = await createModels(() => createProvider(stream), configuration)
  return new CodingAgent({
    runtime,
    models,
    requestApproval: new ToolApprovals().request
  })
}

function beginTurn(
  runtime: SqliteSessionStore,
  sessionId: string,
  requestId: string
): ReturnType<SqliteSessionStore['beginTurn']> {
  return runtime.beginTurn({
    sessionId,
    requestId,
    userMessage,
    profile: TEST_PROFILE
  })
}

function completeTurn(runtime: SqliteSessionStore, sessionId: string, requestId: string): void {
  beginTurn(runtime, sessionId, requestId).complete(assistantMessage)
}

function completeToolTurn(runtime: SqliteSessionStore, sessionId: string, output: string): void {
  const handle = beginTurn(runtime, sessionId, 'large-result')
  handle.recordModelStep({
    index: 1,
    assistant: {
      role: 'assistant',
      parts: [{ type: 'tool-call', toolCallId: 'read', toolName: 'Read', argumentsJson: '{}' }]
    }
  })
  handle.recordToolExecutionStarted({ index: 1, toolCallId: 'read', startedAt: 1 })
  handle.recordToolExecutionSettled({
    index: 1,
    result: {
      type: 'tool-result',
      toolCallId: 'read',
      toolName: 'Read',
      output,
      isError: false
    },
    trace: {
      toolCallId: 'read',
      toolName: 'Read',
      input: {},
      output,
      isError: false,
      startedAt: 1,
      finishedAt: 2
    }
  })
  handle.recordModelStep({ index: 2, assistant: assistantMessage })
  handle.complete(assistantMessage)
}

type CheckpointPayload = {
  trigger: 'manual'
  summary: string
  coverage: { throughSequence: number }
  sourceDigest: string
}

type NoticePayload = {
  reason: string
  message: string
  coverage: { throughSequence: number }
  sourceDigest: string
}

function checkpoints(database: SessionDatabase, sessionId: string): CheckpointPayload[] {
  const blobs = new CasBlobStore(database.connection)
  const rows = database.connection
    .prepare<
      [string],
      {
        trigger: 'manual'
        summary_blob_digest: string
        through_sequence: number
        source_digest: string
      }
    >(
      `SELECT trigger, summary_blob_digest, through_sequence, source_digest
       FROM context_checkpoints
       WHERE session_id = ?
       ORDER BY session_sequence`
    )
    .all(sessionId)
  return rows.map((row) => ({
    trigger: row.trigger,
    summary: blobs.getText(row.summary_blob_digest) ?? '',
    coverage: { throughSequence: row.through_sequence },
    sourceDigest: row.source_digest
  }))
}

function notices(database: SessionDatabase, sessionId: string): NoticePayload[] {
  const rows = database.connection
    .prepare<
      [string],
      {
        reason: string
        message: string
        through_sequence: number
        source_digest: string
      }
    >(
      `SELECT reason, message, through_sequence, source_digest
       FROM compaction_notices
       WHERE session_id = ?
       ORDER BY session_sequence`
    )
    .all(sessionId)
  return rows.map((row) => ({
    reason: row.reason,
    message: row.message,
    coverage: { throughSequence: row.through_sequence },
    sourceDigest: row.source_digest
  }))
}

describe('Desktop compaction integration', () => {
  it('user summarizes when turns are completed, then the accepted checkpoint pins the covered boundary', async () => {
    const { database, runtime, session, compactor } = await createHarness()
    completeTurn(runtime, session.id, 'first')
    completeTurn(runtime, session.id, 'second')

    const outcome = await compactor.compact(session.id)

    expect(outcome.status).toBe('accepted')
    if (outcome.status !== 'accepted') throw new Error('Expected an accepted outcome.')
    expect(checkpoints(database, session.id)).toEqual([
      {
        trigger: 'manual',
        summary: 'Summary.',
        coverage: { throughSequence: expect.any(Number) },
        sourceDigest: expect.any(String)
      }
    ])
    expect(notices(database, session.id)).toEqual([])
    beginTurn(runtime, session.id, 'after-summary')
    // SAFETY: the fixed SELECT returns the schema-owned checkpoint pin.
    const pinnedTurn = database.connection
      .prepare(
        'SELECT checkpoint_event_id FROM turns WHERE session_id = ? ORDER BY ordinal DESC LIMIT 1'
      )
      .get(session.id) as { checkpoint_event_id: string | null }
    expect(pinnedTurn.checkpoint_event_id).toBe(outcome.checkpointEventId)
  })

  it('user changes covered history when a summary runs, then the stale summary is discarded with a durable notice', async () => {
    const { database, runtime, session } = await createHarness()
    completeTurn(runtime, session.id, 'first')
    const { stream, resolve } = deferredStream()
    const deferredCompactor = await createCompactor({ runtime, stream })

    const pending = deferredCompactor.compact(session.id)
    const payload = JSON.stringify({
      message: { ...assistantMessage, parts: [{ type: 'text', text: 'Changed answer.' }] }
    })
    database.connection
      .prepare(
        "UPDATE session_nodes SET payload_digest = ? WHERE session_id = ? AND kind = 'assistant_output_finalized'"
      )
      .run(createHash('sha256').update(payload).digest('hex'), session.id)
    resolve([textDelta('Summary.'), providerFinish({ reason: 'stop' })])

    const outcome = await pending

    expect(outcome.status).toBe('failed')
    if (outcome.status !== 'failed') throw new Error('Expected a failed outcome.')
    expect(outcome.message).toMatch(/changed/i)
    expect(notices(database, session.id)[0]?.reason).toBe('source_changed')
    expect(checkpoints(database, session.id)).toEqual([])
  })

  it('user summarizes when a chat run is active, then compaction respects the active-run gate', async () => {
    const { runtime, session, compactor } = await createHarness()
    completeTurn(runtime, session.id, 'first')
    const running = beginTurn(runtime, session.id, 'second')

    await expect(compactor.compact(session.id)).rejects.toThrow(/active run/i)

    running.complete(assistantMessage)
    await expect(compactor.compact(session.id)).resolves.toEqual({
      status: 'accepted',
      checkpointEventId: expect.any(String)
    })
  })

  it('user deletes a session when its summary runs, then deletion is refused until the summary settles', async () => {
    const { runtime, session } = await createHarness()
    completeTurn(runtime, session.id, 'first')
    const { stream, resolve } = deferredStream()
    const compactor = await createCompactor({ runtime, stream })

    const pending = compactor.compact(session.id)
    expect(() => runtime.deleteSession(session.id)).toThrow(/summary/i)
    expect(() => beginTurn(runtime, session.id, 'blocked-send')).toThrow(/summary/i)

    resolve([textDelta('Summary.'), providerFinish({ reason: 'stop' })])
    await pending
    expect(() => runtime.deleteSession(session.id)).not.toThrow()
  })

  it('user reopens when a summary was accepted, then its checkpoint replays and raw messages remain', async () => {
    const directory = await createTemporaryWorkspace('mico-summary-restart-')
    const { database, runtime } = await createSessionStore({ directory })
    const session = runtime.createSession({ title: 'Session', defaultProfile: TEST_PROFILE })
    completeTurn(runtime, session.id, 'first')
    const covered = runtime.getCompactionSource(session.id)
    completeToolTurn(runtime, session.id, 'Recent tool evidence.')
    const tail = runtime.getCompactionSource(session.id)?.messages.slice(2) ?? []
    const transcript = runtime.loadSession(session.id).messages
    const compactor = await createCompactor({
      runtime,
      stream: async (input) => {
        expect(JSON.stringify(input.messages)).not.toContain('Recent tool evidence.')
        return textReply('Accepted summary.')
      }
    })
    await expect(compactor.compact(session.id)).resolves.toMatchObject({ status: 'accepted' })
    expect(checkpoints(database, session.id)[0].coverage.throughSequence).toBe(
      covered?.throughSequence
    )
    database.close()
    const reopened = await openSessionDatabase(directory)
    const restarted = new SqliteSessionStore({ database: reopened })
    expect(restarted.loadSession(session.id).messages).toEqual(transcript)
    expect(beginTurn(restarted, session.id, 'next').replayMessages).toEqual([
      {
        role: 'user',
        parts: [{ type: 'text', text: expect.stringContaining('Accepted summary.') }]
      },
      ...tail,
      userMessage
    ])
  })

  it('user quits when a summary runs, then disposal drains the cancellation notice before the database closes', async () => {
    const directory = await createTemporaryWorkspace('mico-compactor-shutdown-')
    const { database, runtime } = await createSessionStore({ directory })
    const session = runtime.createSession({ title: 'Session', defaultProfile: TEST_PROFILE })
    completeTurn(runtime, session.id, 'first')
    const { stream, resolve } = deferredStream()
    const compactor = await createCompactor({ runtime, stream })

    const pending = compactor.compact(session.id)
    compactor.dispose()
    resolve([textDelta('Summary.'), providerFinish({ reason: 'stop' })])

    await compactor.drain()
    await expect(pending).resolves.toEqual({ status: 'cancelled' })
    expect(notices(database, session.id)).toHaveLength(1)

    database.close()
    const reopened = await openSessionDatabase(directory)
    expect(notices(reopened, session.id)).toHaveLength(1)
  })

  it('user changes provider settings when a summary runs, then unchanged session history receives a profile notice', async () => {
    const { database, runtime, session } = await createHarness()
    completeTurn(runtime, session.id, 'first')
    const deferred = deferredStream()
    const models = await createModels(() => createProvider(deferred.stream), configuration)
    const compactor = new CodingAgent({
      runtime,
      models,
      requestApproval: new ToolApprovals().request
    })
    const capturedProfile = runtime.getDefaultProfile(session.id)
    const pending = compactor.compact(session.id)
    await models.saveLibrary({
      ...models.getLibrary(),
      configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11435', enabled: true }]
    })
    deferred.resolve([textDelta('Summary.'), providerFinish({ reason: 'stop' })])
    await expect(pending).resolves.toMatchObject({
      status: 'failed',
      message: expect.stringMatching(/provider configuration changed/i)
    })
    expect(runtime.getDefaultProfile(session.id)).toEqual(capturedProfile)
    expect(notices(database, session.id)[0]?.reason).toBe('profile_changed')
    expect(checkpoints(database, session.id)).toEqual([])
  })

  it('user retries after a notice write fails when storage recovers, then the session accepts another turn and summary', async () => {
    const { database, runtime, session } = await createHarness()
    completeTurn(runtime, session.id, 'first')
    database.connection.exec(`CREATE TRIGGER reject_compaction_notices BEFORE INSERT ON compaction_notices
      BEGIN SELECT RAISE(FAIL, 'notice persistence failed'); END;`)
    const compactor = await createCompactor({
      runtime,
      stream: async () => streamFrom([providerFinish({ reason: 'length' })])
    })

    await expect(compactor.compact(session.id)).rejects.toThrow('notice persistence failed')
    completeTurn(runtime, session.id, 'after-failure')
    database.connection.exec('DROP TRIGGER reject_compaction_notices')
    await expect(compactor.compact(session.id)).resolves.toMatchObject({ status: 'failed' })

    expect(notices(database, session.id)).toEqual([expect.objectContaining({ reason: 'rejected' })])
    expect(checkpoints(database, session.id)).toEqual([])
    await expect(compactor.drain()).rejects.toThrow(AggregateError)
  })

  it('user loses database access when a rejection notice is written, then the storage failure propagates', async () => {
    const { database, runtime, session } = await createHarness()
    completeTurn(runtime, session.id, 'first')
    const { stream, resolve } = deferredStream()
    const compactor = await createCompactor({ runtime, stream })

    const pending = compactor.compact(session.id)
    database.close()
    resolve([textDelta('Partial.'), providerFinish({ reason: 'length' })])

    await expect(pending).rejects.toThrow(/database/i)
    await expect(compactor.compact(session.id)).rejects.toThrow(/database/i)
  })
})
