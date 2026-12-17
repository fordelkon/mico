import { PermissionRequests } from './tool-approvals'
import { CodingAgent } from '@mico/coding-agent'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createModels,
  createRuntime,
  createTemporaryWorkspace,
  isTitleStream,
  removeTemporaryPaths
} from './test-helpers'

afterEach(removeTemporaryPaths)

import { type ChatProvider, type ProviderStreamPart, providerFinish } from '@mico/ai-providers'
import type { TurnStartRequest, TurnStreamEvent } from '@mico/coding-agent/contracts'
import type { UIMessageChunk } from 'ai'
import { SessionDatabase } from '@main/data/session-database'
import { type ExecutionProfileSnapshot, SessionRuntimeService } from './runtime'
import { Models } from '../models'

const request: TurnStartRequest = {
  sessionId: 'session-1',
  requestId: 'request-1',
  userMessage: { role: 'user', parts: [{ type: 'text', text: 'Hello' }] }
}

const textChunk: UIMessageChunk = {
  type: 'text-delta',
  id: 'part-1',
  delta: 'Hi'
}

const configuration = {
  provider: 'ollama' as const,
  baseUrl: 'http://localhost:11434',
  modelId: 'qwen3:8b'
}

const savedProfile: ExecutionProfileSnapshot = {
  modelEntryId: 'ollama:qwen3',
  providerId: 'ollama',
  modelId: 'qwen3:8b',
  thinkingEffort: 'default',
  configurationDigest: 'saved-configuration'
}

async function createSession(
  title: string,
  options: Partial<Parameters<SessionRuntimeService['createSession']>[0]> = {}
): Promise<{
  database: SessionDatabase
  runtime: SessionRuntimeService
  session: ReturnType<SessionRuntimeService['createSession']>
}> {
  const { database, runtime } = await createRuntime()
  return {
    database,
    runtime,
    session: runtime.createSession({ title, defaultProfile: null, ...options })
  }
}

async function createConfiguredExecutor(
  stream: ChatProvider['stream'],
  runtime: SessionRuntimeService,
  options: {
    maxAssistantTextChars?: number
    maxAttempts?: number
    retryDelayMs?: number
  } = {}
): Promise<CodingAgent> {
  const models = await createModels(() => createProvider(stream))
  return new CodingAgent({
    requestApproval: new PermissionRequests().request,
    models,
    runtime,
    maxAssistantTextChars: options.maxAssistantTextChars,
    maxAttempts: options.maxAttempts,
    retryDelayMs: options.retryDelayMs
  })
}

function createDeferred() {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

function collectEvents() {
  const events: TurnStreamEvent[] = []
  const firstChunk = createDeferred()
  const terminal = createDeferred()

  return {
    emit: (event) => {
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

function streamFrom(chunks: ProviderStreamPart[]): AsyncIterable<ProviderStreamPart> {
  return {
    async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
      yield* chunks
    }
  }
}

function pendingStream(signal: AbortSignal): AsyncIterable<UIMessageChunk> {
  return {
    async *[Symbol.asyncIterator](): AsyncIterator<UIMessageChunk> {
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true })
        )
      yield* []
    }
  }
}

function partialPendingStream(signal: AbortSignal): AsyncIterable<UIMessageChunk> {
  return {
    async *[Symbol.asyncIterator](): AsyncIterator<UIMessageChunk> {
      yield { type: 'text-delta', id: 'part-1', delta: 'Partial' }
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true })
      )
    }
  }
}

