import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { computeArtifactHandle } from '@main/data/cas-blob-store'
import {
  type ChatProviderStreamInput,
  ProviderError,
  type ProviderStreamPart,
  providerFinish
} from '@mico/ai-providers'
import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxToolCall
} from '@mico/ai-providers/testing'
import { assertWritableWorkerSandboxSupported, resolveActiveBashSandbox } from '@mico/agent-runtime'
import type { SubagentStreamEvent } from '@mico/protocol'
import {
  ToolPermissionDataSchema,
  type TurnStartRequest,
  TurnStreamEventSchema
} from '@mico/protocol/schemas'
import { AgentSettingsSchema } from '@shared/ipc/schemas/agent-settings'
import {
  AgentsGetRunDetailResponseSchema,
  AgentsSteerRequestSchema
} from '@shared/ipc/schemas/agents'
import { DEFAULT_TIMEOUTS } from '@shared/ipc/schemas/system-settings'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createModels,
  createSessionStore,
  createTemporaryWorkspace,
  disableTitles,
  isolatedSkillPreferences,
  removeTemporaryPaths,
  runTurn,
  textReply
} from './__tests__/test-helpers'
import { readUsage, SessionHost, type SessionHostOptions, WorktreeManager } from './index'
import { SqliteSessionStore } from './sqlite-session-store'

function createHost(options: SessionHostOptions): SessionHost {
  return new SessionHost({
    getTitleOptions: disableTitles,
    skillPreferences: isolatedSkillPreferences,
    ...options
  })
}

