import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SessionDatabase } from '@main/data/sessions/database'
import { type ChatProvider, type ProviderStreamChunk, providerFinish } from '@mico/ai-providers'
import { CodingAgent } from '@mico/coding-agent'
import type { TurnStartRequest, TurnStreamEvent } from '@mico/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createModels,
  createSessionStore,
  createTemporaryWorkspace,
  disableTitles,
  isolatedSkillPreferences,
  isTitleStream,
  removeTemporaryPaths,
  streamFrom,
  TEST_PROFILE
} from './__tests__/test-helpers'
import { ToolApprovals } from './governance/approvals'
import { SqliteSessionStore } from './store/sqlite-session-store'

afterEach(removeTemporaryPaths)

const request: TurnStartRequest = {
  sessionId: 'session-1',
  requestId: 'request-1',
  userMessage: { role: 'user', parts: [{ type: 'text', text: 'Hello' }] }
}

const textChunk: ProviderStreamChunk = {
  type: 'text-delta',
  id: 'part-1',
  delta: 'Hi'
}

async function createSession(
  title: string,
  options: Partial<Parameters<SqliteSessionStore['createSession']>[0]> = {}
): Promise<{
  database: SessionDatabase
  runtime: SqliteSessionStore
  session: ReturnType<SqliteSessionStore['createSession']>
}> {
  const { database, runtime } = await createSessionStore()
  return {
    database,
    runtime,
    session: runtime.createSession({ title, defaultProfile: null, ...options })
  }
}

async function createConfiguredExecutor(
  stream: ChatProvider['stream'],
  runtime: SqliteSessionStore,
  options: {
    maxAttempts?: number
    retryDelayMs?: number
    titles?: boolean
  } = {}
): Promise<CodingAgent> {
  const models = await createModels(() => createProvider(stream))
  return new CodingAgent({
    requestApproval: new ToolApprovals().request,
    models,
    runtime,
    skillPreferences: isolatedSkillPreferences,
    getTitleOptions: options.titles ? undefined : disableTitles,
    maxAttempts: options.maxAttempts,
    retryDelayMs: options.retryDelayMs
  })
}

function collectEvents() {
  const events: TurnStreamEvent[] = []
  const firstChunk = Promise.withResolvers<void>()
  const terminal = Promise.withResolvers<void>()

  return {
    emit: (event: TurnStreamEvent) => {
      events.push(event)
      if (event.type === 'chunk') firstChunk.resolve()
      if (event.type === 'cancelled' || event.type === 'error' || event.type === 'finish') {
        terminal.resolve()
      }
    },
    events,
    firstChunk: firstChunk.promise,
    terminal: terminal.promise
  }
}

function partialPendingStream(signal: AbortSignal): AsyncIterable<ProviderStreamChunk> {
  return {
    async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamChunk> {
      yield { type: 'text-delta', id: 'part-1', delta: 'Partial' }
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true })
      )
    }
  }
}