describe('Coding agent turns', () => {
  it('user revises one file repeatedly when no check intervenes, then a verification reminder appears only at the third mutation', async () => {
    const cwd = await createTemporaryWorkspace('mico-edits-')
    const { runtime, session } = await createSession('Edits', { projectId: 'p', cwd })
    const reminders: boolean[] = []
    const agent = await createConfiguredExecutor(async (input) => {
      if (isTitleStream(input)) return streamFrom([textChunk])
      reminders.push(JSON.stringify(input.messages.at(-1)).includes('Repeated file changes'))
      if (reminders.length > 3) return streamFrom([textChunk])
      return streamFrom([
        {
          type: 'tool-input-available',
          toolName: 'Write',
          toolCallId: 'save-' + reminders.length,
          input: { file_path: 'file.txt', content: String(reminders.length) }
        },
        providerFinish({ reason: 'tool-calls' })
      ])
    }, runtime)
    const recorded = collectEvents()
    agent.startTurn(
      {
        ownerId: 'w',
        request: { ...request, sessionId: session.id, permissionMode: 'acceptEdits' }
      },
      recorded.emit
    )
    await recorded.terminal
    await agent.drain()
    expect(await readFile(join(cwd, 'file.txt'), 'utf8')).toBe('3')
    expect(reminders).toEqual([false, false, false, true])
    expect(JSON.stringify(runtime.getCompactionSource(session.id)?.messages)).not.toContain(
      'Repeated file changes'
    )
  })

  it('user writes past the input budget when transport fails, then a retry can inspect the original edit without writing twice', async () => {
    const cwd = await createTemporaryWorkspace('mico-write-budget-')
    const { runtime, session } = await createSession('Large output', { projectId: 'p', cwd })
    const content = 'x'.repeat(65_000) + 'exact-end'
    const approvals: string[] = []
    const requests: Parameters<ChatProvider['stream']>[0][] = []
    const models = await createModels(() =>
      createProvider(async (input) => {
        if (isTitleStream(input)) return streamFrom([textChunk])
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

  it('user revisits a shortened read when the file changed, then the original page survives without rerunning the read', async () => {
    const cwd = await createTemporaryWorkspace('mico-recall-')
    const path = join(cwd, 'log.txt')
    const middle = 'target😀原始证据'
    await writeFile(path, 'a'.repeat(50_000) + middle + 'b'.repeat(50_000))
    const { runtime, session } = await createSession('Archive', { projectId: 'p', cwd })
    const results: string[] = []
    const agent = await createConfiguredExecutor(async (input) => {
      if (isTitleStream(input)) return streamFrom([textChunk])
      const observation = input.messages.findLast((message) => message.role === 'tool')
      if (observation) results.push(observation.parts[0].output)
      if (results.length === 2) return streamFrom([textChunk])
      if (observation) await writeFile(path, 'replacement')
      return streamFrom([
        observation
          ? {
              type: 'tool-input-available',
              toolName: 'ReadToolResult',
              toolCallId: 'page',
              input: {
                handle: /handle=([a-f0-9]+)/.exec(results[0])?.[1] ?? '',
                find: 'target',
                limit: 12
              }
            }
          : {
              type: 'tool-input-available',
              toolName: 'Read',
              toolCallId: 'source',
              input: { file_path: 'log.txt' }
            },
        providerFinish({ reason: 'tool-calls' })
      ])
    }, runtime)
    const recorded = collectEvents()
    agent.startTurn({ ownerId: 'w', request: { ...request, sessionId: session.id } }, recorded.emit)
    await recorded.terminal
    await agent.drain()
    expect(results[0]).not.toContain(middle)
    expect(results[1]).toContain(middle)
    expect(JSON.parse(results[1])).toMatchObject({ text: middle, nextOffset: 50_012 })
    expect(
      runtime
        .loadSession(session.id)
        .messages[1].parts.filter((part) => part.type === 'tool-trace')
        .map((part) => part.toolName)
    ).toEqual(['Read', 'ReadToolResult'])
  })

  it('user reads a large file when a turn nears its budget, then only the model gets a shortened result', async () => {
    const cwd = await createTemporaryWorkspace('mico-context-')
    const text = 'start-' + 'x'.repeat(60_000) + '-end'
    await writeFile(join(cwd, 'notes.txt'), text)
    const { runtime, session } = await createSession('Notes', { projectId: 'p', cwd })
    const modelInputs: string[] = []
    const models = await createModels(() =>
      createProvider(async (input) => {
        if (isTitleStream(input)) return streamFrom([textChunk])
        const result = input.messages.find((message) => message.role === 'tool')
        if (result) {
          modelInputs.push(result.parts[0].output)
          return streamFrom([textChunk, providerFinish({ reason: 'stop' })])
        }
        return streamFrom([
          {
            type: 'tool-input-available',
            toolName: 'Read',
            toolCallId: 'notes',
            input: { file_path: 'notes.txt' }
          },
          providerFinish({ reason: 'tool-calls' })
        ])
      })
    )
    const agent = new CodingAgent({
      requestApproval: new PermissionRequests().request,
      models,
      runtime,
      applicationInputBudgetTokens: 12_000
    })
    const recorded = collectEvents()
    agent.startTurn({ ownerId: 'w', request: { ...request, sessionId: session.id } }, recorded.emit)
    await recorded.terminal
    await agent.drain()
    expect(recorded.events.at(-1)?.type).toBe('finish')
    const observations = recorded.events.filter((event) => event.type === 'context-measurement')
    expect(observations).toHaveLength(2)
    expect(observations[1].measurement).toMatchObject({
      applicationInputBudgetTokens: 12_000,
      shortenedToolResults: 1
    })
    expect(observations[1].measurement.estimatedInputTokens).toBeLessThanOrEqual(12_000)
    expect(modelInputs).toEqual([expect.stringMatching(/^start-.*shortened.*-end$/s)])
    const next = runtime.previewTurn(session.id, 'later', request.userMessage)
    expect(next.replayMessages.find((message) => message.role === 'tool')?.parts[0].output).toBe(
      text
    )
  })

  it('user resumes work when a checkpoint omits the handoff, then the latest session progress is still readable', async () => {
    const cwd = await createTemporaryWorkspace('mico-progress-')
    const { runtime, database, session } = await createSession('Progress', { projectId: 'p', cwd })
    const progress = {
      goal: 'Ship parser',
      completed: ['Parser unit tests pass'],
      next: ['Test the importer'],
      blockers: []
    }
    const done = () => streamFrom([textChunk, providerFinish({ reason: 'stop' })])
    const writer = await createConfiguredExecutor(async (input) => {
      if (isTitleStream(input) || input.messages.some((message) => message.role === 'tool'))
        return done()
      return streamFrom([
        {
          type: 'tool-input-available',
          toolName: 'RecordTaskProgress',
          toolCallId: 'save',
          input: progress
        },
        providerFinish({ reason: 'tool-calls' })
      ])
    }, runtime)
    const saved = collectEvents()
    writer.startTurn({ ownerId: 'w', request: { ...request, sessionId: session.id } }, saved.emit)
    await saved.terminal
    expect(saved.events.at(-1)?.type).toBe('finish')
    await writer.drain()

    const reopened = new SessionRuntimeService({ database })
    const observed: string[] = []
    const handoffs: string[][] = []
    const reader = await createConfiguredExecutor(async (input) => {
      if (!input.tools?.length || isTitleStream(input)) return done()
      handoffs.push(
        input.messages.flatMap((message) =>
          message.role === 'user'
            ? message.parts.flatMap((part) =>
                part.type === 'text' && part.text.includes(progress.goal) ? [part.text] : []
              )
            : []
        )
      )
      const result = input.messages
        .flatMap((message) => (message.role === 'tool' ? message.parts : []))
        .find((part) => part.toolName === 'ReadTaskProgress')
      if (result) {
        observed.push(result.output)
        return done()
      }
      return streamFrom([
        {
          type: 'tool-input-available',
          toolName: 'ReadTaskProgress',
          toolCallId: 'read',
          input: {}
        },
        providerFinish({ reason: 'tool-calls' })
      ])
    }, reopened)
    try {
      expect((await reader.compact(session.id)).status).toBe('accepted')
      const other = reopened.createSession({
        title: 'Other',
        defaultProfile: null,
        projectId: 'p',
        cwd
      })
      for (const sessionId of [session.id, other.id]) {
        const resumed = collectEvents()
        reader.startTurn(
          { ownerId: 'w', request: { ...request, requestId: 'resume', sessionId } },
          resumed.emit
        )
        await resumed.terminal
        expect(resumed.events.at(-1)?.type).toBe('finish')
      }
      expect(observed.map((value) => JSON.parse(value))).toEqual([progress, null])
      // Once emitted in step 1 of a turn, the handoff stays latched in the turn prefix
      // across step 2 so ReadTaskProgress never mutates earlier cached prefix slots.
      expect(handoffs).toEqual([
        [expect.stringContaining(JSON.stringify(progress))],
        [expect.stringContaining(JSON.stringify(progress))],
        [],
        []
      ])
    } finally {
      await reader.drain()
    }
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
        if (isTitleStream(input)) return streamFrom([])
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
    const reloaded = new SessionRuntimeService({ database })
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
          } as UIMessageChunk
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
          retry: true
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
    const titleGenerated = createDeferred()
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(async (input) => {
      calls.push(input)
      return streamFrom([
        { type: 'text-delta', id: 'part-1', delta: 'Review code' },
        providerFinish({ reason: 'stop' })
      ])
    }, runtime)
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
      titleGenerated.resolve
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

  it('user gets the session model used when a session has a profile, then the global model is ignored', async () => {
    const { runtime, session } = await createSession('Session', {
      defaultProfile: {
        modelEntryId: 'session-model',
        providerId: 'ollama',
        modelId: 'session-model-id',
        thinkingEffort: 'default',
        configurationDigest: 'saved-configuration'
      }
    })
    const resolvedModelIds: string[] = []
    const models = await createModels(
      (selected) => {
        resolvedModelIds.push(selected.modelId)
        return createProvider(async () => streamFrom([]))
      },
      configuration,
      'session-model'
    )
    await models.saveLibrary({
      ...models.getLibrary(),
      models: [
        ...models.getLibrary().models,
        {
          id: 'global-model',
          provider: 'ollama',
          modelId: 'global-model-id',
          displayName: 'Global',
          enabled: true
        }
      ],
      selectedModelId: 'global-model'
    })
    const recorded = collectEvents()
    const service = new CodingAgent({
      requestApproval: new PermissionRequests().request,
      models,
      runtime
    })

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )

    await recorded.terminal
    expect(resolvedModelIds).toEqual(['qwen3:8b'])
  })

  it('user sees an error when no enabled model is selected, then the run finishes with it', async () => {
    const recorded = collectEvents()
    const models = await createModels(() => createProvider(async () => streamFrom([])))
    await models.saveLibrary({ ...models.getLibrary(), selectedModelId: null })
    const { runtime } = await createRuntime([request.sessionId])
    runtime.createSession({ title: 'Session', defaultProfile: null })
    const service = new CodingAgent({
      requestApproval: new PermissionRequests().request,
      models,
      runtime
    })
    await expect(service.getCapabilities()).resolves.toBeNull()
    service.startTurn({ ownerId: 'window-1', request }, recorded.emit)

    await recorded.terminal
    expect(recorded.events.filter((event) => event.type !== 'context-measurement')).toEqual([
      {
        type: 'error',
        requestId: 'request-1',
        message: 'Select an enabled model in Settings before chatting.'
      }
    ])
  })

  it('user sees the transcript persisted when the run finishes, then both messages are stored', async () => {
    const { runtime, session } = await createSession('Session')
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(async () => streamFrom([textChunk]), runtime)

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )

    await recorded.terminal
    expect(runtime.loadSession(session.id).messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Hello' }] },
      {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Hi' }],
        metadata: { completionState: 'complete' }
      }
    ])
  })

  it('user sees a generated title when the first message completes, then it is persisted', async () => {
    const { runtime, session } = await createSession('New chat')
    let titleInstructions = ''
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(async ({ messages }) => {
      if (messages[0]?.role === 'system') {
        titleInstructions = messages[0].parts[0]?.type === 'text' ? messages[0].parts[0].text : ''
        return streamFrom([
          { type: 'text-delta', id: 'title-part', delta: 'Greet the user' },
          providerFinish({ reason: 'stop' })
        ])
      }
      return streamFrom([textChunk])
    }, runtime)
    const titleGenerated = createDeferred()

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

  it('user renames a chat when title generation is pending, then the manual title is preserved', async () => {
    const { runtime, session } = await createSession('New chat')
    const recorded = collectEvents()
    const titleStarted = createDeferred()
    const releaseTitle = createDeferred()
    const service = await createConfiguredExecutor(async (input) => {
      if (!isTitleStream(input)) return streamFrom([textChunk])
      titleStarted.resolve()
      await releaseTitle.promise
      return streamFrom([
        { type: 'text-delta', id: 'title', delta: 'Generated title' },
        providerFinish({ reason: 'stop' })
      ])
    }, runtime)
    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )
    await Promise.all([recorded.terminal, titleStarted.promise])
    runtime.renameSession(session.id, 'My title')
    const renameAttempt = createDeferred()
    const rename = runtime.renameSessionIfCurrentTitle.bind(runtime)
    vi.spyOn(runtime, 'renameSessionIfCurrentTitle').mockImplementation((...args) => {
      const result = rename(...args)
      renameAttempt.resolve()
      return result
    })
    releaseTitle.resolve()
    await renameAttempt.promise
    expect(runtime.loadSession(session.id).title).toBe('My title')
  })

  it('user quits after a reply when its title is pending, then shutdown aborts and drains the title', async () => {
    const { runtime, session } = await createSession('New chat')
    const recorded = collectEvents()
    const titleStarted = createDeferred()
    const released = createDeferred()
    let titleSignal: AbortSignal | undefined
    const service = await createConfiguredExecutor(async (input) => {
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
    }, runtime)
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

  it('user sees assistant text capped when it exceeds the maximum, then the persisted reply is truncated', async () => {
    const { runtime, session } = await createSession('Session')
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(
      async () =>
        streamFrom([
          { type: 'text-delta', id: 'part-1', delta: 'abcd' },
          { type: 'text-delta', id: 'part-1', delta: 'efgh' },
          { type: 'text-delta', id: 'part-1', delta: 'ignored' }
        ]),
      runtime,
      { maxAssistantTextChars: 6 }
    )

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )

    await recorded.terminal
    expect(runtime.loadSession(session.id).messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Hello' }] },
      {
        role: 'assistant',
        parts: [{ type: 'text', text: 'abcde\u2026' }],
        metadata: { completionState: 'complete' }
      }
    ])
    expect(recorded.events.filter((event) => event.type !== 'context-measurement')).toEqual([
      {
        type: 'chunk',
        requestId: 'request-1',
        chunk: { type: 'text-delta', id: 'part-1', delta: 'abcd' }
      },
      {
        type: 'chunk',
        requestId: 'request-1',
        chunk: { type: 'text-delta', id: 'part-1', delta: 'e\u2026' }
      },
      {
        type: 'chunk',
        requestId: 'request-1',
        chunk: { type: 'message-metadata', messageMetadata: { completionState: 'complete' } }
      },
      { type: 'finish', requestId: 'request-1' }
    ])
  })

  it('user sees truncation applied when a chunk exactly fills the cap, then following content is dropped', async () => {
    const { runtime, session } = await createSession('Session')
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(
      async () =>
        streamFrom([
          { type: 'text-delta', id: 'part-1', delta: 'abcdef' },
          { type: 'text-delta', id: 'part-1', delta: 'g' }
        ]),
      runtime,
      { maxAssistantTextChars: 6 }
    )

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )

    await recorded.terminal
    // The persisted reply matches what streamed: the overflow delta was dropped
    // silently, so the transcript must not retroactively append a truncation marker.
    expect(runtime.loadSession(session.id).messages.at(-1)).toEqual({
      role: 'assistant',
      parts: [{ type: 'text', text: 'abcdef' }],
      metadata: { completionState: 'complete' }
    })
    expect(recorded.events.filter((event) => event.type !== 'context-measurement')).toEqual([
      {
        type: 'chunk',
        requestId: 'request-1',
        chunk: { type: 'text-delta', id: 'part-1', delta: 'abcdef' }
      },
      {
        type: 'chunk',
        requestId: 'request-1',
        chunk: { type: 'message-metadata', messageMetadata: { completionState: 'complete' } }
      },
      { type: 'finish', requestId: 'request-1' }
    ])
  })

  it('user sees the run completed when the provider returns no text, then an empty reply is persisted', async () => {
    const { database, runtime, session } = await createSession('Session')
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(async () => streamFrom([]), runtime)

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )

    await recorded.terminal
    expect(database.connection.prepare('SELECT status FROM runs').all()).toEqual([
      { status: 'completed' }
    ])
    expect(runtime.loadSession(session.id).messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Hello' }] },
      {
        role: 'assistant',
        parts: [{ type: 'text', text: '' }],
        metadata: { completionState: 'complete' }
      }
    ])
  })

  it('user sees the run failed when the provider throws, then no assistant output is persisted', async () => {
    const { database, runtime, session } = await createSession('Session')
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(
      async () => {
        throw new Error('upstream failure')
      },
      runtime,
      { maxAttempts: 1 }
    )

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )

    await recorded.terminal
    expect(runtime.loadSession(session.id).messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Hello' }] }
    ])
    expect(database.connection.prepare('SELECT status FROM runs').all()).toEqual([
      { status: 'failed' }
    ])
  })

  it('user retries a failed turn when starting with retry, then the message is not persisted twice', async () => {
    const { runtime, session } = await createSession('Session')
    const failed = runtime.startTurn({
      sessionId: session.id,
      requestId: 'request-0',
      userMessage: request.userMessage,
      profile: new Models().toProfile(configuration, 'ollama:qwen3', 'default')
    })
    runtime.finishRun(failed.runId, {
      status: 'failed',
      failure: { code: 'provider_error', message: 'Failed' }
    })
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(async () => streamFrom([textChunk]), runtime)

    service.startTurn(
      {
        ownerId: 'window-1',
        request: { ...request, sessionId: session.id, retry: true }
      },
      recorded.emit
    )

    await recorded.terminal
    expect(runtime.loadSession(session.id).messages).toEqual([
      request.userMessage,
      {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Hi' }],
        metadata: { completionState: 'complete' }
      }
    ])
  })

  it('user cancels the run when aborting, then the persisted run is marked cancelled', async () => {
    const { database, runtime, session } = await createSession('Session')
    const providerStarted = createDeferred()
    const service = await createConfiguredExecutor(async ({ signal }) => {
      providerStarted.resolve()
      return pendingStream(signal)
    }, runtime)

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      () => undefined
    )
    await providerStarted.promise
    void service.abortTurn({ ownerId: 'window-1', requestId: request.requestId })
    await service.drain()

    expect(runtime.loadSession(session.id).messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Hello' }] }
    ])
    expect(database.connection.prepare('SELECT status FROM runs').all()).toEqual([
      { status: 'cancelled' }
    ])
  })

  it('user keeps the partial response when aborting mid-stream, then it is included in the next turn', async () => {
    const { runtime, session } = await createSession('Session')
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(
      async ({ signal }) => partialPendingStream(signal),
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
      profile: savedProfile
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

  it('user gets the request built when prior turns exist, then history and the prompt form the messages', async () => {
    const { runtime, session } = await createSession('Session')
    const firstRun = runtime.startTurn({
      sessionId: session.id,
      requestId: 'request-0',
      userMessage: { role: 'user', parts: [{ type: 'text', text: 'Saved prompt' }] },
      profile: savedProfile
    })
    runtime.finishRun(firstRun.runId, {
      status: 'completed',
      assistant: {
        role: 'assistant',
        parts: [{ type: 'text', text: 'Saved answer' }]
      }
    })
    const streamCalled = createDeferred()
    const stream = vi.fn<ChatProvider['stream']>(async () => {
      streamCalled.resolve()
      return streamFrom([])
    })
    const service = await createConfiguredExecutor(stream, runtime)

    service.startTurn(
      {
        ownerId: 'window-1',
        request: {
          ...request,
          sessionId: session.id,
          userMessage: { role: 'user', parts: [{ type: 'text', text: 'Current prompt' }] }
        }
      },
      () => undefined
    )

    await streamCalled.promise
    expect(stream).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          { role: 'user', parts: [{ type: 'text', text: 'Saved prompt' }] },
          { role: 'assistant', parts: [{ type: 'text', text: 'Saved answer' }] },
          { role: 'user', parts: [{ type: 'text', text: 'Current prompt' }] }
        ]
      })
    )
  })

  it('user sees a setup error when the run cannot start, then the provider is never called', async () => {
    const { runtime } = await createRuntime()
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

  it('user sees a tool trace persisted when a tool call completes, then it is stored with the reply', async () => {
    const { runtime, session } = await createSession('Project chat', {
      projectId: 'project-1',
      cwd: process.cwd()
    })
    let agentRequests = 0
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(async (input) => {
      if (isTitleStream(input)) return streamFrom([])
      agentRequests += 1
      return agentRequests === 1
        ? streamFrom([
            // SAFETY: this fixture matches the provider's documented completed tool-call chunk.
            {
              type: 'tool-input-available',
              toolCallId: 'call-1',
              toolName: 'Read',
              input: { file_path: 'package.json', limit: 1 }
            } as UIMessageChunk
          ])
        : streamFrom([{ type: 'text-delta', id: 'answer', delta: 'Done' }])
    }, runtime)

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )
    await recorded.terminal

    expect(runtime.loadSession(session.id).messages.at(-1)).toMatchObject({
      role: 'assistant',
      parts: [
        {
          type: 'tool-trace',
          toolCallId: 'call-1',
          toolName: 'Read',
          input: { path: 'package.json' },
          state: 'output-available',
          output: 'Read 1 line.'
        },
        { type: 'text', text: 'Done' }
      ]
    })
  })

  it('user runs a long task when tools need many rounds, then the final answer is saved', async () => {
    const { runtime, session } = await createSession('Project chat', {
      projectId: 'project-1',
      cwd: process.cwd()
    })
    let agentRequests = 0
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(async (input) => {
      if (isTitleStream(input)) return streamFrom([])
      agentRequests += 1
      if (agentRequests === 31)
        return streamFrom([{ type: 'text-delta', id: 'final', delta: 'All work completed.' }])
      return streamFrom([
        // SAFETY: this fixture matches the provider's documented completed tool-call chunk.
        {
          type: 'tool-input-available',
          toolCallId: `call-${agentRequests}`,
          toolName: 'Read',
          input: { file_path: 'package.json', limit: 1 }
        } as UIMessageChunk
      ])
    }, runtime)

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )
    await recorded.terminal

    expect(agentRequests).toBe(31)
    expect(recorded.events.some((event) => event.type === 'error')).toBe(false)
    expect(recorded.events.at(-1)?.type).toBe('finish')
    expect(runtime.loadSession(session.id).messages.at(-1)).toMatchObject({
      role: 'assistant',
      parts: expect.arrayContaining([{ type: 'text', text: 'All work completed.' }]),
      metadata: { completionState: 'complete' }
    })
  })

  it('user sees interim text between tool rounds when the turn is replayed, then the transcript keeps the stream order', async () => {
    const { runtime, session } = await createSession('Project chat', {
      projectId: 'project-1',
      cwd: process.cwd()
    })
    let agentRequests = 0
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(async (input) => {
      if (isTitleStream(input)) return streamFrom([])
      agentRequests += 1
      if (agentRequests === 1)
        return streamFrom([
          // SAFETY: this fixture conforms to the documented reasoning-start UI chunk.
          { type: 'reasoning-start', id: 'reasoning-1' } as UIMessageChunk,
          // SAFETY: this fixture conforms to the documented reasoning-delta UI chunk.
          { type: 'reasoning-delta', id: 'reasoning-1', delta: 'First thought.' } as UIMessageChunk,
          // SAFETY: this fixture conforms to the documented reasoning-end UI chunk.
          { type: 'reasoning-end', id: 'reasoning-1' } as UIMessageChunk,
          // SAFETY: this fixture matches the provider's documented completed tool-call chunk.
          {
            type: 'tool-input-available',
            toolCallId: 'call-1',
            toolName: 'Read',
            input: { file_path: 'package.json', limit: 1 }
          } as UIMessageChunk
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
          } as UIMessageChunk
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

  it('user delegates a project question when investigating files, then the saved turn contains the worker report', async () => {
    const cwd = await createTemporaryWorkspace('mico-delegated-turn-')
    await writeFile(join(cwd, 'notes.txt'), 'intermediate file contents')
    const { runtime, session } = await createSession('Project chat', { projectId: 'p', cwd })
    const history: string[] = []
    const service = await createConfiguredExecutor(async (input) => {
      if (isTitleStream(input)) return streamFrom([])
      const observations = input.messages.flatMap((message) =>
        message.role === 'tool' ? message.parts : []
      )
      if (input.tools?.some((tool) => tool.name === 'DelegateResearch')) {
        history.push(JSON.stringify(input.messages))
        if (observations.some((result) => result.toolName === 'DelegateResearch'))
          return streamFrom([textChunk])
        return streamFrom([
          {
            type: 'tool-input-available',
            toolCallId: 'delegate',
            toolName: 'DelegateResearch',
            input: { tasks: ['Inspect notes'] }
          }
        ])
      }
      if (observations.some((result) => result.output === 'intermediate file contents'))
        return streamFrom([{ type: 'text-delta', id: 'report', delta: 'Findings from notes.txt' }])
      return streamFrom([
        {
          type: 'tool-input-available',
          toolCallId: 'child-read',
          toolName: 'Read',
          input: { file_path: 'notes.txt' }
        }
      ])
    }, runtime)
    const recorded = collectEvents()
    try {
      service.startTurn(
        { ownerId: 'w', request: { ...request, sessionId: session.id } },
        recorded.emit
      )
      await recorded.terminal
      expect(recorded.events.at(-1)?.type).toBe('finish')
      expect(history.at(-1)).toContain('Findings from notes.txt')
      expect(history.join('')).not.toContain('intermediate file contents')
      const saved = JSON.stringify(runtime.loadSession(session.id).messages)
      expect(saved).toContain('Findings from notes.txt')
      expect(saved).not.toContain('intermediate file contents')
    } finally {
      await service.drain()
    }
  })

  it('user stops between tool rounds when output interleaves, then settled parts keep their order', async () => {
    const cwd = await createTemporaryWorkspace('mico-stopped-display-')
    await writeFile(join(cwd, 'a.txt'), 'File contents\n')
    const { database, runtime, session } = await createSession('Project chat', {
      projectId: 'project-1',
      cwd
    })
    const partialReceived = createDeferred()
    const streamStopped = createDeferred()
    const recorded = collectEvents()
    let agentRequests = 0
    const service = await createConfiguredExecutor(async (input) => {
      if (isTitleStream(input)) return streamFrom([])
      const { signal } = input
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
        async *[Symbol.asyncIterator](): AsyncIterator<UIMessageChunk> {
          const aborted = new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true })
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
        if (isTitleStream(input)) return streamFrom([])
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
            } as UIMessageChunk,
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

  it('user gets workspace instructions prepended when in a project session, then they lead the request', async () => {
    const cwd = process.cwd()
    const { runtime, session } = await createSession('Project chat', {
      projectId: 'project-1',
      cwd
    })
    const calls: Parameters<ChatProvider['stream']>[0][] = []
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(async (input) => {
      calls.push(input)
      return streamFrom([])
    }, runtime)

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )
    await recorded.terminal

    expect(calls.find((input) => !isTitleStream(input))?.messages[0]).toEqual({
      role: 'system',
      parts: [
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining(cwd)
        })
      ]
    })
  })

  it('user sees streamed reasoning persisted when reasoning streams, then it joins the reply', async () => {
    const { runtime, session } = await createSession('New chat')
    // SAFETY: this fixture conforms to the documented reasoning-delta UI chunk.
    const reasoningDelta = {
      type: 'reasoning-delta',
      id: 'reasoning-1',
      delta: 'Visible thought.'
    } as UIMessageChunk
    const recorded = collectEvents()
    const service = await createConfiguredExecutor(
      async () =>
        streamFrom([
          // SAFETY: this fixture conforms to the documented reasoning-start UI chunk.
          { type: 'reasoning-start', id: 'reasoning-1' } as UIMessageChunk,
          reasoningDelta,
          // SAFETY: this fixture conforms to the documented reasoning-end UI chunk.
          { type: 'reasoning-end', id: 'reasoning-1' } as UIMessageChunk,
          { type: 'text-delta', id: 'answer', delta: 'Done.' }
        ]),
      runtime
    )

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, sessionId: session.id } },
      recorded.emit
    )
    await recorded.terminal

    expect(runtime.loadSession(session.id).messages.at(-1)).toEqual({
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: 'Visible thought.' },
        { type: 'text', text: 'Done.' }
      ],
      metadata: { completionState: 'complete' }
    })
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