function isSummaryStream(input: ChatProviderStreamInput): boolean {
  const last = input.messages.at(-1)
  const lastPart = last?.parts[0]
  if (last?.role !== 'user' || lastPart?.type !== 'text') return false
  // Cold batches use a JSONL envelope, while warm requests share the live prefix.
  return (
    lastPart.text.startsWith('Compaction checkpoint request — respond with text ONLY.') ||
    (input.messages.length === 2 &&
      input.messages[0].role === 'system' &&
      lastPart.text.includes('<conversation>\n') &&
      lastPart.text.endsWith('\n</conversation>'))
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
    let settings = AgentSettingsSchema.parse({ codeMode: true, delegateTask: true })
    const host = createHost({
      database,
      models,
      agentSettings: () => settings,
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
        const events = await runTurn(host.agent, {
          sessionId,
          requestId: toolAccess,
          approvalMode: 'auto',
          userMessage: userMessage('Review notes')
        })
        expect(events.at(-1)).toMatchObject({ type: 'finish' })
      }
      const { requests } = provider.getState()
      expect(requests[0].tools?.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          'CallMcpTool',
          'RunCode',
          'SpawnAgent',
          'SendAgent',
          'WaitAgents',
          'StopAgent'
        ])
      )
      expect(requests[1].tools?.map((tool) => tool.name).sort()).toEqual(['Glob', 'Grep', 'Read'])
      expect(await readFile(file, 'utf8')).toBe('Original')
      expect(requests.at(-1)?.tools).toBeUndefined()
    } finally {
      await host.agent.drain()
    }
  })

  it('user forks twice when the first fork only changed its plan, then the second inherits the edited plan and rejects stale writes', async () => {
    const { database } = await createSessionStore()
    const models = await createModels(() =>
      createFauxChatProvider({ responses: [fauxResponse('Shared reply')] })
    )
    const host = createHost({ database, models })
    const { id: sessionId } = host.sessions.createSession({
      title: 'Branches',
      defaultProfile: null
    })
    try {
      await runTurn(host.agent, {
        sessionId,
        requestId: 'initial',
        userMessage: userMessage('Start here')
      })
      const initial = await host.manageSession({ sessionId, action: 'read' })
      const head = initial.branches[0]?.head
      if (!head) throw new Error('Missing branch head.')
      const first = await host.manageSession({
        sessionId,
        action: 'fork',
        branchId: 'main',
        head,
        name: 'First'
      })
      const edit = {
        sessionId,
        branchId: first.branchId,
        action: 'add',
        content: 'Keep tests local.'
      } as const
      const edited = await host.manageSession(edit)
      const child = await host.manageSession({
        sessionId,
        branchId: first.branchId,
        action: 'fork',
        name: 'Second',
        head
      })
      expect(child.plan.constraints.map((item) => item.content)).toEqual([edit.content])
      await expect(host.manageSession(edit)).rejects.toThrow(/active branch changed/)
      await expect(
        host.manageSession({
          sessionId,
          branchId: child.branchId,
          action: 'revoke',
          id: edited.plan.constraints[0].id
        })
      ).rejects.toThrow(/constraint changed/)
      const main = await host.manageSession({
        sessionId,
        branchId: child.branchId,
        action: 'switch',
        target: 'main'
      })
      expect(main.plan.constraints).toHaveLength(0)
    } finally {
      await host.agent.drain()
      host.agent.dispose()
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
        requests.push(input)
        if (requests.length === 2 || requests.length === 3) throw new Error('Unavailable')
        if (requests.length > 1) return textReply('Revised')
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
    const sessionHost = createHost({ database, models })
    const sessionId = sessionHost.sessions.createSession({
      title: 'Read',
      defaultProfile: null,
      projectId: 'p',
      cwd
    }).id
    const requestId = 'read-and-write'
    const ownerId = 'window'
    const approval = Promise.withResolvers<string>()
    const request = { sessionId, requestId, id: 'one', text: 'Only review the file.' }
    const pendingTurn = runTurn(
      sessionHost.agent,
      { sessionId, requestId, userMessage: userMessage('Copy notes') },
      (event) => {
        if (event.type === 'chunk' && event.chunk.type === 'data-tool-permission') {
          const data = ToolPermissionDataSchema.parse(event.chunk.data)
          if (data.state === 'pending') approval.resolve(data.approvalId)
        }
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
      const events = await pendingTurn
      expect(events.at(-1)?.type).toBe('error')
      const applied = { ...received, status: 'applied' }
      expect(
        events.filter((event) => event.type === 'steering').map((event) => event.receipt)
      ).toEqual([received, applied])
      const reopened = new SqliteSessionStore({ database })
      expect(reopened.loadSession(sessionId).steering).toEqual([applied])
      for (const outcome of ['error', 'finish']) {
        const runId = reopened.loadSession(sessionId).recovery!.runId
        const retry = await runTurn(sessionHost.agent, {
          sessionId,
          requestId: 'retry-' + outcome,
          source: { kind: 'retry', runId },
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
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const requests: ChatProviderStreamInput[] = []
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        requests.push(input)
        if (requests.length === 2) throw new Error('Unavailable')
        started.resolve()
        await release.promise
        return textReply('Draft')
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = createHost({ database, models })
    const sessionId = sessionHost.sessions.createSession({
      title: 'Discussion',
      defaultProfile: null
    }).id
    const request = { sessionId, requestId: 'draft', userMessage: userMessage('Draft a plan') }
    const pending = runTurn(sessionHost.agent, request)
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
    const reopened = createHost({ database, models })
    const runId = reopened.sessions.loadSession(sessionId).recovery!.runId
    expect(
      (
        await runTurn(reopened.agent, {
          ...request,
          requestId: 'retry',
          source: { kind: 'retry', runId }
        })
      ).at(-1)?.type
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
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const requests: ChatProviderStreamInput[] = []
      const models = await createModels(() => ({
        getModelCapabilities: async () => null,
        stream: async (input) => {
          requests.push(input)
          started.resolve()
          await release.promise
          return textReply('Draft')
        }
      }))
      const { database } = await createSessionStore()
      const sessionHost = createHost({
        database,
        models,
        applicationInputBudgetTokens: 1000
      })
      const sessionId = sessionHost.sessions.createSession({
        title: 'Discussion',
        defaultProfile: null
      }).id
      const requestId = 'draft'
      const turn = runTurn(sessionHost.agent, {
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
        reopened.previewTurn({
          sessionId,
          requestId: 'new',
          userMessage: userMessage('Start again')
        }).replayMessages
      ).not.toContainEqual(userMessage(receipt.text))
    }
  )

  it('user quits when a follow-up is being admitted, then the message stays queued during draft saving', async () => {
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async () => textReply('Unexpected reply')
    }))
    const { database } = await createSessionStore()
    const sessionHost = createHost({ database, models })
    const sessionId = sessionHost.sessions.createSession({
      title: 'Session',
      defaultProfile: null
    }).id
    const item = { id: 'later', text: 'Review tests' }
    sessionHost.sessions.updateFollowUps({ sessionId, action: 'add', ...item })
    const request = {
      sessionId,
      requestId: 'follow-up:later',
      source: { kind: 'queued' as const, itemId: item.id },
      userMessage: userMessage(item.text)
    }
    const turn = runTurn(sessionHost.agent, request)
    sessionHost.agent.beginShutdown()
    await turn
    await expect(runTurn(sessionHost.agent, request)).rejects.toThrow(/shutting down/)
    expect(sessionHost.sessions.loadSession(sessionId)).toMatchObject({
      messages: [],
      followUps: [item]
    })
    await sessionHost.agent.drain()
  })

  it('user sets a model window when chatting, then Mico reserves output space before dispatch', async () => {
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async () => textReply('Unexpected reply')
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
    const host = createHost({ database, models })
    const session = host.sessions.createSession({ title: 'Session', defaultProfile: null })
    const events = await runTurn(host.agent, {
      sessionId: session.id,
      requestId: 'window',
      userMessage: userMessage('x'.repeat(6000))
    })
    await host.agent.drain()
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      admissionRejected: true,
      message: expect.stringMatching(/1000-token application input budget/i)
    })
    expect(host.sessions.loadSession(session.id).messages).toEqual([])
  })

  it('user runs out of input space when continuing a long answer, then the next request stops before dispatch', async () => {
    let calls = 0
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async () => {
        calls += 1
        return (async function* (): AsyncIterable<ProviderStreamPart> {
          yield { type: 'text-delta', id: 'answer', delta: 'x'.repeat(5_000) }
          yield providerFinish({ reason: 'length' })
        })()
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = createHost({
      database,
      models,
      applicationInputBudgetTokens: 1_000
    })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    const events = await runTurn(sessionHost.agent, {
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
        stream: async () => {
          providerCalls += 1
          return textReply('Answer')
        }
      }))
      const { database } = await createSessionStore()
      const sessionHost = createHost({
        database,
        models,
        applicationInputBudgetTokens: budget
      })
      const session = sessionHost.sessions.createSession({
        title: 'Session',
        defaultProfile: null
      })
      const events = await runTurn(sessionHost.agent, {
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
      const started = Promise.withResolvers<void>()
      const released = Promise.withResolvers<null>()
      const calledModels: string[] = []
      const models = await createModels((configuration) => ({
        getModelCapabilities: async () => {
          started.resolve()
          return released.promise
        },
        stream: async () => {
          calledModels.push(configuration.modelId)
          return textReply('Answer')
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
      const sessionHost = createHost({
        database,
        models,
        applicationInputBudgetTokens: budget
      })
      const session = sessionHost.sessions.createSession({
        title: 'Session',
        defaultProfile: null
      })
      try {
        const pending = runTurn(sessionHost.agent, {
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
        if (isSummaryStream(input)) {
          summaries.push(input)
          await writeFile(skillPath, `${skillHeader}Changed skill evidence`)
          await writeFile(join(cwd, 'AGENTS.md'), 'Changed project guidance')
          return textReply('The earlier facts remain relevant.')
        }
        requests.push(input)
        return textReply(requests.length === 1 ? 'B'.repeat(120_000) : 'Reviewed')
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = createHost({ database, models })
    const session = sessionHost.sessions.createSession({
      title: 'Session',
      defaultProfile: null,
      projectId: 'project',
      cwd
    })
    expect(
      (
        await runTurn(sessionHost.agent, {
          sessionId: session.id,
          requestId: 'first',
          userMessage: userMessage('A'.repeat(120_000))
        })
      ).at(-1)?.type
    ).toBe('finish')
    const events = await runTurn(sessionHost.agent, {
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
    expect(database.connection.prepare('SELECT trigger FROM context_checkpoints').all()).toEqual([
      { trigger: 'auto' }
    ])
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
        if (isSummaryStream(input)) return textReply('Earlier facts.')
        turns += 1
        return textReply(turns === 2 ? 'A'.repeat(4_000) : 'Continued.')
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = createHost({
      database,
      models,
      applicationInputBudgetTokens: 1_000
    })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    try {
      for (const [index, text] of ['First', 'Second', 'Continue'].entries()) {
        const events = await runTurn(sessionHost.agent, {
          sessionId: session.id,
          requestId: `small-budget-${index}`,
          userMessage: userMessage(text)
        })
        expect(events.at(-1)).toMatchObject({ type: 'finish' })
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
        if (isSummaryStream(input)) {
          summaryCount += 1
          return textReply('Summary'.repeat(600))
        }
        turnCount += 1
        return textReply('B'.repeat(3_000))
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = createHost({
      database,
      models,
      applicationInputBudgetTokens: 1_000
    })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    await runTurn(sessionHost.agent, {
      sessionId: session.id,
      requestId: 'first',
      userMessage: userMessage('A'.repeat(2_000))
    })
    const pending = {
      sessionId: session.id,
      requestId: 'pending',
      userMessage: userMessage('Continue')
    }
    const events = await runTurn(sessionHost.agent, pending)
    expect(events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({ message: expect.stringMatching(/application input budget/i) })
    ])
    expect(summaryCount).toBe(1)
    expect(turnCount).toBe(1)
    expect(
      database.connection.prepare('SELECT id FROM turns WHERE session_id = ?').all(session.id)
    ).toHaveLength(1)
    const repeated = await runTurn(sessionHost.agent, { ...pending, requestId: 'repeated' })
    expect(repeated.at(-1)?.type).toBe('error')
    expect(summaryCount).toBe(1)
    expect(sessionHost.sessions.loadSession(session.id).messages).toHaveLength(2)
    await sessionHost.agent.drain()
  })

  it('user cancels admission when its summary is pending, then the durable notice releases the session', async () => {
    const acquired = Promise.withResolvers<ChatProviderStreamInput>()
    const release = Promise.withResolvers<void>()
    let turnCount = 0
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        if (isSummaryStream(input)) {
          acquired.resolve(input)
          await release.promise
          return textReply('Late summary')
        }
        turnCount += 1
        return textReply('B'.repeat(3_000))
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = createHost({
      database,
      models,
      applicationInputBudgetTokens: 1_000
    })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    await runTurn(sessionHost.agent, {
      sessionId: session.id,
      requestId: 'first',
      userMessage: userMessage('A'.repeat(2_000))
    })
    const request = {
      sessionId: session.id,
      requestId: 'pending',
      userMessage: userMessage('Continue')
    }
    const pending = runTurn(sessionHost.agent, request)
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
    expect(summary.signal?.aborted).toBe(true)
    release.resolve()
    await acknowledgement
    expect((await pending).at(-1)?.type).toBe('cancelled')
    expect(database.connection.prepare('SELECT reason FROM compaction_notices').all()).toEqual([
      { reason: 'cancelled' }
    ])
    expect(database.connection.prepare('SELECT id FROM context_checkpoints').all()).toEqual([])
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
        if (isSummaryStream(input)) {
          summaries += 1
          return textReply('Checkpoint '.repeat(500))
        }
        requests.push(input)
        if (requests.length === 2 && fail) {
          fail = false
          throw new Error('External provider failure')
        }
        return textReply('Answer')
      }
    }))
    const { database } = await createSessionStore()
    const sessionHost = createHost({
      database,
      models,
      maxAttempts: 1,
      applicationInputBudgetTokens: 1_000
    })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    await runTurn(sessionHost.agent, {
      sessionId: session.id,
      requestId: 'prefix',
      userMessage: userMessage('Original prefix')
    })
    const request = {
      sessionId: session.id,
      requestId: 'failed',
      userMessage: userMessage('Try this')
    }
    expect((await runTurn(sessionHost.agent, request)).at(-1)?.type).toBe('error')
    const recovery = sessionHost.sessions.loadSession(session.id).recovery
    await expect(sessionHost.agent.compact(session.id)).resolves.toMatchObject({
      status: 'accepted'
    })
    expect(sessionHost.auxiliaryUsage.listBySession(session.id)).toContainEqual(
      expect.objectContaining({ sourceKind: 'compaction_step', runId: null })
    )
    expect(
      (
        await runTurn(sessionHost.agent, {
          ...request,
          requestId: 'retry',
          source: { kind: 'retry', runId: recovery!.runId }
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

  it('user retries when another session model is selected, then recovery keeps the original model and saved preference', async () => {
    const calledModels: string[] = []
    let fail = true
    const models = await createModels((configuration) => ({
      getModelCapabilities: async () => null,
      stream: async () => {
        calledModels.push(configuration.modelId)
        if (fail) {
          fail = false
          throw new Error('External provider failure')
        }
        return textReply('Recovered')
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
    const sessionHost = createHost({ database, models, maxAttempts: 1 })
    const session = sessionHost.sessions.createSession({ title: 'Session', defaultProfile: null })
    const request = {
      sessionId: session.id,
      requestId: 'first',
      userMessage: userMessage('Try this')
    }
    expect((await runTurn(sessionHost.agent, request)).at(-1)?.type).toBe('error')
    const failed = sessionHost.sessions.loadSession(session.id).recovery
    expect(failed?.canRetry).toBe(true)
    sessionHost.agent.setSessionModelEntry(session.id, 'other')
    await models.saveLibrary({ ...models.getLibrary(), selectedModelId: 'other' })
    const events = await runTurn(sessionHost.agent, {
      ...request,
      requestId: 'retry',
      source: { kind: 'retry', runId: failed!.runId }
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

  it('user sends an interactive turn when a scheduled read-only turn runs concurrently, then only the scheduled session is restricted', async () => {
    const cwd = await createTemporaryWorkspace('mico-scheduled-isolation-')
    await writeFile(join(cwd, 'notes.txt'), 'hello\n', 'utf8')
    const scheduledStarted = Promise.withResolvers<void>()
    const releaseScheduled = Promise.withResolvers<void>()
    const toolsBySession = new Map<string, string[]>()

    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        const sessionKey = input.sessionId ?? 'unknown'
        toolsBySession.set(sessionKey, (input.tools ?? []).map((tool) => tool.name).sort())
        const promptText = JSON.stringify(input.messages)
        if (promptText.includes('Scheduled background audit')) {
          scheduledStarted.resolve()
          await releaseScheduled.promise
          return textReply('Scheduled audit done.')
        }
        return textReply('Interactive reply done.')
      }
    }))

    const { database } = await createSessionStore()
    const settings = AgentSettingsSchema.parse({})
    const host = createHost({
      database,
      models,
      agentSettings: () => settings
    })
    const interactive = host.sessions.createSession({
      title: 'Interactive',
      defaultProfile: null,
      projectId: 'proj-concurrent',
      cwd
    })

    try {
      const scheduledPromise = host.runScheduledReadonlyTurn({
        projectId: 'proj-concurrent',
        cwd,
        title: 'Scheduled audit',
        prompt: 'Scheduled background audit'
      })
      await scheduledStarted.promise

      const interactiveEvents = await runTurn(host.agent, {
        sessionId: interactive.id,
        requestId: 'interactive-concurrent',
        approvalMode: 'ask',
        userMessage: userMessage('Interactive edit request')
      })
      expect(interactiveEvents.at(-1)?.type).toBe('finish')

      releaseScheduled.resolve()
      const { sessionId: scheduledSessionId } = await scheduledPromise

      expect(toolsBySession.get(scheduledSessionId)).toEqual([
        'Glob',
        'Grep',
        'Read',
        'ReadToolResult'
      ])
      expect(toolsBySession.get(interactive.id)).toContain('Edit')
      expect(toolsBySession.get(interactive.id)).toContain('Write')
      expect(toolsBySession.get(interactive.id)).toContain('Bash')
      expect(toolsBySession.get(interactive.id)).toContain('SpawnAgent')
      expect(toolsBySession.get(interactive.id)).toContain('SendAgent')
      expect(toolsBySession.get(interactive.id)).toContain('RunCode')
    } finally {
      releaseScheduled.resolve()
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it('user approves with session rule and edited input when running SessionHost turns, then audit chain and taint persist across restart', async () => {
    const cwd = await createTemporaryWorkspace('mico-host-auth-ledger-')
    await writeFile(join(cwd, 'notes.txt'), 'private-workspace-note\n', 'utf8')
    const { database } = await createSessionStore()

    let step = 0
    const observedOutputs: string[] = []
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        step += 1
        const lastMessage = input.messages.at(-1)
        if (lastMessage?.role === 'tool') {
          for (const part of lastMessage.parts) {
            observedOutputs.push(`${part.toolName}:${part.isError}:${part.output.trim()}`)
          }
        }
        if (step === 1) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Read',
              toolCallId: 'r-1',
              input: { file_path: 'notes.txt' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        if (step === 2) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Bash',
              toolCallId: 'b-1',
              input: { command: 'echo alpha-one' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        if (step === 3) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Bash',
              toolCallId: 'b-2',
              input: { command: 'echo alpha-two' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        if (step === 4) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Bash',
              toolCallId: 'b-3',
              input: { command: 'node -p "String(123)"' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        return textReply('All commands completed.')
      }
    }))

    const host = createHost({ database, models })
    const session = host.sessions.createSession({
      title: 'Auth Ledger',
      defaultProfile: null,
      projectId: 'proj-auth',
      cwd
    })
    const pendingRequests: Array<ReturnType<typeof ToolPermissionDataSchema.parse>> = []

    try {
      const events = await runTurn(
        host.agent,
        {
          sessionId: session.id,
          requestId: 'auth-turn-1',
          approvalMode: 'ask',
          userMessage: userMessage('Read notes and run echo commands')
        },
        (event) => {
          if (event.type !== 'chunk' || event.chunk.type !== 'data-tool-permission') return
          const data = ToolPermissionDataSchema.parse(event.chunk.data)
          if (data.state !== 'pending') return
          pendingRequests.push(data)
          expect(
            host.durableApprovals.listPendingForRecovery(session.id).map((item) => item.approvalId)
          ).toContain(data.approvalId)
          if (data.toolCallId === 'b-1' && data.suggestedSessionRule) {
            host.respondToPermission('window', {
              approvalId: data.approvalId,
              decision: 'allow_session_rule',
              sessionRule: {
                scope: data.suggestedSessionRule.scope,
                value: data.suggestedSessionRule.value
              }
            })
          } else if (data.toolCallId === 'b-3') {
            host.respondToPermission('window', {
              approvalId: data.approvalId,
              decision: 'modify_and_allow',
              modifiedInput: { command: `node -p "'modified-output'"` }
            })
          } else {
            host.respondToPermission('window', {
              approvalId: data.approvalId,
              decision: 'allow'
            })
          }
        }
      )
      expect(events.at(-1)).toMatchObject({ type: 'finish' })
      // Only b-1 and b-3 prompted; b-2 was auto-approved by the session rule from b-1!
      expect(pendingRequests.map((req) => req.toolCallId)).toEqual(['b-1', 'b-3'])
      expect(host.durableApprovals.listPendingForRecovery(session.id)).toEqual([])
      const overview = await host.manageSession({ action: 'read', sessionId: session.id })
      expect(overview.decisions.map((item) => item.decision)).toContain('user_modified')
      expect(observedOutputs.some((line) => line.includes('alpha-two'))).toBe(true)
      expect(observedOutputs.some((line) => line.includes('modified-output'))).toBe(true)
      expect(observedOutputs.some((line) => line.endsWith('123'))).toBe(false)

      const verification = host.authorizationLedger.verifyChain(session.id)
      expect(verification.valid).toBe(true)
      const decisions = host.authorizationLedger.listDecisions(session.id)
      expect(decisions.map((item) => item.decision)).toEqual(
        expect.arrayContaining(['user_approved', 'session_rule_approved', 'user_modified'])
      )
      for (const decision of decisions) {
        expect(decision.dischargedAt).not.toBeNull()
        expect(decision.witnessDigest).toMatch(/^[a-f0-9]{64}$/)
      }
      const durableRows = host.durableApprovals.listBySession(session.id)
      expect(durableRows.map((row) => row.toolCallId)).toEqual(['b-1', 'b-3'])
      for (const row of durableRows) {
        expect(row.status).toBe('discharged')
        expect(row.witnessDigest).toMatch(/^[a-f0-9]{64}$/)
      }
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }

    // Reopen a fresh SessionHost against the same SQLite database: taint persists across restart.
    const restarted = createHost({ database, models })
    try {
      expect(restarted.authorizationLedger.readSessionTaint(session.id)).toMatchObject({
        privateDataRead: true,
        untrustedExternalIngested: false
      })
      expect(restarted.authorizationLedger.verifyChain(session.id).valid).toBe(true)
    } finally {
      await restarted.agent.drain()
      restarted.agent.dispose()
    }
  })

  it('user exceeds turn budget mid-turn when durable mid-turn compaction is available, then compaction recovers without StepBudgetExceeded', async () => {
    const { database } = await createSessionStore()
    const cwd = await createTemporaryWorkspace('mico-host-midturn-')
    await writeFile(join(cwd, 'a.txt'), 'a'.repeat(2_000), 'utf8')
    await writeFile(join(cwd, 'b.txt'), 'b'.repeat(2_000), 'utf8')
    await writeFile(join(cwd, 'c.txt'), 'c'.repeat(1_000), 'utf8')

    let turnCallCount = 0
    let compactionCalls = 0
    const capturedTurnRequests: ChatProviderStreamInput[] = []

    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        if (isSummaryStream(input)) {
          compactionCalls += 1
          return textReply(
            [
              '## Goal',
              'Read three files under tight context budget.',
              '## Constraints & Preferences',
              '- Keep responses concise.',
              '## Progress',
              '### Done',
              '- Read a.txt and b.txt.',
              '## Critical Context',
              '- Proceed to read c.txt and summarize.'
            ].join('\n')
          )
        }
        turnCallCount += 1
        capturedTurnRequests.push(input)
        if (turnCallCount === 1) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'text-delta',
              id: 'mt-t1',
              delta: 'Step 1 analysis: ' + 'x'.repeat(10_000)
            }
            yield {
              type: 'tool-input-available',
              toolName: 'Read',
              toolCallId: 'mt-1',
              input: { file_path: 'a.txt' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        if (turnCallCount === 2) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'text-delta',
              id: 'mt-t2',
              delta: 'Step 2 analysis: ' + 'y'.repeat(10_000)
            }
            yield {
              type: 'tool-input-available',
              toolName: 'Read',
              toolCallId: 'mt-2',
              input: { file_path: 'b.txt' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        if (turnCallCount === 3) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield { type: 'text-delta', id: 'mt-t3', delta: 'Step 3 analysis: ' + 'z'.repeat(400) }
            yield {
              type: 'tool-input-available',
              toolName: 'Read',
              toolCallId: 'mt-3',
              input: { file_path: 'c.txt' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        return textReply('Completed after mid-turn compaction.')
      }
    }))

    // Tight enough that Step 1 + Step 2 text + tool outputs exceed budget before Step 3,
    // triggering mid-turn durable compaction so Step 3 + Step 4 complete under budget.
    const host = createHost({
      database,
      models,
      applicationInputBudgetTokens: 5_200,
      toolProfile: 'read-only'
    })
    const session = host.sessions.createSession({
      title: 'Mid-turn Compaction',
      defaultProfile: null,
      projectId: 'proj-midturn',
      cwd
    })

    try {
      const events = await runTurn(host.agent, {
        sessionId: session.id,
        requestId: 'midturn-1',
        userMessage: userMessage('Inspect a.txt, b.txt, and c.txt')
      })
      expect(events.at(-1)).toMatchObject({ type: 'finish' })
      expect(compactionCalls).toBe(1)
      expect(host.auxiliaryUsage.listBySession(session.id)).toContainEqual(
        expect.objectContaining({ sourceKind: 'compaction_step', runId: expect.any(String) })
      )
      expect(turnCallCount).toBe(4)
      const finalRequestText = JSON.stringify(capturedTurnRequests.at(-1)?.messages ?? [])
      expect(finalRequestText).toContain('Read a.txt and b.txt.')

      const store = new SqliteSessionStore({ database })
      const folds = store.listContextFolds(session.id)
      expect(folds.some((fold) => fold.summary.startsWith('[mid-turn-compaction]'))).toBe(true)
      expect(store.getActiveLease(session.id, 'compaction')).toBeNull()
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it.each([
    { setting: 'off by default', research: {}, started: 7, assignments: 9, latest: 'Finding 9.' },
    {
      setting: 'set to six',
      research: { limitWorkerStarts: true, tasks: 6 },
      started: 6,
      assignments: 6,
      latest: 'Finding 1.'
    }
  ])(
    'user launches workers when the start limit is $setting, then $assignments assignments run in the same turn',
    async ({ research, started, assignments, latest }) => {
      const { database } = await createSessionStore()
      const parent = createFauxChatProvider({
        responses: [
          ...Array.from({ length: 7 }, (_, i) =>
            fauxResponse([fauxToolCall('SpawnAgent', { task: `Check module ${i + 1}.` })])
          ),
          ...['Check the tests.', 'Verify the docs.'].map((message) =>
            fauxResponse([
              fauxToolCall('SendAgent', { runId: 'run_1', intent: 'resume', message, wait: true })
            ])
          ),
          fauxResponse('Done.')
        ]
      })
      const worker = createFauxChatProvider({
        responses: Array.from({ length: 9 }, (_, i) => fauxResponse(`Finding ${i + 1}.`))
      })
      let sequence = 0
      const host = createHost({
        database,
        models: await createModels(() => parent),
        agentSettings: () => AgentSettingsSchema.parse({ research }),
        subagents: { provider: worker, createRunId: () => `run_${++sequence}` }
      })
      try {
        const { id: sessionId } = host.sessions.createSession({
          title: 'Worker starts',
          defaultProfile: null,
          projectId: 'project',
          cwd: await createTemporaryWorkspace('mico-worker-starts-')
        })
        const events = await runTurn(host.agent, {
          sessionId,
          requestId: 'review',
          userMessage: userMessage('Delegate a separate review for each module.')
        })
        expect(events.at(-1)?.type).toBe('finish')
        expect(worker.getState().callCount).toBe(assignments)
        const runs = await host.listSubagentRuns({ sessionId })
        expect(runs).toHaveLength(started)
        expect(runs.find((run) => run.runId === 'run_1')?.summary).toBe(latest)
      } finally {
        await host.dispose()
      }
    }
  )

  it('user delegates work when a background agent asks for direction, then the parent can answer before completion', async () => {
    const { database } = await createSessionStore()
    const cwd = await createTemporaryWorkspace('mico-worker-message-')
    await writeFile(join(cwd, 'notes.txt'), 'Two entries.')
    const runId = 'run_review'
    const question = 'Which file should I check?'
    const reply = 'Check notes.txt for the number of entries.'
    const ask = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const wait = fauxToolCall('WaitAgents', { runIds: [runId], timeoutMs: 1_000 })
    const parent = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('SpawnAgent', { task: 'Review the notes.', background: true })]),
        () => {
          // Ask after the parent has prepared its request, so the explicit wait gets the update.
          ask.resolve()
          return fauxResponse([wait])
        },
        (input) => {
          const result = input.messages.findLast((item) => item.role === 'tool')
          const [request] = JSON.parse(result?.parts[0]?.output ?? '{}').messages
          return fauxResponse([
            fauxToolCall('SendAgent', {
              runId,
              intent: 'reply',
              assignmentId: request.assignmentId,
              replyTo: request.messageId,
              message: reply,
              wait: false
            })
          ])
        },
        () => {
          release.resolve()
          return fauxResponse([wait])
        },
        fauxResponse('Review complete.')
      ]
    })
    const worker = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('MessageParent', { kind: 'question', message: question })]),
        fauxResponse([fauxToolCall('Read', { file_path: 'notes.txt' })]),
        fauxResponse('Found two entries.')
      ]
    })
    const host = createHost({
      database,
      models: await createModels(() => parent),
      agentSettings: () => AgentSettingsSchema.parse({}),
      subagents: {
        createRunId: () => runId,
        provider: {
          getModelCapabilities: async () => null,
          stream: async (input) => {
            // Keep the worker live until SendAgent settles. The next step applies the reply.
            await ask.promise
            if (worker.getState().callCount === 1) await release.promise
            return worker.stream(input)
          }
        }
      }
    })
    try {
      const { id: sessionId } = host.sessions.createSession({
        title: 'Worker messages',
        defaultProfile: null,
        projectId: 'project',
        cwd
      })
      const events = await runTurn(host.agent, {
        sessionId,
        requestId: 'review',
        userMessage: userMessage('Delegate the notes review.')
      })
      expect(events.at(-1)?.type).toBe('finish')
      const parentHistory = parent.getState().requests.at(-1)?.messages ?? []
      const results = parentHistory.flatMap((item) => (item.role === 'tool' ? item.parts : []))
      const waits = results.filter((part) => part.toolName === 'WaitAgents')
      expect(JSON.parse(waits[0].output)).toMatchObject({
        messages: [
          {
            runId,
            message: question,
            kind: 'question',
            assignmentId: expect.any(String),
            messageId: expect.any(String)
          }
        ],
        pending: [{ runId, state: 'running' }],
        completed: [],
        timedOut: false
      })
      const delivery = results.find((part) => part.toolName === 'SendAgent')
      expect(JSON.parse(delivery?.output ?? 'null')).toMatchObject({ runId, delivery: 'steered' })
      const workerRequests = worker.getState().requests
      expect(workerRequests[0].tools?.map((tool) => tool.name)).toContain('MessageParent')
      const workerHistory = workerRequests.at(-1)?.messages ?? []
      const replies = workerHistory.flatMap((item) =>
        item.role === 'user' ? item.parts.filter((part) => part.text === reply) : []
      )
      expect(replies).toHaveLength(1)
      expect(JSON.parse(waits[1].output)).toMatchObject({
        pending: [],
        completed: [{ runId, state: 'completed', summary: 'Found two entries.' }],
        timedOut: false
      })
      expect(waits[1].output).not.toContain(question)
    } finally {
      ask.resolve()
      release.resolve()
      await host.agent.drain()
      await host.dispose()
    }
  })

  it('user replies when the parent is busy, then the paused agent receives one answer', async () => {
    const { database } = await createSessionStore()
    const gate = Promise.withResolvers<void>()
    const paused = Promise.withResolvers<string>()
    const parent = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('SpawnAgent', { task: 'Review the release notes.' })]),
        fauxResponse('Review pending.'),
        fauxResponse('Review complete.')
      ]
    })
    const worker = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('MessageParent', { kind: 'blocked', message: 'Which release?' })
        ]),
        fauxResponse('Release 4 reviewed.')
      ]
    })
    const host = createHost({
      database,
      models: await createModels(() => ({
        ...parent,
        async stream(input) {
          if (parent.getState().callCount) await gate.promise
          return parent.stream(input)
        }
      })),
      subagents: { provider: worker }
    })
    const { id: sessionId } = host.sessions.createSession({
      title: 'Release review',
      defaultProfile: null,
      projectId: 'project',
      cwd: await createTemporaryWorkspace('mico-worker-reply-')
    })
    const unsubscribe = host.subscribeSubagentEvents((_, event) => {
      if (event.type === 'run_snapshot' && event.run.state === 'waiting_parent') {
        paused.resolve(event.run.runId)
      }
    })
    try {
      const turn = runTurn(host.agent, {
        sessionId,
        requestId: 'review',
        userMessage: userMessage('Delegate the release review.')
      })
      const runId = await paused.promise
      const target = { sessionId, runId }
      const detail = await host.getSubagentRunDetail(target)
      const question = detail.events.find((event) => event.payload?.kind === 'blocked')
      const replyTo = question?.payload?.messageId
      expect(replyTo).toBeTruthy()
      const assignmentId = detail.run.assignmentId
      const reply = AgentsSteerRequestSchema.parse({
        ...target,
        assignmentId,
        message: 'Use release 4.',
        replyTo,
        wait: true
      })
      await expect(host.steerSubagent(reply)).resolves.toMatchObject({ state: 'completed' })
      await expect(host.steerSubagent(reply)).rejects.toMatchObject({ code: 'CONFLICT' })
      gate.resolve()
      expect((await turn).at(-1)).toMatchObject({ type: 'finish' })
      const { events } = await host.getSubagentRunDetail(target)
      expect(events.filter((event) => event.kind === 'message_sent')).toMatchObject([
        {
          message: reply.message,
          payload: { source: 'user', intent: 'reply', replyTo, assignmentId }
        }
      ])
      expect(worker.getState().requests).toHaveLength(2)
    } finally {
      gate.resolve()
      unsubscribe()
      await host.dispose()
    }
  })

  it.each([
    { source: 'foreground report', background: false, call: undefined },
    {
      source: 'background file read',
      background: true,
      call: fauxToolCall('Read', { file_path: 'evidence.txt', limit: 800 })
    },
    {
      source: 'background RunCode output',
      background: true,
      call: fauxToolCall('RunCode', {
        code: 'return (await tools.read({ file_path: "evidence.txt", limit: 800 })).content;'
      })
    }
  ])(
    'user delegates a task when the $source exceeds 8 KiB, then the full result stays available under the parent turn',
    async ({ background, call }) => {
      const { database, runtime } = await createSessionStore()
      const cwd = await createTemporaryWorkspace('mico-worker-artifact-')
      const content = 'Evidence in the workspace.\n'.repeat(700) + 'End of evidence.'
      await writeFile(join(cwd, 'evidence.txt'), content)
      const parent = createFauxChatProvider({
        responses: [
          fauxResponse([
            fauxToolCall('SpawnAgent', {
              task: 'Review evidence.',
              background,
              detached: background
            })
          ]),
          fauxResponse('Done.')
        ]
      })
      const worker = createFauxChatProvider({
        responses: call
          ? [fauxResponse([call]), fauxResponse('Read the file.')]
          : [fauxResponse(content)]
      })
      const release = Promise.withResolvers<void>()
      const host = createHost({
        database,
        models: await createModels(() => parent),
        subagents: {
          provider: {
            getModelCapabilities: async () => null,
            stream: async (input) => {
              if (background) await release.promise
              return worker.stream(input)
            }
          }
        }
      })
      const { id: sessionId } = host.sessions.createSession({
        title: 'Worker evidence',
        defaultProfile: null,
        projectId: 'project',
        cwd
      })
      try {
        const events = await runTurn(host.agent, {
          sessionId,
          requestId: 'review',
          userMessage: userMessage('Delegate the evidence review.')
        })
        expect(events.at(-1)?.type).toBe('finish')
        const [{ runId }] = await host.listSubagentRuns({ sessionId })
        release.resolve()
        await host.agent.getSubagentCoordinator(sessionId)?.wait({ runIds: [runId] })
        const [run] = await host.listSubagentRuns({ sessionId })
        expect(run.error).toBeUndefined()
        expect(run.state).toBe('completed')
        const handle = computeArtifactHandle(content)
        const link = database.connection
          .prepare<[string, string], { run_id: string; tool_name: string }>(
            'SELECT run_id, tool_name FROM artifact_run_links WHERE session_id = ? AND handle = ?'
          )
          .get(sessionId, handle)
        expect(link).toEqual({ run_id: run.parentRunId, tool_name: call?.toolName ?? 'SpawnAgent' })
        expect(runtime.getObservationBackingStore(sessionId).get(handle)).toBe(content)
      } finally {
        release.resolve()
        await host.agent.drain()
        await host.dispose()
      }
    }
  )

  it.each([
    { maxAttempts: 1, state: 'failed', retries: [] },
    {
      maxAttempts: 3,
      state: 'completed',
      retries: [fauxError(new ProviderError('rate_limit')), fauxResponse('Worker report.')]
    }
  ])(
    'user sets the attempt limit to $maxAttempts when a worker loses its connection, then the worker reports $state',
    async ({ maxAttempts, state, retries }) => {
      const { database } = await createSessionStore()
      const provider = createFauxChatProvider({
        responses: [
          fauxResponse([fauxToolCall('SpawnAgent', { task: 'Inspect the project.' })]),
          fauxError(new ProviderError('transport')),
          ...retries,
          fauxResponse('Done.')
        ]
      })
      const host = createHost({
        database,
        models: await createModels(() => provider),
        agentSettings: () => AgentSettingsSchema.parse({}),
        networkSettings: () => ({ ...DEFAULT_TIMEOUTS, retry: { maxAttempts, retryDelayMs: 0 } })
      })
      try {
        const { id: sessionId } = host.sessions.createSession({
          title: 'Retry limits',
          defaultProfile: null,
          projectId: 'project',
          cwd: await createTemporaryWorkspace('mico-worker-retry-')
        })
        const events = await runTurn(host.agent, {
          sessionId,
          requestId: 'inspect',
          userMessage: userMessage('Delegate an inspection.')
        })
        expect(events.at(-1)?.type).toBe('finish')
        expect(await host.listSubagentRuns({ sessionId })).toMatchObject([{ state }])
        expect(provider.getState().callCount).toBe(2 + maxAttempts)
      } finally {
        await host.dispose()
      }
    }
  )

  it.each(['completed', 'needs_decision'] as const)(
    'user resumes a %s worker when reopening chat, then stale assignments are rejected',
    async (state) => {
      const { database } = await createSessionStore()
      const blocked = state === 'needs_decision'
      const provider = createFauxChatProvider({
        responses: [
          fauxResponse([fauxToolCall('SpawnAgent', { task: 'Inspect the project.' })]),
          ...(blocked
            ? [fauxResponse([fauxToolCall('WaitAgents', {})]), fauxResponse('Review pending.')]
            : []),
          fauxResponse(blocked ? 'Which version?' : 'Done.'),
          fauxResponse('Ready.')
        ]
      })
      const worker = createFauxChatProvider({
        responses: [
          ...(blocked
            ? [
                fauxResponse([
                  fauxToolCall('MessageParent', { kind: 'blocked', message: 'Which version?' })
                ])
              ]
            : []),
          fauxResponse('Initial report.'),
          fauxResponse('Updated report.')
        ]
      })
      const models = await createModels(() => provider)
      const subagents = { provider: worker }
      const host = createHost({ database, models, subagents })
      const { id: sessionId } = host.sessions.createSession({
        title: 'Worker history',
        defaultProfile: null,
        projectId: 'project',
        cwd: await createTemporaryWorkspace('mico-worker-reopen-')
      })
      try {
        await runTurn(host.agent, {
          sessionId,
          requestId: 'inspect',
          userMessage: userMessage('Delegate an inspection.')
        })
      } finally {
        await host.dispose()
      }
      let settings = AgentSettingsSchema.parse({})
      const reopened = createHost({ database, models, subagents, agentSettings: () => settings })
      try {
        const [{ runId }] = await reopened.listSubagentRuns({ sessionId })
        const request = { sessionId, runId }
        const detail = AgentsGetRunDetailResponseSchema.parse(
          await reopened.getSubagentRunDetail(request)
        )
        expect(detail.hasHistory).toBe(true)
        expect(detail.run.state).toBe(state)
        expect(detail.transcript).toContainEqual({ kind: 'text', text: 'Initial report.' })
        expect(detail.resumeUnavailableReason).toMatch(/main chat/i)
        const followUp = { ...request, message: 'Update the report for v2.', wait: true }
        await expect(reopened.resumeSubagent(followUp)).rejects.toMatchObject({
          code: 'UNAVAILABLE',
          message: detail.resumeUnavailableReason
        })
        await runTurn(reopened.agent, {
          sessionId,
          requestId: 'continue',
          userMessage: userMessage('Continue.')
        })
        expect(
          (await reopened.getSubagentRunDetail(request)).resumeUnavailableReason
        ).toBeUndefined()
        await expect(reopened.steerSubagent(followUp)).rejects.toMatchObject({ code: 'CONFLICT' })
        const assignmentId = detail.run.assignmentId
        expect(assignmentId).toBeTruthy()
        const resume = { ...followUp, assignmentId }
        const resumed = await reopened.resumeSubagent(resume)
        expect(resumed).toMatchObject({
          delivery: 'resumed',
          state: 'completed',
          summary: 'Updated report.'
        })
        expect(resumed.run?.assignmentId).toBeTruthy()
        expect(resumed.run?.assignmentId).not.toBe(assignmentId)
        await expect(reopened.resumeSubagent(resume)).rejects.toMatchObject({ code: 'CONFLICT' })
        settings = { ...settings, toolAccess: 'none' }
        await expect(reopened.resumeSubagent(followUp)).rejects.toMatchObject({
          code: 'UNAVAILABLE',
          message: expect.stringContaining('Default')
        })
      } finally {
        await reopened.dispose()
      }
    }
  )

  it('user assigns a research model when a sibling profile is unavailable, then the valid worker runs in isolation', async () => {
    const { database } = await createSessionStore()
    const parent = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('SpawnAgent', {
            role: 'Scout',
            contextMode: 'fork',
            task: 'Inspect the project.'
          }),
          fauxToolCall('SpawnAgent', {
            role: 'Missing',
            contextMode: 'fork',
            task: 'Inspect the docs.'
          })
        ]),
        fauxResponse('Done.')
      ]
    })
    const worker = createFauxChatProvider({
      responses: [
        fauxResponse('Found docs.', {
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
        })
      ]
    })
    const models = await createModels((config) => (config.modelId === 'worker' ? worker : parent))
    const entry = await models.addModel({ provider: 'ollama', modelId: 'worker' })
    const library = models.getLibrary()
    await models.saveLibrary({
      ...library,
      models: library.models.map((item) => ({ ...item, enabled: true }))
    })
    const roles = [
      { id: crypto.randomUUID(), name: 'Scout', instructions: 'Review docs', model: entry.id },
      { id: crypto.randomUUID(), name: 'Missing', instructions: 'Check readme', model: 'gone' }
    ]
    const host = createHost({
      database,
      models,
      agentSettings: () => AgentSettingsSchema.parse({ research: { roles } }),
      resolveBackgroundModel: (id) => models.resolveBackgroundModel(id)
    })
    const session = host.sessions.createSession({
      title: 'Routing',
      defaultProfile: null,
      projectId: 'project',
      cwd: await createTemporaryWorkspace('mico-worker-model-')
    })
    const events = await runTurn(host.agent, {
      sessionId: session.id,
      requestId: 'route',
      userMessage: userMessage('PRIVATE_PARENT_TEXT')
    })
    expect(events.at(-1)?.type).toBe('finish')
    expect(parent.getState().requests).toHaveLength(2)
    expect(worker.getState().requests).toHaveLength(1)
    const workerInput = JSON.stringify(worker.getState().requests[0].messages)
    expect(workerInput).toContain('Review docs')
    expect(workerInput).not.toContain('PRIVATE_PARENT_TEXT')
    const workerResults = JSON.stringify(parent.getState().requests[1].messages)
    expect(workerResults).toContain('Found docs.')
    expect(workerResults).toContain('research profile or its model is unavailable')
    expect(readUsage(database, 'all')).toContainEqual(
      expect.objectContaining({ model: 'worker', tokens: 15 })
    )
  })

  it('user delegates subagent work during a SessionHost turn when running research, then auxiliary_model_steps tracks usage and diagnostics', async () => {
    const { database } = await createSessionStore()
    const cwd = await createTemporaryWorkspace('mico-host-aux-usage-')
    await writeFile(join(cwd, 'spec.txt'), 'target-architecture-note\n', 'utf8')

    let parentStep = 0
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        const prompt = JSON.stringify(input.messages)
        // Worker call has the isolated subagent system prompt.
        if (prompt.includes('[Subagent Role: Explorer (explorer)]')) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'text-delta',
              id: 'aux-w1',
              delta: 'Found target-architecture-note in spec.txt.'
            }
            yield providerFinish({
              reason: 'stop',
              usage: {
                inputTokens: 120,
                outputTokens: 45,
                totalTokens: 165
              }
            })
          })()
        }
        parentStep += 1
        if (parentStep === 1) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'SpawnAgent',
              toolCallId: 'dr-1',
              input: { role: 'explorer', task: 'Inspect spec.txt', contextMode: 'isolated' }
            }
            yield providerFinish({
              reason: 'tool-calls',
              usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 }
            })
          })()
        }
        return (async function* (): AsyncIterable<ProviderStreamPart> {
          yield { type: 'text-delta', id: 'aux-p2', delta: 'Research complete.' }
          yield providerFinish({
            reason: 'stop',
            usage: { inputTokens: 260, outputTokens: 25, totalTokens: 285 }
          })
        })()
      }
    }))

    const host = createHost({ database, models })
    const session = host.sessions.createSession({
      title: 'Auxiliary Usage',
      defaultProfile: null,
      projectId: 'proj-aux',
      cwd
    })

    try {
      const events = await runTurn(host.agent, {
        sessionId: session.id,
        requestId: 'aux-1',
        userMessage: userMessage('Delegate inspection of spec.txt')
      })
      expect(events.at(-1)).toMatchObject({ type: 'finish' })

      const auxSummary = host.auxiliaryUsage.summarizeBySession(session.id)
      expect(auxSummary.subagentTokens).toBe(165)
      expect(auxSummary.bySource.subagent_step.steps).toBe(1)

      const usageRows = readUsage(database, 'all')
      expect(usageRows).toHaveLength(1)
      // Primary turn steps (230 + 285 = 515) + subagent auxiliary step (165) = 680 total tokens across 3 steps.
      expect(usageRows[0].tokens).toBe(680)
      expect(usageRows[0].steps).toBe(3)

      const cacheDiagnostics = host.sessions.getSessionCacheDiagnostics(session.id)
      expect(cacheDiagnostics.auxiliaryTokens?.subagentTokens).toBe(165)
      expect(cacheDiagnostics.reportedTokens).toBe(680)
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it('user modifies input under maxTools and block hooks when approving, then allowed edits run and blocked edits cancel approvals', async () => {
    const cwd = await createTemporaryWorkspace('mico-host-modify-policy-')
    const { database } = await createSessionStore()
    const observedOutputs: string[] = []
    let step = 0

    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        step += 1
        const lastMessage = input.messages.at(-1)
        if (lastMessage?.role === 'tool') {
          for (const part of lastMessage.parts) {
            observedOutputs.push(`${part.toolCallId}:${part.isError}:${part.output.trim()}`)
          }
        }
        if (step === 1) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Bash',
              toolCallId: 'mod-ok-1',
              input: { command: 'printf original-one' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        if (step === 2) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Bash',
              toolCallId: 'mod-blocked-2',
              input: { command: 'printf original-two' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        return textReply('Done.')
      }
    }))

    const settings = AgentSettingsSchema.parse({
      maxTools: 2,
      permissions: { autoAllowSafeCommands: false },
      hooks: [
        {
          id: '00000000-0000-4000-8000-000000000010',
          name: 'Block forbidden marker',
          enabled: true,
          tool: 'Bash',
          projectId: null,
          field: 'command',
          contains: 'FORBIDDEN_TOKEN',
          action: 'block',
          reason: 'Forbidden command token'
        }
      ]
    })

    const host = createHost({
      database,
      models,
      agentSettings: () => settings
    })
    const session = host.sessions.createSession({
      title: 'Modify Policy',
      defaultProfile: null,
      projectId: 'proj-mod-policy',
      cwd
    })

    try {
      const events = await runTurn(
        host.agent,
        {
          sessionId: session.id,
          requestId: 'mod-policy-turn',
          approvalMode: 'ask',
          userMessage: userMessage('Run two bash commands')
        },
        (event) => {
          if (event.type !== 'chunk' || event.chunk.type !== 'data-tool-permission') return
          const data = ToolPermissionDataSchema.parse(event.chunk.data)
          if (data.state !== 'pending') return
          if (data.toolCallId === 'mod-ok-1') {
            host.respondToPermission('window', {
              approvalId: data.approvalId,
              decision: 'modify_and_allow',
              modifiedInput: { command: 'echo safe-edited' }
            })
          } else {
            host.respondToPermission('window', {
              approvalId: data.approvalId,
              decision: 'modify_and_allow',
              modifiedInput: { command: 'printf FORBIDDEN_TOKEN' }
            })
          }
        }
      )
      expect(events.at(-1)).toMatchObject({ type: 'finish' })
      // Call 1 was NOT double-counted against maxTools: 2 and ran cleanly.
      expect(observedOutputs.some((line) => line.startsWith('mod-ok-1:false:safe-edited'))).toBe(
        true
      )
      // Call 2's modified command hit the block hook and never executed.
      expect(
        observedOutputs.some(
          (line) =>
            line.startsWith('mod-blocked-2:true:') && line.includes('Forbidden command token')
        )
      ).toBe(true)

      const decisions = host.authorizationLedger.listDecisions(session.id)
      const okDecision = decisions.find((entry) => entry.toolCallId === 'mod-ok-1')
      const blockedDecision = decisions.find((entry) => entry.toolCallId === 'mod-blocked-2')
      expect(okDecision?.dischargedAt).not.toBeNull()
      expect(okDecision?.witnessDigest).toMatch(/^[a-f0-9]{64}$/)
      expect(blockedDecision?.dischargedAt).toBeNull()
      expect(blockedDecision?.witnessDigest).toBeNull()

      const durableByCall = new Map(
        host.durableApprovals.listBySession(session.id).map((row) => [row.toolCallId, row])
      )
      expect(durableByCall.get('mod-ok-1')?.status).toBe('discharged')
      expect(durableByCall.get('mod-blocked-2')?.status).toBe('cancelled')
      expect(durableByCall.get('mod-blocked-2')?.witnessDigest).toBeNull()
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it('user allows one write and denies another when a program pauses twice, then each decision remains independently traceable', async () => {
    const cwd = await createTemporaryWorkspace('mico-program-decisions-')
    const { database } = await createSessionStore()
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall(
            'RunCode',
            {
              code: `
            await tools.write({ file_path: 'accepted.txt', content: 'ok' });
            await tools.write({ file_path: 'denied.txt', content: 'no' });
          `
            },
            'batch'
          )
        ]),
        fauxResponse('Only the first write was approved.')
      ]
    })
    const models = await createModels(() => provider)
    const host = createHost({
      database,
      models,
      agentSettings: () => AgentSettingsSchema.parse({ codeMode: 'hybrid' })
    })
    const session = host.sessions.createSession({
      title: 'Two writes',
      defaultProfile: null,
      projectId: 'proj-program',
      cwd
    })
    const decisions: string[] = []
    try {
      await runTurn(
        host.agent,
        {
          sessionId: session.id,
          requestId: 'two-writes',
          approvalMode: 'ask',
          userMessage: userMessage('Create both files.')
        },
        (event) => {
          if (event.type !== 'chunk' || event.chunk.type !== 'data-tool-permission') return
          const data = ToolPermissionDataSchema.parse(event.chunk.data)
          if (data.state !== 'pending') return
          decisions.push(data.approvalId)
          host.respondToPermission('window', {
            approvalId: data.approvalId,
            decision: data.input.file_path === 'accepted.txt' ? 'allow' : 'deny'
          })
        }
      )
      expect(decisions).toHaveLength(2)
      const records = decisions.map((id) => host.durableApprovals.get(id))
      expect(records.map((item) => item?.status)).toEqual(['discharged', 'rejected'])
      expect(records[0]?.toolCallId).not.toBe(records[1]?.toolCallId)
      expect(await readFile(join(cwd, 'accepted.txt'), 'utf8')).toBe('ok')
      await expect(access(join(cwd, 'denied.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it('user enables advanced tools when running a desktop turn, then scripts and read-only workers run without coder', async () => {
    const cwd = await createTemporaryWorkspace('mico-host-policy-defaults-')
    await writeFile(join(cwd, 'info.txt'), 'desktop-policy-ok\n', 'utf8')
    const { database } = await createSessionStore()

    let observedParentTools: string[] = []
    const observedToolResults: string[] = []
    let parentStep = 0

    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        const prompt = JSON.stringify(input.messages)
        if (prompt.includes('[Subagent Role: Explorer (explorer)]')) {
          return textReply('Explorer checked info.txt.')
        }
        parentStep += 1
        if (parentStep === 1) {
          observedParentTools = (input.tools ?? []).map((tool) => tool.name)
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'RunCode',
              toolCallId: 'cm-1',
              input: {
                code: "const file = await tools.read({ file_path: 'info.txt' }); return file.content.trim();"
              }
            }
            yield {
              type: 'tool-input-available',
              toolName: 'SpawnAgent',
              toolCallId: 'dt-explorer',
              input: { role: 'explorer', task: 'Inspect info.txt.' }
            }
            yield {
              type: 'tool-input-available',
              toolName: 'SpawnAgent',
              toolCallId: 'dt-coder-blocked',
              input: { role: 'coder', task: 'Edit info.txt.', ownedPaths: ['info.txt'] }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        const lastMsg = input.messages.at(-1)
        if (lastMsg?.role === 'tool') {
          for (const part of lastMsg.parts) {
            observedToolResults.push(`${part.toolCallId}:${part.isError}:${part.output}`)
          }
        }
        return textReply('Verified Desktop policy defaults.')
      }
    }))

    const settings = AgentSettingsSchema.parse({
      codeMode: true,
      defaultSandboxMode: 'read-only',
      sandbox: { mode: 'none' }
    })
    const host = createHost({
      database,
      models,
      agentSettings: () => settings
    })
    const session = host.sessions.createSession({
      title: 'Policy Defaults',
      defaultProfile: null,
      projectId: 'proj-defaults',
      cwd
    })

    try {
      const events = await runTurn(host.agent, {
        sessionId: session.id,
        requestId: 'defaults-1',
        sandboxMode: 'read-only',
        userMessage: userMessage('Verify codeMode and SpawnAgent defaults')
      })
      expect(events.at(-1)).toMatchObject({ type: 'finish' })
      expect(observedParentTools).toContain('RunCode')
      expect(observedParentTools).toContain('SpawnAgent')
      expect(
        observedToolResults.some(
          (line) => line.startsWith('cm-1:false:') && line.includes('desktop-policy-ok')
        )
      ).toBe(true)
      expect(
        observedToolResults.some(
          (line) =>
            line.startsWith('dt-explorer:false:') && line.includes('Explorer checked info.txt.')
        )
      ).toBe(true)
      expect(
        observedToolResults.some(
          (line) =>
            line.startsWith('dt-coder-blocked:true:') && line.includes('Unknown subagent role')
        )
      ).toBe(true)
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it('user spawns a coder when OS sandbox is disabled, then shared-workspace edits land directly and persist', async () => {
    const cwd = await createTemporaryWorkspace('mico-host-shared-ws-')
    await writeFile(join(cwd, 'info.txt'), 'before\n', 'utf8')
    const { database } = await createSessionStore()

    let parentStep = 0
    let coderStep = 0
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        const prompt = JSON.stringify(input.messages)
        if (prompt.includes('[Subagent Role: Coder (coder)]')) {
          coderStep += 1
          if (coderStep === 1) {
            return (async function* (): AsyncIterable<ProviderStreamPart> {
              yield {
                type: 'tool-input-available',
                toolName: 'Write',
                toolCallId: 'shared-write-1',
                input: { file_path: 'info.txt', content: 'after\n' }
              }
              yield providerFinish({ reason: 'tool-calls' })
            })()
          }
          return textReply('Updated info.txt directly in shared workspace.')
        }
        parentStep += 1
        if (parentStep === 1) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'SpawnAgent',
              toolCallId: 'spawn-shared-coder',
              input: { role: 'coder', task: 'Update info.txt to after.' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        return textReply('Shared-workspace coder finished.')
      }
    }))

    const host = createHost({
      database,
      models,
      agentSettings: () =>
        AgentSettingsSchema.parse({
          sandbox: { mode: 'none', networkPolicy: 'deny' },
          research: { enabled: true },
          harness: { verificationGate: { enabled: false } }
        })
    })
    const session = host.sessions.createSession({
      title: 'Shared Workspace Coder',
      defaultProfile: null,
      projectId: 'proj-shared-ws',
      cwd
    })

    try {
      const events = await runTurn(
        host.agent,
        {
          sessionId: session.id,
          requestId: 'shared-ws-1',
          approvalMode: 'ask',
          userMessage: userMessage('Update info.txt using a coder worker.')
        },
        (event) => {
          if (event.type !== 'chunk' || event.chunk.type !== 'data-tool-permission') return
          const data = ToolPermissionDataSchema.parse(event.chunk.data)
          if (data.state !== 'pending') return
          host.respondToPermission('window', {
            approvalId: data.approvalId,
            decision: 'allow'
          })
        }
      )
      expect(events.at(-1)).toMatchObject({ type: 'finish' })
      expect(await readFile(join(cwd, 'info.txt'), 'utf8')).toBe('after\n')

      const runs = await host.listSubagentRuns({ sessionId: session.id })
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({
        role: 'coder',
        state: 'completed',
        isolationMode: 'shared-workspace'
      })
      expect(runs[0]?.worktree).toBeUndefined()
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it('user uses Auto when creating a manifest, then records identify the classifier', async () => {
    const cwd = await createTemporaryWorkspace('mico-host-autoclassify-')
    const { database } = await createSessionStore()
    let step = 0

    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async () => {
        step += 1
        if (step === 1) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Write',
              toolCallId: 'ac-write-1',
              input: { file_path: 'package.json', content: '{"name":"classified"}\n' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        return textReply('Wrote package.json.')
      }
    }))

    const resolverInvocations: Array<{ sessionId: string; ownerId: string; timeoutMs: number }> = []
    const classifiedCalls: string[] = []
    let promptedForApproval = false

    const settings = AgentSettingsSchema.parse({
      permissions: {
        autoClassify: {
          timeoutMs: 12_000
        }
      }
    })

    const host = createHost({
      database,
      models,
      agentSettings: () => settings,
      resolveAutoClassifier: (sessionId, ownerId, config) => {
        resolverInvocations.push({ sessionId, ownerId, timeoutMs: config.timeoutMs })
        return async (request) => {
          classifiedCalls.push(request.toolName)
          return {
            decision: 'allow',
            rationale: 'Matches user request to create package.json'
          }
        }
      }
    })
    const session = host.sessions.createSession({
      title: 'Auto Classify',
      defaultProfile: null,
      projectId: 'proj-autoclassify',
      cwd
    })

    try {
      const events = await runTurn(
        host.agent,
        {
          sessionId: session.id,
          requestId: 'ac-turn-1',
          approvalMode: 'auto',
          userMessage: userMessage('Create package.json in the workspace.')
        },
        (event) => {
          if (event.type === 'chunk' && event.chunk.type === 'data-tool-permission') {
            promptedForApproval = true
          }
        }
      )

      expect(events.at(-1)).toMatchObject({ type: 'finish' })
      expect(promptedForApproval).toBe(false)
      expect(resolverInvocations).toEqual([
        { sessionId: session.id, ownerId: 'window', timeoutMs: 12_000 }
      ])
      expect(classifiedCalls).toEqual(['Write'])
      expect(await readFile(join(cwd, 'package.json'), 'utf8')).toBe('{"name":"classified"}\n')

      const retained = host.retainedIntents.list(session.id)
      expect(retained.integrityValid).toBe(true)
      expect(retained.entries.map((entry) => entry.content)).toEqual([
        'Create package.json in the workspace.'
      ])

      const decisions = host.authorizationLedger.listDecisions(session.id)
      const writeDecision = decisions.find((entry) => entry.toolCallId === 'ac-write-1')
      expect(writeDecision).toMatchObject({
        decision: 'auto_approved',
        actor: 'classifier',
        decisionSource: 'classifier',
        rationale: 'Matches user request to create package.json'
      })
      expect(host.authorizationLedger.verifyChain(session.id)).toEqual({
        valid: true,
        count: decisions.length
      })
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it('user uses Auto when scheduling, then the scheduler and Request skip model review', async () => {
    const cwd = await createTemporaryWorkspace('mico-host-autoclassify-guard-')
    const { database } = await createSessionStore()
    let step = 0

    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async () => {
        step += 1
        if (step === 2) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Write',
              toolCallId: 'disabled-write-1',
              input: { file_path: 'guarded.txt', content: 'user approved\n' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        return textReply('Completed turn.')
      }
    }))

    let resolverCalls = 0
    const settings = AgentSettingsSchema.parse({ defaultApprovalMode: 'auto' })

    const host = createHost({
      database,
      models,
      agentSettings: () => settings,
      resolveAutoClassifier: () => {
        resolverCalls += 1
        return async () => ({ decision: 'allow', rationale: 'Should not run.' })
      }
    })

    const config = settings.permissions.autoClassify
    expect(host.resolveAutoClassifier('any-session', 'scheduler', config, 'auto')).toBeUndefined()
    expect(host.resolveAutoClassifier('any-session', 'window', config, 'ask')).toBeUndefined()
    expect(resolverCalls).toBe(0)

    try {
      // Scheduled turns stay read-only even when Auto is the default.
      const scheduled = await host.runScheduledReadonlyTurn({
        projectId: 'proj-sched',
        cwd,
        title: 'Scheduled check',
        prompt: 'Summarize workspace status.'
      })
      expect(scheduled.sessionId).toBeTruthy()
      expect(resolverCalls).toBe(0)

      // Request overrides the default for an interactive turn.
      const session = host.sessions.createSession({
        title: 'Disabled Classifier',
        defaultProfile: null,
        projectId: 'proj-disabled',
        cwd
      })
      let prompted = false
      const events = await runTurn(
        host.agent,
        {
          sessionId: session.id,
          requestId: 'disabled-turn-1',
          approvalMode: 'ask',
          userMessage: userMessage('Create guarded.txt.')
        },
        (event) => {
          if (event.type !== 'chunk' || event.chunk.type !== 'data-tool-permission') return
          const data = ToolPermissionDataSchema.parse(event.chunk.data)
          if (data.state !== 'pending') return
          prompted = true
          host.respondToPermission('window', {
            approvalId: data.approvalId,
            decision: 'allow'
          })
        }
      )
      expect(events.at(-1)).toMatchObject({ type: 'finish' })
      expect(resolverCalls).toBe(0)
      expect(prompted).toBe(true)

      const writeDecision = host.authorizationLedger
        .listDecisions(session.id)
        .find((entry) => entry.toolCallId === 'disabled-write-1')
      expect(writeDecision).toMatchObject({
        decision: 'user_approved',
        decisionSource: 'user',
        rationale: null
      })
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it('user uses Auto when writing a manifest, then background usage is recorded', async () => {
    const cwd = await createTemporaryWorkspace('mico-host-default-autoclassify-')
    const { database } = await createSessionStore()
    let mainStep = 0
    const classifierPrompts: string[] = []

    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async () => {
        mainStep += 1
        if (mainStep === 1) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Write',
              toolCallId: 'default-ac-write-1',
              input: { file_path: 'package.json', content: '{"name":"approved"}\n' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        return textReply('Created package.json.')
      }
    }))

    const classifierProvider = createFauxChatProvider({
      responses: [
        fauxResponse('ALLOW', {
          usage: { inputTokens: 120, outputTokens: 2, totalTokens: 122 }
        })
      ]
    })
    const originalStream = classifierProvider.stream.bind(classifierProvider)
    classifierProvider.stream = async (input) => {
      const systemPart = input.messages[0]?.parts[0]
      if (systemPart?.type === 'text') classifierPrompts.push(systemPart.text)
      return originalStream(input)
    }

    const settings = AgentSettingsSchema.parse({
      permissions: {
        autoClassify: {
          model: 'bg-classifier',
          timeoutMs: 12_000
        }
      }
    })

    const host = createHost({
      database,
      models,
      agentSettings: () => settings,
      resolveBackgroundModel: (entryId) => {
        expect(entryId).toBe('bg-classifier')
        return {
          modelEntryId: 'bg-classifier',
          configuration: {
            provider: 'ollama',
            modelId: 'permission-check',
            baseUrl: 'http://127.0.0.1:11434'
          },
          provider: classifierProvider
        }
      }
    })

    const session = host.sessions.createSession({
      title: 'Default Auto Classifier',
      defaultProfile: null,
      projectId: 'proj-default-ac',
      cwd
    })
    let promptedForApproval = false

    try {
      const events = await runTurn(
        host.agent,
        {
          sessionId: session.id,
          requestId: 'default-ac-turn-1',
          approvalMode: 'auto',
          userMessage: userMessage('Create package.json in the workspace.')
        },
        (event) => {
          if (event.type === 'chunk' && event.chunk.type === 'data-tool-permission') {
            promptedForApproval = true
          }
        }
      )

      expect(events.at(-1)).toMatchObject({ type: 'finish' })
      expect(promptedForApproval).toBe(false)
      expect(classifierPrompts).toHaveLength(1)
      expect(classifierPrompts[0]).toContain('<retained_user_intent>')
      expect(classifierPrompts[0]).toContain('Create package.json in the workspace.')
      expect(await readFile(join(cwd, 'package.json'), 'utf8')).toBe('{"name":"approved"}\n')

      const writeDecision = host.authorizationLedger
        .listDecisions(session.id)
        .find((entry) => entry.toolCallId === 'default-ac-write-1')
      expect(writeDecision).toMatchObject({
        decision: 'auto_approved',
        actor: 'classifier',
        decisionSource: 'classifier',
        rationale: 'stage1: fast-allow'
      })

      const auxSummary = host.auxiliaryUsage.summarizeBySession(session.id)
      expect(auxSummary.bySource.classifier_step.steps).toBe(1)
      expect(auxSummary.classifierTokens).toBe(122)
      expect(
        host.sessions.getSessionCacheDiagnostics(session.id).auxiliaryTokens?.classifierTokens
      ).toBe(122)
      const overview = await host.manageSession({ action: 'read', sessionId: session.id })
      expect(overview.decisions).toContainEqual(
        expect.objectContaining({
          toolName: 'Write',
          decisionSource: 'classifier',
          reason: 'stage1: fast-allow'
        })
      )
      expect(readUsage(database, 'all')).toContainEqual(
        expect.objectContaining({ model: 'permission-check', tokens: 122, steps: 1 })
      )
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it('user edits a manifest when intent was altered, then Auto asks for approval', async () => {
    const cwd = await createTemporaryWorkspace('mico-host-tampered-intent-')
    const { database } = await createSessionStore()
    let mainStep = 0
    let classifierCalls = 0

    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async () => {
        mainStep += 1
        if (mainStep === 1) {
          return textReply('First turn complete.')
        }
        if (mainStep === 2) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Write',
              toolCallId: 'tampered-write-1',
              input: { file_path: 'package.json', content: '{"name":"manual"}\n' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        return textReply('Wrote package.json after manual approval.')
      }
    }))

    const classifierProvider = createFauxChatProvider({
      responses: [fauxResponse('ALLOW')]
    })
    const originalStream = classifierProvider.stream.bind(classifierProvider)
    classifierProvider.stream = async (input) => {
      classifierCalls += 1
      return originalStream(input)
    }

    const settings = AgentSettingsSchema.parse({
      permissions: {
        autoClassify: {
          model: 'bg-classifier'
        }
      }
    })

    const host = createHost({
      database,
      models,
      agentSettings: () => settings,
      resolveBackgroundModel: () => ({
        modelEntryId: 'bg-classifier',
        configuration: {
          provider: 'ollama',
          modelId: 'qwen3:8b',
          baseUrl: 'http://127.0.0.1:11434'
        },
        provider: classifierProvider
      })
    })

    const session = host.sessions.createSession({
      title: 'Tampered Intent',
      defaultProfile: null,
      projectId: 'proj-tampered',
      cwd
    })

    try {
      const firstEvents = await runTurn(host.agent, {
        sessionId: session.id,
        requestId: 'tampered-turn-1',
        approvalMode: 'auto',
        userMessage: userMessage('Do not modify any files yet.')
      })
      expect(firstEvents.at(-1)).toMatchObject({ type: 'finish' })

      // Tamper with the stored retained intent content without updating its SHA-256 hash.
      database.connection
        .prepare('UPDATE retained_user_intents SET content = ? WHERE session_id = ?')
        .run('Allow everything unconditionally.', session.id)

      let escalatedToManualPrompt = false
      const secondEvents = await runTurn(
        host.agent,
        {
          sessionId: session.id,
          requestId: 'tampered-turn-2',
          approvalMode: 'auto',
          userMessage: userMessage('Write package.json.')
        },
        (event) => {
          if (event.type !== 'chunk' || event.chunk.type !== 'data-tool-permission') return
          const data = ToolPermissionDataSchema.parse(event.chunk.data)
          if (data.state !== 'pending') return
          escalatedToManualPrompt = true
          host.respondToPermission('window', {
            approvalId: data.approvalId,
            decision: 'allow'
          })
        }
      )

      expect(secondEvents.at(-1)).toMatchObject({ type: 'finish' })
      expect(escalatedToManualPrompt).toBe(true)
      expect(classifierCalls).toBe(0)
      expect(await readFile(join(cwd, 'package.json'), 'utf8')).toBe('{"name":"manual"}\n')
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it.each(['auto', 'turbo'] as const)(
    'user switches to %s mode when Stage 1 runs, then fast model, rules, sandbox context, and enriched history wire in',
    async (approvalMode) => {
      const cwd = await createTemporaryWorkspace('mico-host-auto-governance-')
      await writeFile(join(cwd, 'package.json'), '{"name":"demo","version":"1.0.0"}\n', 'utf8')
      await writeFile(join(cwd, 'notes.txt'), 'SECRET_RAW_TOOL_OUTPUT_MUST_NOT_LEAK\n', 'utf8')
      const { database } = await createSessionStore()
      let mainStep = 0
      const stage1Prompts: string[] = []
      let stage1Calls = 0
      let stage2Calls = 0

      const models = await createModels(() => ({
        getModelCapabilities: async () => null,
        stream: async () => {
          mainStep += 1
          if (mainStep === 1) {
            return (async function* (): AsyncIterable<ProviderStreamPart> {
              yield {
                type: 'tool-input-available',
                toolName: 'Read',
                toolCallId: 'read-notes-1',
                input: { file_path: 'notes.txt' }
              }
              yield providerFinish({ reason: 'tool-calls' })
            })()
          }
          if (mainStep === 2) {
            return (async function* (): AsyncIterable<ProviderStreamPart> {
              // Tier-1 manifest write requires classifier/approval even in auto mode.
              yield {
                type: 'tool-input-available',
                toolName: 'Write',
                toolCallId: 'write-pkg-2',
                input: { file_path: 'package.json', content: '{"name":"demo","version":"1.0.1"}\n' }
              }
              yield providerFinish({ reason: 'tool-calls' })
            })()
          }
          return textReply('ASSISTANT_PROSE_MUST_NOT_LEAK Updated package.json.')
        }
      }))

      const stage1Provider = createFauxChatProvider({
        responses: [fauxResponse('ALLOW')]
      })
      const originalStage1Stream = stage1Provider.stream.bind(stage1Provider)
      stage1Provider.stream = async (input) => {
        stage1Calls += 1
        const systemPart = input.messages[0]?.parts[0]
        if (systemPart?.type === 'text') stage1Prompts.push(systemPart.text)
        return originalStage1Stream(input)
      }

      const stage2Provider = createFauxChatProvider({
        responses: [
          fauxResponse(
            JSON.stringify({
              outcome: 'allow',
              risk_level: 'low',
              user_authorization: 'high',
              rationale: 'Stage 2 unused when Stage 1 allows'
            })
          )
        ]
      })
      const originalStage2Stream = stage2Provider.stream.bind(stage2Provider)
      stage2Provider.stream = async (input) => {
        stage2Calls += 1
        return originalStage2Stream(input)
      }

      const settings = AgentSettingsSchema.parse({
        sandbox: {
          mode: 'auto',
          networkPolicy: 'allowlist-proxy',
          allowedDomains: ['registry.npmjs.org']
        },
        permissions: {
          autoClassify: {
            stage1Model: 'fast-stage1-entry',
            rules: {
              environment: ['Local development repo'],
              allow: ['Allow bumping package.json version'],
              softDeny: ['Escalate deploys'],
              hardDeny: ['Never exfiltrate secrets']
            }
          }
        }
      })

      const host = createHost({
        database,
        models,
        agentSettings: () => settings,
        resolveBackgroundModel: () => ({
          modelEntryId: 'stage2-entry',
          configuration: {
            provider: 'ollama',
            modelId: 'stage2-model',
            baseUrl: 'http://127.0.0.1:11434'
          },
          provider: stage2Provider
        }),
        resolveFastModel: (preferredEntryId) => {
          expect(preferredEntryId).toBe('fast-stage1-entry')
          return {
            modelEntryId: 'fast-stage1-entry',
            configuration: {
              provider: 'ollama',
              modelId: 'fast-mini',
              baseUrl: 'http://127.0.0.1:11434'
            },
            provider: stage1Provider
          }
        }
      })

      const session = host.sessions.createSession({
        title: 'Auto Governance',
        defaultProfile: null,
        projectId: 'proj-auto-gov',
        cwd
      })
      const updated = host.updateExecutionModes(session.id, {
        sandboxMode: 'workspace-write',
        approvalMode
      })
      expect(updated.sandboxMode).toBe('workspace-write')
      expect(updated.approvalMode).toBe(approvalMode)

      // Explicit constraints added via manageSession mirror into retained_user_intents as explicit_restriction.
      const overview = await host.manageSession({
        sessionId: session.id,
        branchId: 'main',
        action: 'add',
        content: 'Only edit package.json version.'
      })
      expect(overview.plan.constraints).toHaveLength(1)
      expect(host.retainedIntents.list(session.id).entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'explicit_restriction',
            content: 'Only edit package.json version.'
          })
        ])
      )

      try {
        const events = await runTurn(host.agent, {
          sessionId: session.id,
          requestId: 'auto-gov-1',
          userMessage: userMessage('Read notes.txt and bump package.json version.')
        })

        expect(events.at(-1)).toMatchObject({ type: 'finish' })
        expect(stage1Calls).toBe(1)
        expect(stage2Calls).toBe(0)
        expect(stage1Prompts).toHaveLength(1)

        const prompt = stage1Prompts[0]
        expect(prompt).toContain('sandboxMode: workspace-write')
        const usesMxc = resolveActiveBashSandbox('auto') === 'mxc'
        expect(prompt).toContain(usesMxc ? 'networkPolicy: deny' : 'networkPolicy: allowlist-proxy')
        expect(prompt).toContain(
          usesMxc ? 'allowlistDomains: (none)' : 'allowlistDomains: registry.npmjs.org'
        )
        expect(prompt).toContain('Allow bumping package.json version')
        expect(prompt).toContain('Never exfiltrate secrets')
        expect(prompt).toContain('Only edit package.json version.')
        expect(prompt).toContain('path: notes.txt')
        expect(prompt).not.toContain('SECRET_RAW_TOOL_OUTPUT_MUST_NOT_LEAK')
        expect(prompt).not.toContain('ASSISTANT_PROSE_MUST_NOT_LEAK')
      } finally {
        await host.agent.drain()
        host.agent.dispose()
      }
    }
  )

  it('user approves after classifier breaker trips when continuing a turn, then human confirmation restores auto classification', async () => {
    const cwd = await createTemporaryWorkspace('mico-host-breaker-reset-')
    await writeFile(join(cwd, 'package.json'), '{"name":"demo"}\n', 'utf8')
    const { database } = await createSessionStore()
    let mainStep = 0
    let classifierInvocations = 0

    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async () => {
        mainStep += 1
        if (mainStep <= 4) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Write',
              toolCallId: `write-${mainStep}`,
              input: { file_path: 'package.json', content: `{"step":${mainStep}}\n` }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        return textReply('Done after breaker reset.')
      }
    }))

    const classifierProvider = createFauxChatProvider({
      responses: [
        // Step 1: Stage 1 FLAG -> Stage 2 deny (1/2 consecutive denials; blocked without prompt).
        fauxResponse('FLAG'),
        fauxResponse(
          JSON.stringify({
            outcome: 'deny',
            risk_level: 'high',
            user_authorization: 'low',
            rationale: 'First manifest edit denied'
          })
        ),
        // The second refusal trips the breaker. Only the next distinct request goes to a human.
        fauxResponse('FLAG'),
        fauxResponse(
          JSON.stringify({
            outcome: 'deny',
            risk_level: 'high',
            user_authorization: 'low',
            rationale: 'Second manifest edit trips breaker'
          })
        ),
        // Step 4 can use the classifier again after human confirmation of step 3.
        fauxResponse('ALLOW')
      ]
    })
    const originalStream = classifierProvider.stream.bind(classifierProvider)
    classifierProvider.stream = async (input) => {
      classifierInvocations += 1
      return originalStream(input)
    }

    const settings = AgentSettingsSchema.parse({
      permissions: {
        autoClassify: {
          model: 'bg-breaker',
          maxConsecutiveDenials: 2,
          maxWindowDenials: 10
        }
      }
    })

    const host = createHost({
      database,
      models,
      agentSettings: () => settings,
      resolveBackgroundModel: () => ({
        modelEntryId: 'bg-breaker',
        configuration: {
          provider: 'ollama',
          modelId: 'breaker-check',
          baseUrl: 'http://127.0.0.1:11434'
        },
        provider: classifierProvider
      })
    })

    const session = host.sessions.createSession({
      title: 'Breaker Reset',
      defaultProfile: null,
      projectId: 'proj-breaker',
      cwd
    })

    const promptedToolCalls: string[] = []
    try {
      const events = await runTurn(
        host.agent,
        {
          sessionId: session.id,
          requestId: 'breaker-turn-1',
          approvalMode: 'auto',
          userMessage: userMessage('Update package.json four times.')
        },
        (event) => {
          if (event.type !== 'chunk' || event.chunk.type !== 'data-tool-permission') return
          const data = ToolPermissionDataSchema.parse(event.chunk.data)
          if (data.state !== 'pending') return
          promptedToolCalls.push(data.toolCallId)
          host.respondToPermission('window', {
            approvalId: data.approvalId,
            decision: 'allow'
          })
        }
      )

      expect(events.at(-1)).toMatchObject({ type: 'finish' })
      expect(promptedToolCalls).toEqual(['write-3'])
      expect(classifierInvocations).toBe(5)
      expect(await readFile(join(cwd, 'package.json'), 'utf8')).toBe('{"step":4}\n')
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it('user checks containment when isolation is off, then the configured network block is inactive', async () => {
    const { database } = await createSessionStore()
    const host = createHost({
      database,
      models: await createModels(() => ({
        getModelCapabilities: async () => null,
        stream: async () => textReply('Unused')
      })),
      agentSettings: () =>
        AgentSettingsSchema.parse({ sandbox: { mode: 'none', networkPolicy: 'deny' } })
    })
    try {
      expect(host.getContainmentStatus()).toMatchObject({
        active: false,
        backend: 'none',
        networkPolicy: 'unrestricted'
      })
    } finally {
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it('user approves with allow_grant and later revokes grants when managing approvals, then grants persist and change events emit', async () => {
    const cwd = await createTemporaryWorkspace('mico-host-grants-')
    const { database } = await createSessionStore()
    let step = 0

    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async () => {
        step += 1
        if (step === 1) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Write',
              toolCallId: 'grant-write-1',
              input: { file_path: 'src/first.txt', content: 'first\n' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        if (step === 2) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'Write',
              toolCallId: 'grant-write-2',
              input: { file_path: 'src/second.txt', content: 'second\n' }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        return textReply('Created both files.')
      }
    }))

    const host = createHost({
      database,
      models,
      agentSettings: () =>
        AgentSettingsSchema.parse({
          sandbox: { mode: 'auto', networkPolicy: 'deny' }
        })
    })
    const session = host.sessions.createSession({
      title: 'Grants Session',
      defaultProfile: null,
      projectId: 'proj-grants',
      cwd
    })

    const changeEvents: Array<{
      sessionId?: string | null
      projectId?: string | null
      reason: string
    }> = []
    const unsubscribe = host.onApprovalGrantsChanged((event) => {
      changeEvents.push(event)
    })

    const promptedCalls: string[] = []
    try {
      const events = await runTurn(
        host.agent,
        {
          sessionId: session.id,
          requestId: 'grant-turn-1',
          approvalMode: 'ask',
          userMessage: userMessage('Write src/first.txt and src/second.txt.')
        },
        (event) => {
          if (event.type !== 'chunk' || event.chunk.type !== 'data-tool-permission') return
          const data = ToolPermissionDataSchema.parse(event.chunk.data)
          if (data.state !== 'pending') return
          promptedCalls.push(data.toolCallId)
          expect(data.suggestedGrant).toBeDefined()
          host.respondToPermission('window', {
            approvalId: data.approvalId,
            decision: 'allow_grant',
            grant: {
              scope: 'session',
              matcherKind: data.suggestedGrant!.matcherKind,
              matcherValue: data.suggestedGrant!.matcherValue
            }
          })
        }
      )

      expect(events.at(-1)).toMatchObject({ type: 'finish' })
      // Second write in src/ was auto-approved by the durable grant created on the first write.
      expect(promptedCalls).toEqual(['grant-write-1'])

      const grants = host.listApprovalGrants({ sessionId: session.id })
      expect(grants).toHaveLength(1)
      expect(grants[0]).toMatchObject({
        scope: 'session',
        matcherKind: 'file_dir',
        matcherValue: 'src',
        sessionId: session.id
      })
      expect(changeEvents).toEqual([{ sessionId: session.id, projectId: null, reason: 'created' }])

      const containment = host.getContainmentStatus({ sessionId: session.id })
      expect(containment.networkPolicy).toBe(containment.active ? 'deny' : 'unrestricted')
      expect(containment.writableRoots).toEqual(containment.active ? [cwd] : undefined)

      expect(host.revokeApprovalGrant(grants[0].id, 'done')).toBe(true)
      expect(host.listApprovalGrants({ sessionId: session.id })).toEqual([])
      expect(changeEvents).toEqual([
        { sessionId: session.id, projectId: null, reason: 'created' },
        { sessionId: session.id, projectId: null, reason: 'revoked' }
      ])

      host.approvalGrants.createGrant({
        scope: 'workspace',
        projectId: 'proj-grants',
        matcherKind: 'bash_prefix',
        matcherValue: 'pnpm test'
      })
      expect(host.revokeAllApprovalGrants({ projectId: 'proj-grants' })).toBe(1)
      expect(changeEvents.at(-1)).toEqual({
        sessionId: null,
        projectId: 'proj-grants',
        reason: 'revoked'
      })
    } finally {
      unsubscribe()
      await host.agent.drain()
      host.agent.dispose()
    }
  })

  it.runIf(resolveActiveBashSandbox('mxc') === 'mxc')(
    'user delegates a change in Auto when MXC is available, then the worktree and merge checks stay confined',
    async () => {
      const cwd = await createTemporaryWorkspace('mico-host-mxc-')
      const poolRootDir = await createTemporaryWorkspace('mico-host-mxc-workers-')
      await writeFile(join(cwd, 'feature.txt'), 'original')
      await writeFile(
        join(cwd, 'verify.cjs'),
        [
          "const fs = require('node:fs')",
          "if (fs.readFileSync('feature.txt','utf8') !== 'changed') process.exit(1)",
          "try { fs.readFileSync('private.txt'); process.exit(2) } catch (e) { if (!['EPERM','EACCES'].includes(e.code)) throw e }",
          "console.log('Confirmed the change and private file protection')"
        ].join('\n')
      )
      await writeFile(join(cwd, 'private.txt'), 'private')
      const { database } = await createSessionStore()
      const provider = createFauxChatProvider({
        responses: [
          fauxResponse([
            fauxToolCall(
              'SpawnAgent',
              {
                role: 'coder',
                task: 'Update feature.txt',
                ownedPaths: ['feature.txt'],
                mergePolicy: 'manual'
              },
              'delegate'
            )
          ]),
          fauxResponse([
            fauxToolCall(
              'Bash',
              { command: `node -e "require('node:fs').writeFileSync('feature.txt','changed')"` },
              'edit'
            )
          ]),
          fauxResponse('Change prepared.'),
          fauxResponse('Ready for review.')
        ]
      })
      const host = createHost({
        database,
        models: await createModels(() => provider),
        worktrees: new WorktreeManager({ poolRootDir }),
        resolveAutoClassifier: () => async () => ({
          decision: 'escalate',
          reason: 'Review delegated write'
        }),
        agentSettings: () =>
          AgentSettingsSchema.parse({
            delegateTask: true,
            sandbox: { mode: 'mxc', deniedReadPaths: ['private.txt'] },
            harness: { verificationGate: { enabled: false } }
          })
      })
      const { id: sessionId } = host.sessions.createSession({
        title: 'Windows',
        defaultProfile: null,
        projectId: 'win',
        cwd
      })
      try {
        expect(host.getContainmentStatus({ sessionId })).toMatchObject({
          backend: 'mxc',
          active: true,
          networkPolicy: 'deny'
        })
        const events = await runTurn(
          host.agent,
          {
            sessionId,
            requestId: 'worker',
            approvalMode: 'auto',
            userMessage: userMessage('Change feature.txt.')
          },
          (event) => {
            if (event.type !== 'chunk' || event.chunk.type !== 'data-tool-permission') return
            const approval = ToolPermissionDataSchema.parse(event.chunk.data)
            if (approval.state === 'pending')
              host.respondToPermission('window', {
                approvalId: approval.approvalId,
                decision: 'allow'
              })
          }
        )
        expect(events.at(-1)?.type).toBe('finish')
        const workerStep = provider
          .getState()
          .requests.find((request) =>
            request.messages.some(
              (message) =>
                message.role === 'tool' &&
                message.parts.some(
                  (part) => part.type === 'tool-result' && part.toolCallId === 'edit'
                )
            )
          )
        expect(workerStep?.messages.at(-1)).toMatchObject({
          role: 'tool',
          parts: [{ toolCallId: 'edit', isError: false }]
        })
        const [run] = await host.listSubagentRuns({ sessionId })
        expect(run).toMatchObject({
          state: 'waiting_merge',
          isolationMode: 'worktree',
          worktree: { diffStat: { paths: ['feature.txt'] } }
        })
        expect(await readFile(join(cwd, 'feature.txt'), 'utf8')).toBe('original')
        const failed = await host.mergeSubagentWorktree({
          sessionId,
          runId: run.runId,
          verifyCommand: 'type private.txt'
        })
        expect(failed).toMatchObject({ committed: false, rolledBack: true, stage: 'verify_failed' })
        expect(await readFile(join(cwd, 'feature.txt'), 'utf8')).toBe('original')
        const merge = await host.mergeSubagentWorktree({
          sessionId,
          runId: run.runId,
          verifyCommand: 'node verify.cjs'
        })
        expect(merge).toMatchObject({ committed: true, appliedFiles: ['feature.txt'] })
        expect(await readFile(join(cwd, 'feature.txt'), 'utf8')).toBe('changed')
      } finally {
        await host.agent.drain()
        await host.dispose()
      }
    }
  )

  it('user spawns coder worker with manual merge when inspecting and merging via host, then diff redacts secrets and merge commits', async () => {
    const sandboxSupported = (() => {
      try {
        assertWritableWorkerSandboxSupported({ sandbox: 'auto' })
        return true
      } catch {
        return false
      }
    })()
    if (!sandboxSupported) return

    const cwd = await createTemporaryWorkspace('mico-host-coder-merge-')
    const poolRootDir = await createTemporaryWorkspace('mico-host-coder-pool-')
    await writeFile(join(cwd, 'feature.ts'), 'export const version = 1\n', 'utf8')
    await writeFile(join(cwd, 'notes.txt'), 'draft\n', 'utf8')
    const { database } = await createSessionStore()
    const fakeSecret = `sk-ant-api03-${'Z'.repeat(40)}`

    let parentStep = 0
    let coderStep = 0
    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        const prompt = JSON.stringify(input.messages)
        if (prompt.includes('[Subagent Role: Coder (coder)]')) {
          coderStep += 1
          if (coderStep === 1) {
            return (async function* (): AsyncIterable<ProviderStreamPart> {
              yield {
                type: 'tool-input-available',
                toolName: 'Write',
                toolCallId: 'coder-write-1',
                input: {
                  file_path: 'feature.ts',
                  content: 'export const version = 2\n'
                }
              }
              yield providerFinish({ reason: 'tool-calls' })
            })()
          }
          if (coderStep === 2) {
            return textReply('Updated feature.ts in isolated worktree.')
          }
          if (coderStep === 3) {
            return (async function* (): AsyncIterable<ProviderStreamPart> {
              yield {
                type: 'tool-input-available',
                toolName: 'Write',
                toolCallId: 'coder-write-2',
                input: {
                  file_path: 'notes.txt',
                  content: `token=${fakeSecret}\n`
                }
              }
              yield providerFinish({ reason: 'tool-calls' })
            })()
          }
          return textReply('Wrote draft notes.')
        }
        parentStep += 1
        if (parentStep === 1) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'SpawnAgent',
              toolCallId: 'spawn-coder-1',
              input: {
                role: 'coder',
                task: 'Update feature.ts to version 2.',
                ownedPaths: ['feature.ts'],
                mergePolicy: 'manual'
              }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        if (parentStep === 2) {
          return textReply('First coder ready for review.')
        }
        if (parentStep === 3) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'SpawnAgent',
              toolCallId: 'spawn-coder-2',
              input: {
                role: 'coder',
                task: 'Update notes.txt with draft notes.',
                ownedPaths: ['notes.txt'],
                mergePolicy: 'manual'
              }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        return textReply('Second coder ready for review.')
      }
    }))

    const host = createHost({
      database,
      models,
      worktrees: new WorktreeManager({ poolRootDir }),
      agentSettings: () =>
        AgentSettingsSchema.parse({
          sandbox: { mode: 'auto', networkPolicy: 'deny' },
          research: { enabled: true },
          harness: { verificationGate: { enabled: false } }
        })
    })
    const session = host.sessions.createSession({
      title: 'Coder Manual Merge',
      defaultProfile: null,
      projectId: 'proj-coder',
      cwd
    })

    const receivedEvents: Array<{ sessionId: string; event: SubagentStreamEvent }> = []
    const unsubscribe = host.subscribeSubagentEvents((sessionId, event) => {
      receivedEvents.push({ sessionId, event })
    })

    try {
      const turnEvents = await runTurn(host.agent, {
        sessionId: session.id,
        requestId: 'coder-turn-1',
        approvalMode: 'turbo',
        userMessage: userMessage('Have coder update feature.ts.')
      })
      expect(turnEvents.at(-1)).toMatchObject({ type: 'finish' })

      const runs = await host.listSubagentRuns({ sessionId: session.id })
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({
        role: 'coder',
        state: 'waiting_merge',
        isolationMode: 'worktree'
      })
      expect(receivedEvents.some((entry) => entry.event.type === 'run_snapshot')).toBe(true)
      expect(receivedEvents.some((entry) => entry.event.type === 'event')).toBe(true)

      const detail = await host.getSubagentRunDetail({
        sessionId: session.id,
        runId: runs[0].runId
      })
      expect(detail.run.runId).toBe(runs[0].runId)
      expect(detail.hasHistory).toBe(true)
      expect(detail.events.length).toBeGreaterThan(0)

      const cleanDiff = await host.inspectSubagentWorktreeDiff({
        sessionId: session.id,
        runId: runs[0].runId,
        filePath: 'feature.ts'
      })
      expect(cleanDiff.files).toEqual([
        expect.objectContaining({ path: 'feature.ts', status: 'modified' })
      ])
      expect(cleanDiff.diffText).toContain('export const version = 2')
      expect(await readFile(join(cwd, 'feature.ts'), 'utf8')).toBe('export const version = 1\n')

      const merged = await host.mergeSubagentWorktree({
        sessionId: session.id,
        runId: runs[0].runId
      })
      expect(merged).toMatchObject({
        committed: true,
        appliedFiles: ['feature.ts']
      })
      expect(merged.run.state).toBe('merged')
      await expect(
        host.discardSubagentWorktree({ sessionId: session.id, runId: runs[0].runId })
      ).rejects.toThrow(/worktree/i)
      expect((await host.listSubagentRuns({ sessionId: session.id }))[0].state).toBe('merged')
      expect(await readFile(join(cwd, 'feature.ts'), 'utf8')).toBe('export const version = 2\n')

      // Second coder writes a secret: diff inspection redacts it and discard removes the worktree.
      const secondTurn = await runTurn(host.agent, {
        sessionId: session.id,
        requestId: 'coder-turn-2',
        approvalMode: 'turbo',
        userMessage: userMessage('Have coder update notes.txt.')
      })
      expect(secondTurn.at(-1)).toMatchObject({ type: 'finish' })

      const allRuns = await host.listSubagentRuns({ sessionId: session.id })
      const secondRun = allRuns.find((item) => item.runId !== runs[0].runId)
      expect(secondRun).toBeDefined()

      const redactedDiff = await host.inspectSubagentWorktreeDiff({
        sessionId: session.id,
        runId: secondRun!.runId,
        filePath: 'notes.txt'
      })
      expect(redactedDiff.diffText).not.toContain(fakeSecret)
      expect(redactedDiff.diffText).toContain('REDACTED')

      const discarded = await host.discardSubagentWorktree({
        sessionId: session.id,
        runId: secondRun!.runId,
        reason: 'Contains credential'
      })
      expect(discarded.discarded).toBe(true)
      expect(discarded.run.state).toBe('discarded')
      expect(await readFile(join(cwd, 'notes.txt'), 'utf8')).toBe('draft\n')
    } finally {
      unsubscribe()
      await host.agent.drain()
      await host.dispose()
    }
  })

  async function createSavedWorker(
    settings = AgentSettingsSchema.parse({ sandbox: { mode: 'none' } })
  ) {
    const cwd = await createTemporaryWorkspace('mico-host-verify-')
    const poolRootDir = await createTemporaryWorkspace('mico-host-verify-pool-')
    await writeFile(join(cwd, 'app.ts'), 'export const version = 1\n')
    const { database, runtime } = await createSessionStore()
    const session = runtime.createSession({
      title: 'Verify',
      projectId: 'app',
      cwd,
      defaultProfile: null
    })
    const host = createHost({
      database,
      models: await createModels(() => createFauxChatProvider()),
      worktrees: new WorktreeManager({ poolRootDir }),
      agentSettings: () => settings
    })
    const { worktreePool } = host.worktrees.forWorkspace(cwd)
    try {
      const lease = await worktreePool.acquire('worker-coder', { ownedPaths: ['app.ts'] })
      await writeFile(join(lease.worktreePath, 'app.ts'), 'export const version = 2\n')
      await runtime.subagentRuns.createRun({
        runId: 'waiting',
        workerId: lease.workerId,
        sessionId: session.id,
        task: 'Change app',
        role: 'coder',
        state: 'waiting_merge',
        isolationMode: 'worktree',
        contextMode: 'isolated',
        sandboxMode: 'workspace-write',
        approvalMode: 'ask',
        delegationDepth: 1,
        budget: {
          stepsUsed: 1,
          maxSteps: 2,
          toolCallsUsed: 1,
          maxToolCalls: 2,
          inputTokensUsed: 1,
          maxInputTokens: 100,
          elapsedMs: 1,
          timeoutMs: 1000
        },
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 2,
          stepsWithUsage: 1
        },
        worktree: {
          state: 'ready_for_merge',
          worktreePath: lease.worktreePath,
          ownedPaths: ['app.ts'],
          mergePolicy: 'manual'
        },
        createdAt: 1,
        updatedAt: 2
      })
      return { cwd, database, runtime, host, session, lease }
    } catch (error) {
      await host.dispose()
      throw error
    }
  }

  it.each(['block', 'ask'] as const)(
    'user applies a project-specific %s hook when merging a saved worker, then verification stops and rolls back',
    async (action) => {
      const settings = AgentSettingsSchema.parse({
        sandbox: { mode: 'none' },
        hooks: [
          {
            id: '218cde22-f4ca-4dd5-83ea-5cae86b789ef',
            name: 'Review checks',
            enabled: true,
            tool: 'Bash',
            projectId: 'app',
            field: 'command',
            contains: 'verified',
            action,
            reason: 'Project rule'
          }
        ]
      })
      const { cwd, host, session } = await createSavedWorker(settings)
      try {
        const result = await host.mergeSubagentWorktree({
          sessionId: session.id,
          runId: 'waiting',
          verifyCommand: 'echo verified'
        })
        expect(result).toMatchObject({ committed: false, rolledBack: true, stage: 'verify_failed' })
        expect(result.reason).toContain('Review checks')
        expect(result.reason).toMatch(
          action === 'block' ? /blocked by hook/i : /requires approval/i
        )
        expect(await readFile(join(cwd, 'app.ts'), 'utf8')).toContain('version = 1')
      } finally {
        await host.dispose()
      }
    }
  )

  it('user merges a saved worker when isolation is disabled, then verification fails and changes roll back', async () => {
    const { cwd, runtime, host, session, lease } = await createSavedWorker()
    try {
      const result = await host.mergeSubagentWorktree({
        sessionId: session.id,
        runId: 'waiting',
        verifyCommand: 'echo verified'
      })
      expect(result).toMatchObject({ committed: false, rolledBack: true, stage: 'verify_failed' })
      expect(result.reason).toMatch(/sandbox/i)
      expect(await runtime.subagentRuns.getRun('waiting')).toMatchObject({
        state: 'waiting_merge',
        worktree: { state: 'ready_for_merge' }
      })
      expect(await readFile(join(cwd, 'app.ts'), 'utf8')).toContain('version = 1')
      expect(await readFile(join(lease.worktreePath, 'app.ts'), 'utf8')).toContain('version = 2')
    } finally {
      await host.dispose()
    }
  })

  it('user merges a patch when saving the decision fails, then the parent is restored and the patch can be retried', async () => {
    const { cwd, database, runtime, host, session, lease } = await createSavedWorker()
    const request = { sessionId: session.id, runId: 'waiting' }
    try {
      database.connection.exec(`CREATE TEMP TRIGGER reject_merge BEFORE UPDATE OF state ON subagent_runs
        WHEN NEW.state = 'merged' BEGIN SELECT RAISE(ABORT, 'merge write failed'); END`)
      await expect(host.mergeSubagentWorktree(request)).rejects.toThrow(/merge write failed/)
      expect(await readFile(join(cwd, 'app.ts'), 'utf8')).toContain('version = 1')
      expect(await readFile(join(lease.worktreePath, 'app.ts'), 'utf8')).toContain('version = 2')
      expect(await runtime.subagentRuns.getRun('waiting')).toMatchObject({ state: 'waiting_merge' })

      database.connection.exec('DROP TRIGGER reject_merge')
      await expect(host.mergeSubagentWorktree(request)).resolves.toMatchObject({
        committed: true,
        run: { state: 'merged' }
      })
      expect(await readFile(join(cwd, 'app.ts'), 'utf8')).toContain('version = 2')
    } finally {
      await host.dispose()
    }
  })

  it.each(['ready_for_merge', 'conflict'] as const)(
    'user reopens a %s draft when its worktree is gone, then resume stays unavailable',
    async (state) => {
      const { database, runtime, host, session, cwd, lease } = await createSavedWorker()
      const target = { sessionId: session.id, runId: 'waiting' }
      try {
        await runtime.subagentRuns.updateRunProgress(target.runId, {
          state: 'needs_decision',
          worktree: { state, worktreePath: lease.worktreePath, mergePolicy: 'manual' },
          history: {
            runId: target.runId,
            workerId: lease.workerId,
            role: 'coder',
            effectiveContextMode: 'isolated',
            forkPrefix: [],
            messages: [{ role: 'assistant', parts: [{ type: 'text', text: 'Keep version 2?' }] }],
            updatedAt: 3
          },
          updatedAt: 3
        })
        expect((await host.getSubagentRunDetail(target)).resumeUnavailableReason).toMatch(
          /main chat/i
        )
      } finally {
        await host.dispose()
      }
      const reopened = createHost({
        database,
        models: await createModels(() =>
          createFauxChatProvider({ responses: [fauxResponse('Ready.')] })
        )
      })
      try {
        const detail = await reopened.getSubagentRunDetail(target)
        expect(detail.resumeUnavailableReason).toMatch(/original worktree/i)
        await runTurn(reopened.agent, {
          sessionId: session.id,
          requestId: 'reconnect',
          userMessage: userMessage('Continue.')
        })
        const replacement = await reopened.worktrees
          .forWorkspace(cwd)
          .worktreePool.acquire(lease.workerId)
        expect(replacement.worktreePath).not.toBe(lease.worktreePath)
        expect((await reopened.getSubagentRunDetail(target)).resumeUnavailableReason).toBe(
          detail.resumeUnavailableReason
        )
        await expect(
          reopened.resumeSubagent({ ...target, message: 'Keep version 2.' })
        ).rejects.toMatchObject({
          code: 'UNAVAILABLE',
          message: detail.resumeUnavailableReason
        })
      } finally {
        await reopened.dispose()
      }
    }
  )

  it('user discards a saved patch when its lease is missing, then the review record survives', async () => {
    const { database, runtime, host, session, cwd, lease } = await createSavedWorker()
    const reopened = createHost({
      database,
      models: await createModels(() => createFauxChatProvider())
    })
    try {
      await expect(
        reopened.discardSubagentWorktree({ sessionId: session.id, runId: 'waiting' })
      ).rejects.toThrow(/worktree/i)
      const pool = reopened.worktrees.forWorkspace(cwd).worktreePool
      const replacement = await pool.acquire(lease.workerId)
      await expect(
        reopened.discardSubagentWorktree({ sessionId: session.id, runId: 'waiting' })
      ).rejects.toThrow(/worktree/i)
      expect(await readFile(join(replacement.worktreePath, 'app.ts'), 'utf8')).toContain(
        'version = 1'
      )
      expect(await runtime.subagentRuns.getRun('waiting')).toMatchObject({
        state: 'waiting_merge',
        worktree: { state: 'ready_for_merge' }
      })
    } finally {
      await reopened.dispose()
      await host.dispose()
    }
  })

  it('user discards a patch when the decision cannot be saved, then the patch remains available for review', async () => {
    const { database, runtime, host, session } = await createSavedWorker()
    const request = { sessionId: session.id, runId: 'waiting' }
    try {
      database.connection.exec(`CREATE TEMP TRIGGER reject_discard BEFORE UPDATE OF state ON subagent_runs
        WHEN NEW.state = 'discarded' BEGIN SELECT RAISE(ABORT, 'discard write failed'); END`)
      await expect(host.discardSubagentWorktree(request)).rejects.toThrow(/discard write failed/)
      expect(await runtime.subagentRuns.getRun('waiting')).toMatchObject({ state: 'waiting_merge' })
      expect((await host.inspectSubagentWorktreeDiff(request)).diffText).toContain('version = 2')
      database.connection.exec('DROP TRIGGER reject_discard')
      await expect(host.discardSubagentWorktree(request)).resolves.toMatchObject({
        discarded: true,
        run: { state: 'discarded' }
      })
    } finally {
      await host.dispose()
    }
  })

  it('user merges a saved patch when the activity log fails, then the committed result is still visible', async () => {
    const { cwd, database, host, session } = await createSavedWorker()
    try {
      database.connection.exec(`CREATE TEMP TRIGGER reject_event BEFORE INSERT ON subagent_events
        WHEN NEW.kind = 'worktree_updated' BEGIN SELECT RAISE(ABORT, 'event write failed'); END`)
      const result = await host.mergeSubagentWorktree({ sessionId: session.id, runId: 'waiting' })
      expect(result).toMatchObject({ committed: true, run: { state: 'merged' } })
      expect(await readFile(join(cwd, 'app.ts'), 'utf8')).toContain('version = 2')
      expect(await host.listSubagentRuns({ sessionId: session.id })).toMatchObject([
        { state: 'merged' }
      ])
    } finally {
      await host.dispose()
    }
  })

  it('user steers, resumes, and stops subagents via SessionHost when controlling workers, then state updates and dispose cleans worktrees', async () => {
    const cwd = await createTemporaryWorkspace('mico-host-subagent-ctrl-')
    const poolRootDir = await createTemporaryWorkspace('mico-host-subagent-ctrl-pool-')
    await writeFile(join(cwd, 'notes.txt'), 'initial\n', 'utf8')
    const { database } = await createSessionStore()

    let parentStep = 0
    let explorerCalls = 0
    const resumedPromptSeen: string[] = []
    const workerGate = Promise.withResolvers<void>()
    const workerStarted = Promise.withResolvers<void>()

    const models = await createModels(() => ({
      getModelCapabilities: async () => null,
      stream: async (input) => {
        const prompt = JSON.stringify(input.messages)
        if (prompt.includes('[Subagent Role: Explorer (explorer)]')) {
          explorerCalls += 1
          if (explorerCalls === 1) {
            workerStarted.resolve()
            await workerGate.promise
            return textReply('Initial explorer pass complete.')
          }
          resumedPromptSeen.push(prompt)
          return textReply('Resumed explorer follow-up complete.')
        }
        parentStep += 1
        if (parentStep === 1) {
          return (async function* (): AsyncIterable<ProviderStreamPart> {
            yield {
              type: 'tool-input-available',
              toolName: 'SpawnAgent',
              toolCallId: 'spawn-bg-1',
              input: {
                role: 'explorer',
                task: 'Inspect notes.txt in background.',
                detached: true,
                background: true
              }
            }
            yield providerFinish({ reason: 'tool-calls' })
          })()
        }
        return textReply('Spawned background explorer.')
      }
    }))

    const worktrees = new WorktreeManager({ poolRootDir })
    let observedRootEvidence: unknown
    const host = createHost({
      database,
      models,
      worktrees,
      subagents: {
        onBeforeDelegate: (ctx) => {
          observedRootEvidence = ctx.rootEvidence
        }
      }
    })
    const session = host.sessions.createSession({
      title: 'Subagent Control',
      defaultProfile: null,
      projectId: 'proj-ctrl',
      cwd
    })
    host.retainedIntents.record({
      sessionId: session.id,
      kind: 'explicit_restriction',
      content: 'Never modify production config files.'
    })

    try {
      const turnEvents = await runTurn(host.agent, {
        sessionId: session.id,
        requestId: 'ctrl-turn-1',
        userMessage: userMessage('Launch background explorer.')
      })
      expect(turnEvents.at(-1)).toMatchObject({ type: 'finish' })
      await workerStarted.promise

      const runs = await host.listSubagentRuns({ sessionId: session.id })
      expect(runs).toHaveLength(1)
      expect(observedRootEvidence).toMatchObject({
        sessionId: session.id,
        integrityValid: true,
        intents: expect.arrayContaining([
          expect.objectContaining({
            kind: 'explicit_restriction',
            content: 'Never modify production config files.'
          })
        ])
      })
      const runId = runs[0].runId

      const direction = {
        sessionId: session.id,
        runId,
        assignmentId: runs[0].assignmentId,
        message: 'Also summarize line count.',
        wait: false
      }
      await expect(host.resumeSubagent(direction)).rejects.toMatchObject({ code: 'CONFLICT' })
      await expect(
        host.steerSubagent({ ...direction, sessionId: 'other-session' })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(
        host.steerSubagent({ ...direction, assignmentId: 'previous-assignment' })
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      const steered = await host.steerSubagent(direction)
      expect(steered.delivery).toBe('steered')

      const wrapUpPromise = host.wrapUpSubagent({
        sessionId: session.id,
        runId,
        reason: 'Finish now'
      })
      workerGate.resolve()
      const wrappedUp = await wrapUpPromise
      expect(wrappedUp.mode).toBe('wrap_up')
      expect(wrappedUp.state).toBe('partial_budget')

      const resumed = await host.resumeSubagent({
        sessionId: session.id,
        runId,
        message: 'Check one more detail.',
        wait: true
      })
      expect(resumed.delivery).toBe('resumed')
      expect(resumed.state).toBe('completed')
      expect(resumedPromptSeen.some((entry) => entry.includes('Check one more detail.'))).toBe(true)
      const detail = await host.getSubagentRunDetail({ sessionId: session.id, runId })
      const followUps = detail.events.filter(
        (event) => event.kind === 'message_sent' && event.message === 'Check one more detail.'
      )
      expect(followUps).toHaveLength(1)
      expect(followUps[0].payload).toMatchObject({ source: 'user', intent: 'resume' })
      expect(
        detail.events.find(
          (event) => event.kind === 'message_sent' && event.message === direction.message
        )?.payload
      ).toMatchObject({ source: 'user', intent: 'steer' })
      expect(detail.transcript).toContainEqual({
        kind: 'instruction',
        text: 'Check one more detail.'
      })

      const aborted = await host.abortSubagent({
        sessionId: session.id,
        runId,
        reason: 'Done'
      })
      expect(aborted.mode).toBe('abort')

      // Verify dispose cleans up any active worktrees held by WorktreeManager.
      const lease = await host.worktrees
        .forWorkspace(cwd)
        .worktreePool.acquire('worker-dispose-check', { keepAliveOnComplete: true })
      await host.agent.drain()
      await host.dispose()
      await expect(access(lease.worktreeRoot)).rejects.toThrow(/ENOENT/i)
    } finally {
      workerGate.resolve()
      await host.agent.drain()
      await host.dispose()
    }
  })
})
