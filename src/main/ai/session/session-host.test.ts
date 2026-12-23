import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChatProvider, ChatProviderStreamInput, ProviderStreamPart } from '@mico/ai-providers'
import {
  createFauxChatProvider,
  fauxResponse,
  fauxToolCall,
  providerFinish
} from '@mico/ai-providers'
import {
  ToolPermissionDataSchema,
  TurnStreamEventSchema,
  type TurnStartRequest,
  type TurnStreamEvent
} from '@mico/coding-agent/contracts'
import { AgentSettingsSchema } from '@shared/ipc/schemas/agent-settings'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionHost } from './index'
import { SqliteSessionStore } from './sqlite-session-store'
import {
  createModels,
  createSessionStore,
  createTemporaryWorkspace,
  isTitleStream,
  removeTemporaryPaths
} from './test-helpers'

async function* response(text: string): AsyncIterable<ProviderStreamPart> {
  yield { type: 'text-delta', id: 'answer', delta: text }
  yield providerFinish({ reason: 'stop', usage: { inputTokens: 10, outputTokens: 2 } })
}

function runTurn(sessionHost: SessionHost, request: TurnStartRequest): Promise<TurnStreamEvent[]> {
  return new Promise((resolve) => {
    const events: TurnStreamEvent[] = []
    sessionHost.agent.startTurn({ ownerId: 'window', request }, (event) => {
      events.push(event)
      if (event.type === 'finish' || event.type === 'error' || event.type === 'cancelled')
        resolve(events)
    })
  })
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

function isSummaryStream(input: ChatProviderStreamInput): boolean {
  const first = input.messages[0]?.parts[0]
  if (
    input.messages[0]?.role === 'system' &&
    first?.type === 'text' &&
    first.text.includes('conversation summary generator')
  )
    return true
  const last = input.messages.at(-1)
  const lastPart = last?.parts[0]
  return (
    last?.role === 'user' &&
    lastPart?.type === 'text' &&
    lastPart.text.startsWith('Compaction checkpoint request — respond with text ONLY.')
  )
}

function userMessage(text: string): TurnStartRequest['userMessage'] {
  return { role: 'user', parts: [{ type: 'text', text }] }
}

interface InputBudgetScenario {
  budget: number | false
  outcome: 'error' | 'finish'
  calls: number
}

describe('SessionHost', () => {
  afterEach(removeTemporaryPaths)

  it('user restricts tools when continuing a chat, then read-only prevents edits and no tools removes all calls', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-access-')
    const file = join(cwd, 'notes.txt')
    await writeFile(file, 'Original')
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('Ready'),
        fauxResponse([fauxToolCall('Write', { file_path: 'notes.txt', content: 'Changed' })]),
        fauxResponse('Editing is unavailable.'),
        fauxResponse('Text only')
      ]
    })
    const models = await createModels(() => provider)
    const { database } = await createSessionStore()
    let settings = AgentSettingsSchema.parse({})
    const host = new SessionHost({
      database,
      models,
      agentSettings: () => settings,
      getTitleOptions: () => ({ enabled: false, instructions: '' }),
      mcp: {
        snapshot: () => [
          {
            serverId: '35aea656-2afc-454c-aa98-bf7a4426aeab',
            serverName: 'Notes',
            target: 'https://example.com',
            name: 'list',
            description: 'List notes.',
            inputSchema: { type: 'object' },
            call: async () => 'Notes'
          }
        ]
      }
    })
    const { id: sessionId } = host.sessions.createSession({
      title: 'Notes',
      defaultProfile: null,
      projectId: 'notes',
      cwd
    })
    try {
      for (const toolAccess of ['default', 'read-only', 'none'] as const) {
        settings = { ...settings, toolAccess }
        const events = await runTurn(host, {
          sessionId,
          requestId: toolAccess,
          permissionMode: 'acceptEdits',
          userMessage: userMessage('Review notes')
        })
        expect(events.at(-1)?.type).toBe('finish')
      }
      const { requests } = provider.getState()
      expect(requests[0].tools?.map((tool) => tool.name)).toContain('CallMcpTool')
      expect(requests[1].tools?.map((tool) => tool.name).sort()).toEqual(['Glob', 'Grep', 'Read'])
      expect(await readFile(file, 'utf8')).toBe('Original')
      expect(requests.at(-1)?.tools).toBeUndefined()
    } finally {
      await host.agent.drain()
    }
  })

  it('user steers when approval is pending, then the correction follows both results exactly once', async () => {
    const cwd = await createTemporaryWorkspace('mico-steer-')
    await writeFile(join(cwd, 'notes.txt'), 'Initial notes')
    await writeFile(join(cwd, 'AGENTS.md'), 'Preserve original spelling.')
    const requests: ChatProviderStreamInput[] = []
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        if (isTitleStream(input)) return response('Notes')
        requests.push(input)
        if (requests.length === 2 || requests.length === 3) throw new Error('Unavailable')
        if (requests.length > 1) return response('Revised')
        return (async function* (): AsyncIterable<ProviderStreamPart> {
          yield {
            type: 'tool-input-available',
            toolName: 'Read',
            toolCallId: 'read',
            input: { file_path: 'notes.txt' }
          }
          yield {
            type: 'tool-input-available',
            toolName: 'Write',
            toolCallId: 'save',
            input: { file_path: 'copy.txt', content: 'Notes' }
          }
          yield providerFinish({ reason: 'tool-calls' })
        })()
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = new SessionHost({ database, models })
    const sessionId = sessionHost.sessions.createSession({
      title: 'Read',
      defaultProfile: null,
      projectId: 'p',
      cwd
    }).id
    const requestId = 'read-and-write'
    const ownerId = 'window'
    const approval = deferred<string>()
    const done = deferred<void>()
    const events: TurnStreamEvent[] = []
    const request = { sessionId, requestId, id: 'one', text: 'Only review the file.' }
    sessionHost.agent.startTurn(
      { ownerId, request: { sessionId, requestId, userMessage: userMessage('Copy notes') } },
      (event) => {
        events.push(event)
        if (event.type === 'chunk' && event.chunk.type === 'data-tool-permission') {
          const data = ToolPermissionDataSchema.parse(event.chunk.data)
          if (data.state === 'pending') approval.resolve(data.approvalId)
        }
        if (event.type === 'finish' || event.type === 'error' || event.type === 'cancelled')
          done.resolve()
      }
    )
    try {
      const approvalId = await approval.promise
      expect(() => sessionHost.agent.steerTurn({ ownerId: 'other', request })).toThrow(/active/i)
      expect(() =>
        sessionHost.agent.steerTurn({ ownerId, request: { ...request, sessionId: 'other' } })
      ).toThrow(/active/i)
      const received = sessionHost.agent.steerTurn({ ownerId, request })
      expect(received).toMatchObject({ ...request, turnOrdinal: 1, status: 'pending' })
      expect(sessionHost.agent.steerTurn({ ownerId, request })).toEqual(received)
      expect(() =>
        sessionHost.agent.steerTurn({ ownerId, request: { ...request, text: 'Replace it' } })
      ).toThrow(/already/i)
      expect(sessionHost.sessions.listSteering(sessionId)).toEqual([received])
      expect(requests).toHaveLength(1)
      sessionHost.respondToPermission(ownerId, { approvalId, decision: 'deny' })
      await done.promise
      expect(events.at(-1)?.type).toBe('error')
      const applied = { ...received, status: 'applied' }
      expect(
        events.filter((event) => event.type === 'steering').map((event) => event.receipt)
      ).toEqual([received, applied])
      const reopened = new SqliteSessionStore({ database })
      expect(reopened.loadSession(sessionId).steering).toEqual([applied])
      for (const outcome of ['error', 'finish']) {
        const retryRunId = reopened.loadSession(sessionId).recovery?.runId
        const retry = await runTurn(sessionHost, {
          sessionId,
          requestId: 'retry-' + outcome,
          retryRunId,
          userMessage: userMessage('Copy notes')
        })
        expect(retry.at(-1)?.type).toBe(outcome)
      }
      const correction = userMessage(request.text)
      const expected = [
        {
          role: 'tool',
          parts: [
            { toolCallId: 'read', isError: false },
            { toolCallId: 'save', isError: true }
          ]
        },
        correction
      ]
      expect(requests).toHaveLength(4)
      const initial = requests[0].messages.filter((message) => message.role === 'user')
      expect(initial[0]).toMatchObject({
        role: 'user',
        parts: [{ type: 'text', text: expect.stringContaining('Preserve original spelling.') }]
      })
      expect(initial.at(-1)).toEqual(userMessage('Copy notes'))
      for (const input of requests.slice(1)) {
        expect(input.messages.slice(-2)).toMatchObject(expected)
        expect(input.messages.filter((message) => message.role === 'user')).toEqual([
          ...initial,
          correction
        ])
        expect(input.messages.filter((message) => message.role === 'tool')).toHaveLength(1)
      }
      const history = reopened.getCompactionSource(sessionId)?.messages
      expect(history?.slice(-3, -1)).toMatchObject(expected)
      expect(history?.filter((message) => message.role === 'user')).toEqual([
        userMessage('Copy notes'),
        correction
      ])
      expect(() =>
        sessionHost.agent.steerTurn({ ownerId, request: { ...request, id: 'late' } })
      ).toThrow(/active/i)
    } finally {
      await sessionHost.agent.drain()
    }
  })

  it('user steers when a text reply is streaming, then a retry includes the same corrections in order', async () => {
    const started = deferred<void>()
    const release = deferred<void>()
    const requests: ChatProviderStreamInput[] = []
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        if (isTitleStream(input)) return response('Discussion')
        requests.push(input)
        if (requests.length === 2) throw new Error('Unavailable')
        started.resolve()
        await release.promise
        return response('Draft')
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = new SessionHost({ database, models })
    const sessionId = sessionHost.sessions.createSession({
      title: 'Discussion',
      defaultProfile: null
    }).id
    const request = { sessionId, requestId: 'draft', userMessage: userMessage('Draft a plan') }
    const pending = runTurn(sessionHost, request)
    await started.promise
    const corrections = ['Focus on Windows', 'Include tests']
    for (const text of corrections)
      sessionHost.agent.steerTurn({
        ownerId: 'window',
        request: { sessionId, requestId: request.requestId, id: text, text }
      })
    release.resolve()
    expect((await pending).at(-1)?.type).toBe('error')
    await sessionHost.agent.drain()
    const reopened = new SessionHost({ database, models })
    const retryRunId = reopened.sessions.loadSession(sessionId).recovery?.runId
    expect(
      (await runTurn(reopened, { ...request, requestId: 'retry', retryRunId })).at(-1)?.type
    ).toBe('finish')
    await reopened.agent.drain()
    const expected = [
      request.userMessage,
      { role: 'assistant', parts: [{ type: 'text', text: 'Draft' }] },
      ...corrections.map(userMessage)
    ]
    for (const input of requests.slice(1))
      expect(input.messages.filter((message) => message.role !== 'system')).toEqual(expected)
    expect(requests).toHaveLength(3)
  })

  it.each(['cancel', 'budget'] as const)(
    'user steers when a turn stops for $0, then unused text stays out of history',
    async (reason) => {
      const started = deferred<void>()
      const release = deferred<void>()
      const requests: ChatProviderStreamInput[] = []
      const models = await createModels(() => ({
        getModelCapabilities: async () => null,
        stream: async (input) => {
          if (isTitleStream(input)) return response('Discussion')
          requests.push(input)
          started.resolve()
          await release.promise
          return response('Draft')
        }
      }))
      const { database } = await createSessionStore()
      const sessionHost = new SessionHost({
        database,
        models,
        applicationInputBudgetTokens: 1000
      })
      const sessionId = sessionHost.sessions.createSession({
        title: 'Discussion',
        defaultProfile: null
      }).id
      const requestId = 'draft'
      const turn = runTurn(sessionHost, {
        sessionId,
        requestId,
        userMessage: userMessage('Draft a plan')
      })
      await started.promise
      const receipt = sessionHost.agent.steerTurn({
        ownerId: 'window',
        request: { sessionId, requestId, id: 'one', text: 'x'.repeat(7000) }
      })
      const abort =
        reason === 'cancel'
          ? sessionHost.agent.abortTurn({ ownerId: 'window', requestId })
          : undefined
      release.resolve()
      await abort
      const events = await turn
      expect(events.at(-1)?.type).toBe(reason === 'cancel' ? 'cancelled' : 'error')
      await sessionHost.agent.drain()
      expect(requests).toHaveLength(1)
      const expired = { ...receipt, status: 'expired' }
      expect(events.at(-2)).toMatchObject({ type: 'steering', receipt: expired })
      const reopened = new SqliteSessionStore({ database })
      expect(reopened.listSteering(sessionId)).toEqual([expired])
      expect(
        reopened.previewTurn(sessionId, 'new', userMessage('Start again')).replayMessages
      ).not.toContainEqual(userMessage(receipt.text))
    }
  )

  it('user quits when a follow-up is being admitted, then the message stays queued during draft saving', async () => {
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async () => response('Unexpected reply')
    }))
    const { database } = await createSessionStore()
    const sessionHost = new SessionHost({ database, models })
    const sessionId = sessionHost.sessions.createSession({
      title: 'Session',
      defaultProfile: null
    }).id
    const item = { id: 'later', text: 'Review tests' }
    sessionHost.sessions.updateFollowUps({ sessionId, action: 'add', ...item })
    const request = { sessionId, requestId: 'follow-up:later', userMessage: userMessage(item.text) }
    const turn = runTurn(sessionHost, request)
    sessionHost.agent.beginShutdown()
    await turn
    await expect(runTurn(sessionHost, request)).rejects.toThrow(/shutting down/)
    expect(sessionHost.sessions.loadSession(sessionId)).toMatchObject({
      messages: [],
      followUps: [item]
    })
    await sessionHost.agent.drain()
  })

  it('user sets a model window when chatting, then Mico reserves output space before dispatch', async () => {
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async () => response('Unexpected reply')
    }))
    const library = models.getLibrary()
    await models.saveLibrary({
      ...library,
      models: library.models.map((entry) => ({
        ...entry,
        parameters: { contextWindow: 4096, maxTokens: 3096 }
      }))
    })
    const { database } = await createSessionStore()
    const host = new SessionHost({ database, models })
    const session = host.sessions.createSession({ title: 'Session', defaultProfile: null })
    const events = await runTurn(host, {
      sessionId: session.id,
      requestId: 'window',
      userMessage: userMessage('x'.repeat(6000))
    })
    await host.agent.drain()
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      message: expect.stringMatching(/1000-token application input budget/i)
    })
    expect(host.sessions.loadSession(session.id).messages).toEqual([])
  })

  it('user runs out of input space when continuing a long answer, then the next request stops before dispatch', async () => {
    let calls = 0
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        if (isTitleStream(input)) return response('Discussion')
        calls += 1
        return (async function* (): AsyncIterable<ProviderStreamPart> {
          yield { type: 'text-delta', id: 'answer', delta: 'x'.repeat(5_000) }
          yield providerFinish({ reason: 'length' })
        })()
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = new SessionHost({
      database,
      models,
      applicationInputBudgetTokens: 1_000
    })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    const events = await runTurn(sessionHost, {
      sessionId: session.id,
      requestId: 'long-answer',
      userMessage: userMessage('Continue')
    })
    await sessionHost.agent.drain()
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      message: expect.stringMatching(/application input budget/i)
    })
    expect(events.filter((event) => event.type === 'context-measurement')).toHaveLength(1)
    expect(calls).toBe(1)
    const saved = sessionHost.sessions.loadSession(session.id)
    expect(saved.recovery).toBeNull()
    expect(saved.messages.at(-1)?.metadata?.completionState).toBe('stopped')
    const reopened = new SqliteSessionStore({ database })
    expect(reopened.getCompactionSource(session.id)?.messages).toContainEqual(
      expect.objectContaining({
        role: 'assistant',
        parts: [{ type: 'text', text: 'x'.repeat(5_000) }]
      })
    )
  })

  it.each([
    { budget: 10, outcome: 'error', calls: 0 },
    { budget: false, outcome: 'finish', calls: 1 }
  ] satisfies InputBudgetScenario[])(
    'user configures $budget when a first request exceeds policy, then it ends with $outcome',
    async ({ budget, outcome, calls }) => {
      let providerCalls = 0
      const models = await createModels(() => ({
        getModelCapabilities: async () => null,
        stream: async (input) => {
          if (isTitleStream(input)) return response('Discussion')
          providerCalls += 1
          return response('Answer')
        }
      }))
      const { database } = await createSessionStore()
      const sessionHost = new SessionHost({
        database,
        models,
        applicationInputBudgetTokens: budget
      })
      const session = sessionHost.sessions.createSession({
        title: 'Session',
        defaultProfile: null
      })
      const events = await runTurn(sessionHost, {
        sessionId: session.id,
        requestId: 'first',
        userMessage: userMessage('A'.repeat(200))
      })
      expect(events.at(-1)?.type).toBe(outcome)
      expect(providerCalls).toBe(calls)
      expect(
        database.connection.prepare('SELECT id FROM turns WHERE session_id = ?').all(session.id)
      ).toHaveLength(calls)
      await sessionHost.agent.drain()
    }
  )

  it.each([
    { budget: false, outcome: 'finish', calls: 1 },
    { budget: 10, outcome: 'error', calls: 0 }
  ] satisfies InputBudgetScenario[])(
    'user switches models during capability lookup when admission ends with $outcome, then the newer choice survives',
    async ({ budget, outcome, calls }) => {
      const started = deferred<void>()
      const released = deferred<null>()
      const calledModels: string[] = []
      const models = await createModels((configuration) => ({
        getModelCapabilities: async () => {
          started.resolve()
          return released.promise
        },
        stream: async (input) => {
          if (isTitleStream(input)) return response('Model choice')
          calledModels.push(configuration.modelId)
          return response('Answer')
        }
      }))
      await models.saveLibrary({
        ...models.getLibrary(),
        models: [
          ...models.getLibrary().models,
          {
            id: 'other',
            provider: 'ollama',
            modelId: 'other-model',
            displayName: 'Other',
            enabled: true
          }
        ]
      })
      const { database } = await createSessionStore()
      const sessionHost = new SessionHost({
        database,
        models,
        applicationInputBudgetTokens: budget
      })
      const session = sessionHost.sessions.createSession({
        title: 'Session',
        defaultProfile: null
      })
      try {
        const pending = runTurn(sessionHost, {
          sessionId: session.id,
          requestId: 'waiting-capabilities',
          userMessage: userMessage('A'.repeat(200))
        })
        await started.promise
        sessionHost.agent.setSessionModelEntry(session.id, 'other')
        released.resolve(null)
        expect((await pending).at(-1)?.type).toBe(outcome)
        expect(sessionHost.sessions.loadSession(session.id).defaultProfile?.modelEntryId).toBe(
          'other'
        )
        expect(calledModels).toEqual(calls ? ['qwen3:8b'] : [])
      } finally {
        released.resolve(null)
        await sessionHost.agent.drain()
      }
    }
  )

  it('user sends over budget when prior turns can compact, then the new pin preserves captured sources', async () => {
    const cwd = await createTemporaryWorkspace('mico-auto-compaction-')
    const skillDirectory = join(cwd, '.agents', 'skills', 'review')
    await mkdir(skillDirectory, { recursive: true })
    const skillPath = join(skillDirectory, 'SKILL.md')
    const skillHeader = '---\nname: review\ndescription: Review changes\n---\n'
    await writeFile(skillPath, `${skillHeader}Original skill evidence`)
    await writeFile(join(cwd, 'AGENTS.md'), 'Original project guidance')
    const requests: ChatProviderStreamInput[] = []
    const summaries: ChatProviderStreamInput[] = []
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        if (isTitleStream(input)) return response('Long discussion')
        if (isSummaryStream(input)) {
          summaries.push(input)
          await writeFile(skillPath, `${skillHeader}Changed skill evidence`)
          await writeFile(join(cwd, 'AGENTS.md'), 'Changed project guidance')
          return response('The earlier facts remain relevant.')
        }
        requests.push(input)
        return response(requests.length === 1 ? 'B'.repeat(120_000) : 'Reviewed')
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = new SessionHost({ database, models })
    const session = sessionHost.sessions.createSession({
      title: 'Session',
      defaultProfile: null,
      projectId: 'project',
      cwd
    })
    expect(
      (
        await runTurn(sessionHost, {
          sessionId: session.id,
          requestId: 'first',
          userMessage: userMessage('A'.repeat(120_000))
        })
      ).at(-1)?.type
    ).toBe('finish')
    const events = await runTurn(sessionHost, {
      sessionId: session.id,
      requestId: 'pending',
      userMessage: {
        role: 'user',
        parts: [
          { type: 'text', text: 'Review the pending changes' },
          {
            type: 'data-skill-invocation',
            data: {
              skillId: 'project-agents:review',
              name: 'review',
              arguments: 'pending'
            }
          }
        ]
      }
    })
    expect(events.at(-1)?.type).toBe('finish')
    // 60K-token workspace history now fits in a single hot-cache compaction request sharing Turn 1's prefix.
    expect(summaries).toHaveLength(1)
    expect(summaries[0].toolChoice).toBe('none')
    expect(summaries[0].tools).toEqual(requests[0].tools)
    expect(summaries[0].messages.slice(0, requests[0].messages.length)).toEqual(
      requests[0].messages
    )
    const pendingInput = JSON.stringify(requests[1].messages)
    expect(pendingInput).toContain('The earlier facts remain relevant.')
    expect(pendingInput).toContain('Original skill evidence')
    expect(pendingInput).toContain('Original project guidance')
    expect(pendingInput).not.toContain('Changed skill evidence')
    expect(pendingInput).not.toContain('Changed project guidance')
    expect(requests[1].tools?.length).toBeGreaterThan(0)
    expect(
      database.connection
        .prepare(
          "SELECT json_extract(payload_json, '$.trigger') AS trigger FROM runtime_events WHERE kind = 'context_checkpoint_recorded'"
        )
        .all()
    ).toEqual([{ trigger: 'auto' }])
    expect(
      database.connection
        .prepare('SELECT checkpoint_event_id FROM turns WHERE session_id = ? ORDER BY ordinal')
        .all(session.id)
    ).toEqual([{ checkpoint_event_id: null }, { checkpoint_event_id: expect.any(String) }])
    expect(sessionHost.sessions.loadSession(session.id).messages[0].parts[0]).toEqual({
      type: 'text',
      text: 'A'.repeat(120_000)
    })
    await sessionHost.agent.drain()
  })

  it('user continues within a small budget when recent history cannot fit, then compaction includes the recent turn', async () => {
    let turns = 0
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        if (isTitleStream(input)) return response('Discussion')
        if (isSummaryStream(input)) return response('Earlier facts.')
        turns += 1
        return response(turns === 2 ? 'A'.repeat(4_000) : 'Continued.')
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = new SessionHost({
      database,
      models,
      applicationInputBudgetTokens: 1_000
    })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    try {
      for (const [index, text] of ['First', 'Second', 'Continue'].entries()) {
        const events = await runTurn(sessionHost, {
          sessionId: session.id,
          requestId: `small-budget-${index}`,
          userMessage: userMessage(text)
        })
        expect(events.at(-1)?.type).toBe('finish')
      }
      expect(turns).toBe(3)
    } finally {
      await sessionHost.agent.drain()
    }
  })

  it('user remains over budget when a summary is accepted, then one attempt leaves the new turn unaccepted', async () => {
    let summaryCount = 0
    let turnCount = 0
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        if (isTitleStream(input)) return response('Discussion')
        if (isSummaryStream(input)) {
          summaryCount += 1
          return response('Summary'.repeat(600))
        }
        turnCount += 1
        return response('B'.repeat(3_000))
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = new SessionHost({
      database,
      models,
      applicationInputBudgetTokens: 1_000
    })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    await runTurn(sessionHost, {
      sessionId: session.id,
      requestId: 'first',
      userMessage: userMessage('A'.repeat(2_000))
    })
    const pending = {
      sessionId: session.id,
      requestId: 'pending',
      userMessage: userMessage('Continue')
    }
    const events = await runTurn(sessionHost, pending)
    expect(events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({ message: expect.stringMatching(/application input budget/i) })
    ])
    expect(summaryCount).toBe(1)
    expect(turnCount).toBe(1)
    expect(
      database.connection.prepare('SELECT id FROM turns WHERE session_id = ?').all(session.id)
    ).toHaveLength(1)
    const repeated = await runTurn(sessionHost, { ...pending, requestId: 'repeated' })
    expect(repeated.at(-1)?.type).toBe('error')
    expect(summaryCount).toBe(1)
    expect(sessionHost.sessions.loadSession(session.id).messages).toHaveLength(2)
    await sessionHost.agent.drain()
  })

  it('user cancels admission when its summary is pending, then the durable notice releases the session', async () => {
    const acquired = deferred<ChatProviderStreamInput>()
    const release = deferred<void>()
    let turnCount = 0
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        if (isTitleStream(input)) return response('Discussion')
        if (isSummaryStream(input)) {
          acquired.resolve(input)
          await release.promise
          return response('Late summary')
        }
        turnCount += 1
        return response('B'.repeat(3_000))
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = new SessionHost({
      database,
      models,
      applicationInputBudgetTokens: 1_000
    })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    await runTurn(sessionHost, {
      sessionId: session.id,
      requestId: 'first',
      userMessage: userMessage('A'.repeat(2_000))
    })
    const request = {
      sessionId: session.id,
      requestId: 'pending',
      userMessage: userMessage('Continue')
    }
    const pending = runTurn(sessionHost, request)
    const summary = await acquired.promise
    expect(() =>
      sessionHost.agent.startTurn(
        {
          ownerId: 'other-window',
          request: { ...request, requestId: 'concurrent' }
        },
        () => undefined
      )
    ).toThrow(/active request/i)
    await expect(sessionHost.agent.compact(session.id)).rejects.toThrow(/active request/i)
    expect(() => sessionHost.sessions.deleteSession(session.id)).toThrow(/active request/i)
    const acknowledgement = sessionHost.agent.abortTurn({
      ownerId: 'window',
      requestId: 'pending'
    })
    expect(summary.signal.aborted).toBe(true)
    release.resolve()
    await acknowledgement
    expect((await pending).at(-1)?.type).toBe('cancelled')
    expect(
      database.connection
        .prepare(
          "SELECT json_extract(payload_json, '$.reason') AS reason FROM runtime_events WHERE kind = 'compaction_notice_recorded'"
        )
        .all()
    ).toEqual([{ reason: 'cancelled' }])
    expect(
      database.connection
        .prepare("SELECT id FROM runtime_events WHERE kind = 'context_checkpoint_recorded'")
        .all()
    ).toEqual([])
    expect(
      database.connection.prepare('SELECT id FROM turns WHERE session_id = ?').all(session.id)
    ).toHaveLength(1)
    expect(turnCount).toBe(1)
    sessionHost.sessions.deleteSession(session.id)
    await sessionHost.agent.drain()
  })

  it('user retries after a newer checkpoint when its summary exceeds budget, then the original pin still replays', async () => {
    let fail = true
    let summaries = 0
    const requests: ChatProviderStreamInput[] = []
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        if (isTitleStream(input)) return response('Retry')
        if (isSummaryStream(input)) {
          summaries += 1
          return response('Checkpoint '.repeat(500))
        }
        requests.push(input)
        if (requests.length === 2 && fail) {
          fail = false
          throw new Error('External provider failure')
        }
        return response('Answer')
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = new SessionHost({
      database,
      models,
      maxAttempts: 1,
      applicationInputBudgetTokens: 1_000
    })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    await runTurn(sessionHost, {
      sessionId: session.id,
      requestId: 'prefix',
      userMessage: userMessage('Original prefix')
    })
    const request = {
      sessionId: session.id,
      requestId: 'failed',
      userMessage: userMessage('Try this')
    }
    expect((await runTurn(sessionHost, request)).at(-1)?.type).toBe('error')
    const recovery = sessionHost.sessions.loadSession(session.id).recovery
    await expect(sessionHost.agent.compact(session.id)).resolves.toMatchObject({
      status: 'accepted'
    })
    expect(
      (
        await runTurn(sessionHost, {
          ...request,
          requestId: 'retry',
          retryRunId: recovery!.runId
        })
      ).at(-1)?.type
    ).toBe('finish')
    expect(summaries).toBe(1)
    expect(JSON.stringify(requests[2].messages)).toContain('Original prefix')
    expect(JSON.stringify(requests[2].messages)).not.toContain('Checkpoint ')
    expect(
      database.connection
        .prepare('SELECT checkpoint_event_id FROM turns WHERE session_id = ? ORDER BY ordinal')
        .all(session.id)
    ).toEqual([{ checkpoint_event_id: null }, { checkpoint_event_id: null }])
    await sessionHost.agent.drain()
  })

  it('user summarizes completed turns when continuing a conversation, then replay uses the checkpoint and display keeps history', async () => {
    const requests: ChatProviderStreamInput[] = []
    const provider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async (input) => {
        if (isTitleStream(input)) return response('Recognize the conversation')
        if (isSummaryStream(input)) return response('Checkpoint summary of the earlier turn.')
        requests.push(input)
        return response(`Answer ${requests.length}.`)
      }
    }
    const models = await createModels(() => provider)
    const { database } = await createSessionStore()
    const sessionHost = new SessionHost({ database, models })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    for (const [index, text] of ['First question', 'Second question'].entries()) {
      const events = await runTurn(sessionHost, {
        sessionId: session.id,
        requestId: `request-${index}`,
        userMessage: userMessage(text)
      })
      expect(events.at(-1)?.type).toBe('finish')
    }
    expect(requests[1].messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'First question' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Answer 1.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Second question' }] }
    ])
    await expect(sessionHost.agent.compact(session.id)).resolves.toMatchObject({
      status: 'accepted'
    })
    const continued = await runTurn(sessionHost, {
      sessionId: session.id,
      requestId: 'continued',
      userMessage: userMessage('Continue')
    })
    expect(continued.at(-1)?.type).toBe('finish')
    expect(requests[2].messages).toEqual([
      {
        role: 'user',
        parts: [
          {
            type: 'text',
            text: expect.stringMatching(
              /^Historical conversation checkpoint:.*Checkpoint summary of the earlier turn\./s
            )
          }
        ]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Second question' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Answer 2.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Continue' }] }
    ])
    expect(
      sessionHost.sessions.loadSession(session.id).messages.map((message) => message.parts[0])
    ).toEqual([
      { type: 'text', text: 'First question' },
      { type: 'text', text: 'Answer 1.' },
      { type: 'text', text: 'Second question' },
      { type: 'text', text: 'Answer 2.' },
      { type: 'text', text: 'Continue' },
      { type: 'text', text: 'Answer 3.' }
    ])
    const usage = database.connection
      .prepare(
        "SELECT json_extract(payload_json, '$.usage.inputTokens') AS inputTokens FROM runtime_events WHERE kind = 'model_step_accepted'"
      )
      .all()
    expect(usage).toEqual([{ inputTokens: 10 }, { inputTokens: 10 }, { inputTokens: 10 }])
    sessionHost.agent.stopCompactions()
    await sessionHost.agent.drain()
    sessionHost.agent.dispose()
  })

  it('user retries when another session model is selected, then recovery keeps the original model and saved preference', async () => {
    const calledModels: string[] = []
    let fail = true
    const models = await createModels((configuration) => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        if (isTitleStream(input)) return response('Retry the request')
        calledModels.push(configuration.modelId)
        if (fail) {
          fail = false
          throw new Error('External provider failure')
        }
        return response('Recovered')
      }
    }))
    const library = models.getLibrary()
    await models.saveLibrary({
      ...library,
      models: [
        { ...library.models[0], parameters: { contextWindow: 8192, maxTokens: 1024 } },
        {
          id: 'other',
          provider: 'ollama',
          modelId: 'other-model',
          displayName: 'Other',
          parameters: { contextWindow: 32768, maxTokens: 4096 },
          enabled: true
        }
      ]
    })
    const { database } = await createSessionStore()
    const sessionHost = new SessionHost({ database, models, maxAttempts: 1 })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    const request = {
      sessionId: session.id,
      requestId: 'first',
      userMessage: userMessage('Try this')
    }
    expect((await runTurn(sessionHost, request)).at(-1)?.type).toBe('error')
    const failed = sessionHost.sessions.loadSession(session.id).recovery
    expect(failed?.canRetry).toBe(true)
    sessionHost.agent.setSessionModelEntry(session.id, 'other')
    await models.saveLibrary({ ...models.getLibrary(), selectedModelId: 'other' })
    const events = await runTurn(sessionHost, {
      ...request,
      requestId: 'retry',
      retryRunId: failed!.runId
    })
    expect(events.at(-1)?.type).toBe('finish')
    expect(calledModels).toEqual(['qwen3:8b', 'qwen3:8b'])
    expect(
      TurnStreamEventSchema.parse(events.find((event) => event.type === 'context-measurement'))
    ).toMatchObject({
      requestId: 'retry',
      measurement: {
        modelEntryId: 'ollama:qwen3',
        contextWindow: 8192,
        maxTokens: 1024,
        applicationInputBudgetTokens: 7168
      }
    })
    expect(sessionHost.sessions.loadSession(session.id)).toMatchObject({
      defaultProfile: { modelEntryId: 'other' },
      recovery: null,
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'Try this' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'Recovered' }] }
      ]
    })
    await sessionHost.agent.drain()
    sessionHost.agent.dispose()
  })
})