describe('Coding agent turns', () => {
  it('user writes past the input budget when transport fails, then a retry can inspect the original edit without writing twice', async () => {
    const cwd = await createTemporaryWorkspace('mico-write-budget-')
    const { runtime, session } = await createSession('Large output', { projectId: 'p', cwd })
    const content = 'x'.repeat(65_000) + 'exact-end'
    const approvals: string[] = []
    const requests: Parameters<ChatProvider['stream']>[0][] = []
    const models = await createModels(() =>
      createProvider(async (input) => {
        requests.push(input)
        if (requests.length === 1)
          return streamFrom([
            {
              type: 'tool-input-available',
              toolName: 'Write',
              toolCallId: 'save',
              input: { file_path: 'large.txt', content }
            },
            providerFinish({
              reason: 'tool-calls',
              continuation: { provider: 'openai-responses', responseId: 'full-write' }
            })
          ])
        if (requests.length === 2) throw new TypeError('fetch failed')
        if (requests.length === 3) {
          const handle = /handle=([a-f0-9]+)/.exec(JSON.stringify(input.messages))?.[1] ?? ''
          return streamFrom([
            {
              type: 'tool-input-available',
              toolName: 'ReadToolResult',
              toolCallId: 'verify',
              input: { handle, find: 'exact-end' }
            },
            providerFinish({ reason: 'tool-calls' })
          ])
        }
        return streamFrom([textChunk])
      })
    )
    const agent = new CodingAgent({
      runtime,
      models,
      skillPreferences: isolatedSkillPreferences,
      getTitleOptions: disableTitles,
      applicationInputBudgetTokens: 12_000,
      retryDelayMs: 0,
      requestApproval: async (call) => {
        approvals.push(call.toolName)
        return true
      }
    })
    const recorded = collectEvents()
    agent.startTurn({ ownerId: 'w', request: { ...request, sessionId: session.id } }, recorded.emit)
    await recorded.terminal
    await agent.drain()
    expect(recorded.events.at(-1)?.type).toBe('finish')
    expect(approvals).toEqual(['Write'])
    expect(await readFile(join(cwd, 'large.txt'), 'utf8')).toBe(content)
    expect(requests).toHaveLength(4)
    expect(requests[1].messages).toEqual(requests[2].messages)
    expect(JSON.stringify(requests[1].messages)).not.toContain('full-write')
    expect(requests[1].messages.find((m) => m.role === 'tool')?.parts).toMatchObject([
      { toolCallId: 'save', output: 'Created large.txt.' }
    ])
    expect(requests[3].messages.findLast((m) => m.role === 'tool')?.parts[0].output).toContain(
      'exact-end'
    )
    expect(
      runtime.getCompactionSource(session.id)?.messages.find((m) => m.role === 'assistant')?.parts
    ).toMatchObject([
      { toolCallId: 'save', argumentsJson: JSON.stringify({ file_path: 'large.txt', content }) }
    ])
    expect(
      recorded.events.filter((e) => e.type === 'context-measurement').map((e) => e.measurement)
    ).toMatchObject([{}, { archivedToolInputs: 1 }, { archivedToolInputs: 1 }])
  })

  it('user invokes a manual skill when retrying after reload, then accepted instructions stay durable', async () => {
    const cwd = await createTemporaryWorkspace('mico-explicit-skill-')
    const base = join(cwd, '.agents/skills/manual')
    await mkdir(base, { recursive: true })
    const skillPath = join(base, 'SKILL.md')
    await writeFile(
      skillPath,
      '---\nname: manual\ndescription: Manual\ndisable-model-invocation: true\n---\nOriginal manual instructions'
    )
    await writeFile(join(base, 'reference.md'), 'Current manual reference')
    const { runtime, database, session } = await createSession('Manual chat', {
      projectId: 'p',
      cwd
    })
    const calls: Parameters<ChatProvider['stream']>[0][] = []
    const userMessage: TurnStartRequest['userMessage'] = {
      role: 'user',
      parts: [
        { type: 'text', text: '/skill:manual Unicode 文件 😀' },
        {
          type: 'data-skill-invocation',
          data: { skillId: 'project-agents:manual', name: 'manual', arguments: 'Unicode 文件 😀' }
        }
      ]
    }
    const first = collectEvents()
    const executor = await createConfiguredExecutor(
      async (input) => {
        calls.push(input)
        throw new Error('Stop after accepting context')
      },
      runtime,
      { maxAttempts: 1 }
    )
    executor.startTurn(
      { ownerId: 'w', request: { ...request, sessionId: session.id, userMessage } },
      first.emit
    )
    await first.terminal
    expect(first.events.at(-1)?.type).toBe('error')
    expect(JSON.stringify(calls[0]?.messages)).toContain('Original manual instructions')
    expect(calls[0]?.messages.at(-1)).toMatchObject({ role: 'user' })
    expect(JSON.stringify(calls[0]?.messages)).toContain('Unicode 文件 😀')
    expect(runtime.loadSession(session.id).messages[0]?.parts).toEqual(userMessage.parts)
    await writeFile(
      skillPath,
      '---\nname: manual\ndescription: Manual\ndisable-model-invocation: true\n---\nChanged manual instructions'
    )
    const reloaded = new SqliteSessionStore({ database })
    const second = collectEvents()
    const retried = await createConfiguredExecutor(async (input) => {
      calls.push(input)
      if (calls.length === 2)
        return streamFrom([
          // SAFETY: fixture matches the provider's completed tool-input chunk contract.
          {
            type: 'tool-input-available',
            toolCallId: 'resource',
            toolName: 'ReadSkillResource',
            input: { skill_id: 'manual', relative_path: 'reference.md' }
          } as ProviderStreamChunk
        ])
      return streamFrom([textChunk])
    }, reloaded)
    retried.startTurn(
      {
        ownerId: 'w',
        request: {
          ...request,
          requestId: 'retry-manual',
          sessionId: session.id,
          userMessage,
          source: { kind: 'retry', runId: reloaded.loadSession(session.id).recovery!.runId }
        }
      },
      second.emit
    )
    await second.terminal
    expect(second.events.at(-1)?.type).toBe('finish')
    expect(JSON.stringify(calls[1]?.messages)).toContain('Original manual instructions')
    expect(JSON.stringify(calls[1]?.messages)).not.toContain('Changed manual instructions')
    expect(
      calls[1]?.messages.filter((message) =>
        JSON.stringify(message).includes('Original manual instructions')
      )
    ).toHaveLength(1)
    expect(JSON.stringify(calls[2]?.messages)).toContain('Current manual reference')
    const observations = second.events.filter((event) => event.type === 'context-measurement')
    expect(observations).toHaveLength(2)
    expect(observations[0].measurement.estimatedInputTokens).toBeGreaterThan(100)
    expect(observations[1].measurement.estimatedInputTokens).toBeGreaterThan(
      observations[0].measurement.estimatedInputTokens
    )
  })

  it('user sends a document-only message when starting a turn, then it is sent as named text', async () => {
    const { runtime, session } = await createSession('New chat')
    const calls: Parameters<ChatProvider['stream']>[0][] = []
    const titleGenerated = Promise.withResolvers<void>()
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(
      async (input) => {
        calls.push(input)
        return streamFrom([
          { type: 'text-delta', id: 'part-1', delta: 'Review code' },
          providerFinish({ reason: 'stop' })
        ])
      },
      runtime,
      { titles: true }
    )
    service.startTurn(
      {
        ownerId: 'window-1',
        request: {
          ...request,
          sessionId: session.id,
          userMessage: {
            role: 'user',
            parts: [{ type: 'document', name: 'index.ts', text: '  export {}\n' }]
          }
        }
      },
      recorded.emit,
      () => titleGenerated.resolve()
    )
    await recorded.terminal

    const expected = {
      role: 'user',
      parts: [{ type: 'text', text: '<document name="index.ts">\n  export {}\n\n</document>' }]
    }
    expect(calls.find((input) => !isTitleStream(input))?.messages).toEqual([expected])
    expect(calls.find((input) => isTitleStream(input))?.messages[1]).toEqual(expected)
    await titleGenerated.promise
  })

  it('user sees a generated title when the first message completes, then it is persisted', async () => {
    const { runtime, session } = await createSession('New chat')
    let titleInstructions = ''
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(
      async ({ messages }) => {
        if (messages[0]?.role === 'system') {
          titleInstructions = messages[0].parts[0]?.type === 'text' ? messages[0].parts[0].text : ''
          return streamFrom([
            { type: 'text-delta', id: 'title-part', delta: 'Greet the user' },
            providerFinish({ reason: 'stop' })
          ])
        }
        return streamFrom([textChunk])
      },
      runtime,
      { titles: true }
    )
    const titleGenerated = Promise.withResolvers<void>()

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit,
      () => titleGenerated.resolve()
    )

    await titleGenerated.promise
    expect(runtime.loadSession(session.id).title).toBe('Greet the user')
    expect(titleInstructions).toContain("Capture the user's actual goal")
    expect(titleInstructions).toContain('Preserve technical terms')
    expect(titleInstructions).toContain('Output exactly one title')
  })

  it('user quits after a reply when its title is pending, then shutdown aborts and drains the title', async () => {
    const { runtime, session } = await createSession('New chat')
    const recorded = collectEvents()
    const titleStarted = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    let titleSignal: AbortSignal | undefined
    const service = await createConfiguredExecutor(
      async (input) => {
        if (!isTitleStream(input)) return streamFrom([textChunk])
        titleSignal = input.signal
        return {
          async *[Symbol.asyncIterator]() {
            titleStarted.resolve()
            await released.promise
            yield { type: 'text-delta' as const, id: 'title', delta: 'Late title' }
            yield providerFinish({ reason: 'stop' })
          }
        }
      },
      runtime,
      { titles: true }
    )
    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )
    await Promise.all([recorded.terminal, titleStarted.promise])
    let drained = false
    let pending: Promise<void> | undefined
    try {
      service.dispose()
      expect(titleSignal?.aborted).toBe(true)
      pending = service.drain().then(() => {
        drained = true
      })
      await Promise.resolve()
      expect(drained).toBe(false)
      released.resolve()
      await pending
      expect(runtime.loadSession(session.id).title).toBe('New chat')
      expect(recorded.events.at(-1)?.type).toBe('finish')
    } finally {
      released.resolve()
      service.dispose()
      await (pending ?? service.drain())
    }
  })

  it('user keeps the partial response when aborting mid-stream, then it is included in the next turn', async () => {
    const { runtime, session } = await createSession('Session')
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(
      async ({ signal }) => partialPendingStream(signal ?? new AbortController().signal),
      runtime
    )

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )
    await recorded.firstChunk
    void service.abortTurn({ ownerId: 'window-1', requestId: request.requestId })
    await service.drain()

    expect(runtime.loadSession(session.id).messages).toEqual([
      request.userMessage,
      {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Partial' }],
        metadata: { completionState: 'stopped' }
      }
    ])

    const next = runtime.startTurn({
      sessionId: session.id,
      requestId: 'request-2',
      userMessage: { role: 'user', parts: [{ type: 'text', text: 'Continue' }] },
      profile: TEST_PROFILE
    })
    expect(runtime.getReplayMessages(next.runId)).toEqual([
      request.userMessage,
      {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Partial' }]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Continue' }] }
    ])
  })

  it('user sees a setup error when the run cannot start, then the provider is never called', async () => {
    const { runtime } = await createSessionStore()
    const stream = vi.fn<ChatProvider['stream']>(async () => streamFrom([]))
    const service = await createConfiguredExecutor(stream, runtime)
    const recorded = collectEvents()

    service.startTurn({ ownerId: 'window-1', request }, recorded.emit)

    await recorded.terminal
    expect(recorded.events[0]).toMatchObject({ type: 'error', requestId: request.requestId })
    expect(stream).not.toHaveBeenCalled()
  })

  it('user sees partial output when a persisted stream fails, then the stopped snapshot survives', async () => {
    const { runtime, session } = await createSession('Session')
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(
      async () => ({
        async *[Symbol.asyncIterator]() {
          yield textChunk
          throw new TypeError('fetch failed')
        }
      }),
      runtime
    )
    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )
    await recorded.terminal
    expect(runtime.loadSession(session.id).messages.at(-1)).toMatchObject({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Hi' }],
      metadata: { completionState: 'stopped' }
    })
  })

  it('user sees interim text between tool rounds when the turn is replayed, then the transcript keeps the stream order', async () => {
    const { runtime, session } = await createSession('Project chat', {
      projectId: 'project-1',
      cwd: process.cwd()
    })
    let agentRequests = 0
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(async () => {
      agentRequests += 1
      if (agentRequests === 1)
        return streamFrom([
          // SAFETY: this fixture conforms to the documented reasoning-start UI chunk.
          { type: 'reasoning-start', id: 'reasoning-1' } as ProviderStreamChunk,
          // SAFETY: this fixture conforms to the documented reasoning-delta UI chunk.
          {
            type: 'reasoning-delta',
            id: 'reasoning-1',
            delta: 'First thought.'
          } as ProviderStreamChunk,
          // SAFETY: this fixture conforms to the documented reasoning-end UI chunk.
          { type: 'reasoning-end', id: 'reasoning-1' } as ProviderStreamChunk,
          // SAFETY: this fixture matches the provider's documented completed tool-call chunk.
          {
            type: 'tool-input-available',
            toolCallId: 'call-1',
            toolName: 'Read',
            input: { file_path: 'package.json', limit: 1 }
          } as ProviderStreamChunk
        ])
      if (agentRequests === 2)
        return streamFrom([
          { type: 'text-delta', id: 'interim', delta: 'Found the entry point.' },
          // SAFETY: this fixture matches the provider's documented completed tool-call chunk.
          {
            type: 'tool-input-available',
            toolCallId: 'call-2',
            toolName: 'Read',
            input: { file_path: 'package.json', limit: 1 }
          } as ProviderStreamChunk
        ])
      return streamFrom([{ type: 'text-delta', id: 'final', delta: 'Done.' }])
    }, runtime)

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )
    await recorded.terminal

    expect(runtime.loadSession(session.id).messages.at(-1)).toMatchObject({
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: 'First thought.' },
        { type: 'tool-trace', toolCallId: 'call-1', state: 'output-available' },
        { type: 'text', text: 'Found the entry point.' },
        { type: 'tool-trace', toolCallId: 'call-2', state: 'output-available' },
        { type: 'text', text: 'Done.' }
      ],
      metadata: { completionState: 'complete' }
    })
  })

  it('user stops between tool rounds when output interleaves, then settled parts keep their order', async () => {
    const cwd = await createTemporaryWorkspace('mico-stopped-display-')
    await writeFile(join(cwd, 'a.txt'), 'File contents\n')
    const { database, runtime, session } = await createSession('Project chat', {
      projectId: 'project-1',
      cwd
    })
    const partialReceived = Promise.withResolvers<void>()
    const streamStopped = Promise.withResolvers<void>()
    const recorded = collectEvents()
    let agentRequests = 0
    const service = await createConfiguredExecutor(async ({ signal }) => {
      agentRequests += 1
      if (agentRequests === 1)
        return streamFrom([
          { type: 'reasoning-start', id: 'reasoning-1' },
          { type: 'reasoning-delta', id: 'reasoning-1', delta: 'First thought.' },
          { type: 'reasoning-end', id: 'reasoning-1' },
          {
            type: 'tool-input-available',
            toolCallId: 'call-1',
            toolName: 'Read',
            input: { file_path: 'a.txt', limit: 1 },
            dynamic: true
          }
        ])
      if (agentRequests === 2)
        return streamFrom([
          { type: 'text-delta', id: 'interim', delta: 'Found the entry point.' },
          {
            type: 'tool-input-available',
            toolCallId: 'call-2',
            toolName: 'Read',
            input: { file_path: 'a.txt', limit: 1 },
            dynamic: true
          }
        ])
      return {
        async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamChunk> {
          const aborted = new Promise<void>((resolve) =>
            signal?.addEventListener('abort', () => resolve(), { once: true })
          )
          yield { type: 'text-delta', id: 'partial', delta: 'Still investigating.' }
          await aborted
          streamStopped.resolve()
        }
      }
    }, runtime)

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      (event) => {
        recorded.emit(event)
        if (
          event.type === 'chunk' &&
          event.chunk.type === 'text-delta' &&
          event.chunk.id === 'partial'
        )
          partialReceived.resolve()
      }
    )
    await partialReceived.promise
    void service.abortTurn({ ownerId: 'window-1', requestId: request.requestId })
    await streamStopped.promise
    await service.drain()

    expect(runtime.loadSession(session.id).messages.at(-1)).toMatchObject({
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: 'First thought.' },
        {
          type: 'tool-trace',
          toolCallId: 'call-1',
          toolName: 'Read',
          state: 'output-available',
          output: 'Read 1 line.'
        },
        { type: 'text', text: 'Found the entry point.' },
        {
          type: 'tool-trace',
          toolCallId: 'call-2',
          toolName: 'Read',
          state: 'output-available',
          output: 'Read 1 line.'
        },
        { type: 'text', text: 'Still investigating.' }
      ],
      metadata: { completionState: 'stopped' }
    })
    expect(database.connection.prepare('SELECT status FROM runs').all()).toEqual([
      { status: 'cancelled' }
    ])
    expect(
      recorded.events.filter(
        (event) => event.type !== 'chunk' && event.type !== 'context-measurement'
      )
    ).toEqual([{ type: 'cancelled', requestId: request.requestId }])
  })

  it('user retries before output when project skills change, then one stable context drives the turn', async () => {
    const cwd = await createTemporaryWorkspace('mico-turn-skills-')
    const base = join(cwd, '.agents', 'skills', 'mico-turn-review')
    await mkdir(base, { recursive: true })
    const skillPath = join(base, 'SKILL.md')
    await writeFile(
      skillPath,
      '---\nname: mico-turn-review\ndescription: Review project\n---\nOriginal skill body'
    )
    await writeFile(join(cwd, 'AGENTS.md'), 'Original project guidance')
    const { runtime, session } = await createSession('Project chat', {
      projectId: 'project-1',
      cwd
    })
    const calls: Parameters<ChatProvider['stream']>[0][] = []
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(
      async (input) => {
        calls.push(input)
        if (calls.length === 1) {
          await writeFile(
            skillPath,
            '---\nname: mico-turn-review\ndescription: Review project\n---\nChanged skill body'
          )
          await writeFile(join(cwd, 'AGENTS.md'), 'Changed project guidance')
          throw new TypeError('fetch failed')
        }
        if (calls.length === 2)
          return streamFrom([
            // SAFETY: this fixture conforms to the provider completed tool-call chunk.
            {
              type: 'tool-input-available',
              toolCallId: 'skill-call',
              toolName: 'LoadSkill',
              input: { skill_id: 'mico-turn-review' }
            } as ProviderStreamChunk,
            providerFinish({
              reason: 'tool-calls',
              continuation: { provider: 'openai-responses', responseId: 'original-guidance' }
            })
          ])
        return streamFrom([{ type: 'text-delta', id: 'answer', delta: 'Done.' }])
      },
      runtime,
      {
        maxAttempts: 2,
        retryDelayMs: 0
      }
    )
    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )
    await recorded.terminal
    expect(recorded.events.at(-1)?.type).toBe('finish')
    for (const call of calls) {
      expect(call.messages.filter((message) => message.role === 'system')).toHaveLength(1)
      const context = JSON.stringify(call.messages)
      expect(context).toContain('Original project guidance')
      expect(context).not.toContain('Changed project guidance')
    }
    // Ring-1 static workspace context (AGENTS.md, SkillCatalog) is anchored immediately
    // after System and ahead of User1 so Turn 1's prefix never drifts on Turn 2+.
    expect(calls[1]?.messages[1]).toMatchObject({
      role: 'user',
      parts: [
        {
          type: 'text',
          text: expect.stringContaining(
            'Context for the current user request; does not replace that request.'
          )
        }
      ]
    })
    expect(calls[1]?.messages[2]).toMatchObject({
      role: 'user',
      parts: [{ type: 'text', text: expect.stringContaining('Review project') }]
    })
    expect(calls[1]?.messages.at(-1)).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: 'Hello' }]
    })
    expect(calls[1]?.tools?.some((tool) => tool.name === 'LoadSkill')).toBe(true)
    expect(JSON.stringify(calls[1]?.messages[0])).not.toContain('Review project')
    expect(JSON.stringify(calls[1]?.messages.slice(1))).toContain('Review project')
    expect(calls[2]?.messages.slice(0, calls[1].messages.length)).toEqual(calls[1].messages)
    expect(calls[2]?.messages.at(-1)?.role).toBe('tool')
    expect(calls[2].messages.find((m) => m.role === 'assistant')?.replay).toMatchObject({
      responseId: 'original-guidance'
    })
    expect(JSON.stringify(calls[2]?.messages)).toContain('Original skill body')
    expect(JSON.stringify(calls[2]?.messages)).not.toContain('Changed skill body')
    const persisted = JSON.stringify(runtime.loadSession(session.id).messages)
    expect(persisted).not.toContain('Original project guidance')
    expect(persisted).toContain('Original skill body')
    const next = collectEvents()
    service.startTurn(
      {
        ownerId: 'window-1',
        request: { ...request, requestId: 'request-2', sessionId: session.id }
      },
      next.emit
    )
    await next.terminal
    expect(next.events.at(-1)?.type).toBe('finish')
    expect(JSON.stringify(calls.at(-1)?.messages)).toContain('Changed project guidance')
    expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain('original-guidance')
    expect(JSON.stringify(runtime.loadSession(session.id).messages)).toContain(
      'Original skill body'
    )
  })
})

function createProvider(
  stream: ChatProvider['stream']
): Pick<ChatProvider, 'getModelCapabilities' | 'stream'> {
  return {
    getModelCapabilities: vi.fn<ChatProvider['getModelCapabilities']>(async () => null),
    stream
  }
}
