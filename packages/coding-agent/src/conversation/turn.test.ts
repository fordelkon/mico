import {
  createFauxChatProvider,
  fauxResponse,
  fauxToolCall,
  type ChatProvider,
  type ProviderStreamPart
} from '@mico/ai-providers'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import type { ExecutionProfileSnapshot, TurnStartRequest, TurnStreamEvent } from '../contracts'
import { defineExtension } from '../extensions'
import { InMemorySessionStore } from '../session'
import { defineAgentTool, registerTool } from '../tools/contract'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../tools/test-helpers'
import { CodingAgent } from './coding-agent'
import { SessionModelProfile, type SessionModels } from './model-profile'
import type { SessionStore, TurnRunHandle } from './session-store'
import { TurnExecutor, type TurnExecutorOptions } from './turn'

const request: TurnStartRequest = {
  sessionId: 'session-1',
  requestId: 'request-1',
  userMessage: { role: 'user', parts: [{ type: 'text', text: 'Hello' }] }
}
const textChunk = { type: 'text-delta' as const, id: 'part-1', delta: 'Hi' }
const profile: ExecutionProfileSnapshot = {
  modelEntryId: 'model',
  providerId: 'ollama',
  modelId: 'qwen3',
  thinkingEffort: 'default',
  configurationDigest: 'configuration'
}
const executors: TurnExecutor[] = []
const agents: CodingAgent[] = []
afterEach(async () => {
  for (const executor of executors.splice(0)) {
    executor.dispose()
    await executor.drain()
  }
  for (const agent of agents.splice(0)) {
    agent.dispose()
    await agent.drain()
  }
  await removeTemporaryPaths()
})

async function* streamFrom(parts: ProviderStreamPart[]): AsyncIterable<ProviderStreamPart> {
  yield* parts
}

function collectEvents() {
  const events: TurnStreamEvent[] = []
  const terminal = Promise.withResolvers<void>()
  return {
    events,
    terminal: terminal.promise,
    emit: (event: TurnStreamEvent): void => {
      events.push(event)
      if (event.type === 'cancelled' || event.type === 'error' || event.type === 'finish')
        terminal.resolve()
    }
  }
}

function createExecutor(
  provider: ChatProvider,
  options: Pick<TurnExecutorOptions, 'maxAttempts' | 'retryDelayMs'> = {}
) {
  // Host callbacks acknowledge execution facts; no transcript or SQL semantics are
  // simulated here. Desktop integration tests own persistence and recovery.
  const runtime = {
    previewTurn: vi.fn<SessionStore['previewTurn']>((_sessionId, _requestId, userMessage) => ({
      existing: false,
      profile: undefined,
      cwd: null,
      projectId: null,
      contextMessages: undefined,
      replayMessages: [
        {
          role: 'user',
          parts: [
            {
              type: 'text',
              text: userMessage.parts[0].type === 'text' ? userMessage.parts[0].text : ''
            }
          ]
        }
      ]
    })),
    beginTurn: vi.fn<SessionStore['beginTurn']>((input) => ({
      cwd: null,
      projectId: null,
      contextMessages: undefined,
      replayMessages: [{ role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
      profile: input.profile,
      shouldGenerateTitle: false,
      recordContext: vi.fn<TurnRunHandle['recordContext']>(),
      recordStep: vi.fn<TurnRunHandle['recordStep']>(),
      recordModelStep: vi.fn<TurnRunHandle['recordModelStep']>(),
      recordToolExecutionStarted: vi.fn<TurnRunHandle['recordToolExecutionStarted']>(),
      recordToolExecutionSettled: vi.fn<TurnRunHandle['recordToolExecutionSettled']>(),
      complete: vi.fn<TurnRunHandle['complete']>(),
      fail: vi.fn<TurnRunHandle['fail']>(),
      cancel: vi.fn<TurnRunHandle['cancel']>()
    })),
    renameSessionIfCurrentTitle: vi.fn<SessionStore['renameSessionIfCurrentTitle']>(),
    getRetryProfile: vi.fn<SessionStore['getRetryProfile']>(() => profile),
    getCompactionSource: vi.fn<SessionStore['getCompactionSource']>(),
    getLatestCheckpointCoverage: vi.fn<SessionStore['getLatestCheckpointCoverage']>(),
    getDefaultProfile: vi.fn<SessionStore['getDefaultProfile']>(() => null),
    updateDefaultProfile: vi.fn<SessionStore['updateDefaultProfile']>(),
    updateDefaultProfileIfCurrent: vi.fn<SessionStore['updateDefaultProfileIfCurrent']>()
  }
  const configuration = {
    provider: 'ollama' as const,
    baseUrl: 'http://localhost:11434',
    modelId: 'qwen3'
  }
  const models = {
    resolveForSession: () => ({ provider, configuration, modelEntryId: profile.modelEntryId }),
    resolveForProfile: () => ({ provider, configuration, modelEntryId: profile.modelEntryId }),
    getCapabilities: provider.getModelCapabilities,
    getChatConfigurationForModelEntry: () => configuration,
    toProfile: (_configuration, _modelEntryId, thinkingEffort) => ({ ...profile, thinkingEffort })
  } satisfies SessionModels
  const executor = new TurnExecutor({
    profiles: new SessionModelProfile({ models, runtime }),
    runtime,
    requestApproval: async () => false,
    ...options
  })
  executors.push(executor)
  return executor
}

function createProvider(stream: ChatProvider['stream']): ChatProvider {
  return { stream, getModelCapabilities: async () => null }
}

async function startPendingTurns() {
  const started = Promise.withResolvers<void>()
  const signals: AbortSignal[] = []
  const events: TurnStreamEvent[] = []
  const service = createExecutor(
    createProvider(async ({ signal }) => {
      signals.push(signal)
      if (signals.length === 2) started.resolve()
      return {
        async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
          if (!signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true })
            )
          yield* []
        }
      }
    })
  )
  service.startTurn({ ownerId: 'window-1', request }, (event) => events.push(event))
  service.startTurn(
    { ownerId: 'window-2', request: { ...request, sessionId: 'session-2' } },
    (event) => events.push(event)
  )
  await started.promise
  return { service, signals, events }
}

describe('TurnExecutor event delivery', () => {
  it('user cancels when model discovery stalls, then the session is released before discovery completes', async () => {
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<null>()
    const stream = vi.fn<ChatProvider['stream']>(async () => streamFrom([textChunk]))
    const service = createExecutor({
      stream,
      getModelCapabilities: () => {
        started.resolve()
        return pending.promise
      }
    })
    const events = collectEvents()
    service.startTurn({ ownerId: 'w', request }, events.emit)
    await started.promise
    const abort = service.abortTurn({ ownerId: 'w', requestId: request.requestId })
    try {
      const first = await Promise.race([
        abort.then(() => 'cancelled'),
        new Promise<string>((resolve) => setImmediate(() => resolve('still pending')))
      ])
      expect(first).toBe('cancelled')
      expect(service.isSessionExecuting(request.sessionId)).toBe(false)
    } finally {
      pending.resolve(null)
      await abort
    }
    expect(stream).not.toHaveBeenCalled()
    expect(events.events).toEqual([{ type: 'cancelled', requestId: request.requestId }])
  })

  it('user aborts only the matching run when targeting it, then one terminal event is emitted', async () => {
    const { service, signals, events } = await startPendingTurns()

    await Promise.all([
      service.abortTurn({ ownerId: 'window-1', requestId: 'request-1' }),
      service.abortTurn({ ownerId: 'window-1', requestId: 'request-1' })
    ])

    expect(signals.map((signal) => signal.aborted)).toEqual([true, false])
    expect(events.filter((event) => event.type !== 'context-measurement')).toEqual([
      { type: 'cancelled', requestId: 'request-1' }
    ])
  })

  it('user keeps same-ID requests isolated when aborting one owner, then only that owner is aborted', async () => {
    const { service, signals } = await startPendingTurns()

    service.abortAllTurns('window-1')

    expect(signals.map((signal) => signal.aborted)).toEqual([true, false])
  })

  it('user sees every active run aborted when the executor is disposed, then all signals abort', async () => {
    const { service, signals } = await startPendingTurns()

    service.dispose()

    expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
  })

  it('user sees every chunk when the provider streams normally, then one finish event follows', async () => {
    const recorded = collectEvents()
    const service = createExecutor(createProvider(async () => streamFrom([textChunk])))

    service.startTurn({ ownerId: 'window-1', request }, recorded.emit)
    await recorded.terminal

    expect(recorded.events[0]).toEqual({
      type: 'context-measurement',
      requestId: 'request-1',
      measurement: { policyId: 'unicode-heuristic-v1', estimatedInputTokens: 3 }
    })
    expect(recorded.events.filter((event) => event.type !== 'context-measurement')).toEqual([
      { type: 'chunk', requestId: 'request-1', chunk: textChunk },
      {
        type: 'chunk',
        requestId: 'request-1',
        chunk: { type: 'message-metadata', messageMetadata: { completionState: 'complete' } }
      },
      { type: 'finish', requestId: 'request-1' }
    ])
  })

  it('user sees a safe generic error when the stream fails, then upstream details are hidden', async () => {
    const recorded = collectEvents()
    const service = createExecutor(
      createProvider(async () => {
        throw new Error('upstream credential details')
      })
    )

    service.startTurn({ ownerId: 'window-1', request }, recorded.emit)
    await recorded.terminal

    expect(recorded.events.filter((event) => event.type !== 'context-measurement')).toEqual([
      {
        type: 'error',
        requestId: 'request-1',
        message: "Couldn't generate a response. Please try again."
      }
    ])
  })

  it('user sees a retry when the connection fails before any content, then the run finishes normally', async () => {
    const recorded = collectEvents()
    const stream = vi
      .fn<ChatProvider['stream']>()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(streamFrom([textChunk]))
    const service = createExecutor(createProvider(stream), { maxAttempts: 2, retryDelayMs: 0 })

    service.startTurn({ ownerId: 'window-1', request }, recorded.emit)
    await recorded.terminal

    expect(recorded.events.filter((event) => event.type !== 'context-measurement')).toEqual([
      { type: 'retry', requestId: 'request-1', attempt: 2, maxAttempts: 2, retryDelayMs: 0 },
      { type: 'chunk', requestId: 'request-1', chunk: textChunk },
      {
        type: 'chunk',
        requestId: 'request-1',
        chunk: { type: 'message-metadata', messageMetadata: { completionState: 'complete' } }
      },
      { type: 'finish', requestId: 'request-1' }
    ])
  })

  it('user keeps partial content when the connection fails mid-stream, then an error follows without retry', async () => {
    const recorded = collectEvents()
    const service = createExecutor(
      createProvider(async () => ({
        async *[Symbol.asyncIterator]() {
          yield textChunk
          throw new TypeError('fetch failed')
        }
      })),
      { maxAttempts: 2, retryDelayMs: 0 }
    )

    service.startTurn({ ownerId: 'window-1', request }, recorded.emit)
    await recorded.terminal

    expect(recorded.events.filter((event) => event.type !== 'context-measurement')).toEqual([
      { type: 'chunk', requestId: 'request-1', chunk: textChunk },
      {
        type: 'error',
        requestId: 'request-1',
        message: "Couldn't connect to the API endpoint. Check the API URL, network, VPN, or proxy."
      }
    ])
  })

  it('user gets the requested thinking effort when starting a turn, then it reaches the provider', async () => {
    const recorded = collectEvents()
    const stream = vi.fn<ChatProvider['stream']>(async () => streamFrom([]))
    const service = createExecutor({
      stream,
      getModelCapabilities: async () => ({
        selectableEfforts: ['default', 'high'],
        defaultEffort: 'default'
      })
    })

    service.startTurn(
      { ownerId: 'window-1', request: { ...request, thinkingEffort: 'high' } },
      recorded.emit
    )
    await recorded.terminal

    expect(stream).toHaveBeenCalledWith(expect.objectContaining({ thinkingEffort: 'high' }))
  })

  it('user configures maxSteps when tool steps exceed the limit, then CodingAgent records a step_limit failure', async () => {
    const cwd = await createTemporaryWorkspace('mico-turn-max-steps-')
    await writeFile(join(cwd, 'a.txt'), 'alpha', 'utf8')
    const store = new InMemorySessionStore()
    const session = store.createSession({ cwd, title: 'Step Limit Test' })
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'a.txt' })]),
        fauxResponse([fauxToolCall('Read', { file_path: 'a.txt' })]),
        fauxResponse('Should never reach step 3')
      ]
    })
    const configuration = {
      provider: 'ollama' as const,
      baseUrl: 'http://localhost:11434',
      modelId: 'qwen3'
    }
    const models: SessionModels = {
      resolveForSession: () => ({ provider, configuration, modelEntryId: profile.modelEntryId }),
      resolveForProfile: () => ({ provider, configuration, modelEntryId: profile.modelEntryId }),
      getCapabilities: provider.getModelCapabilities,
      getChatConfigurationForModelEntry: () => configuration,
      toProfile: (_cfg, _entryId, thinkingEffort) => ({ ...profile, thinkingEffort })
    }
    const agent = new CodingAgent({
      runtime: store,
      models,
      requestApproval: async () => true,
      toolProfile: 'minimal',
      maxSteps: 1
    })
    agents.push(agent)

    const recorded = collectEvents()
    agent.startTurn(
      {
        ownerId: 'window-1',
        request: {
          sessionId: session.id,
          requestId: 'req-step-limit',
          userMessage: { role: 'user', parts: [{ type: 'text', text: 'Read a.txt repeatedly' }] }
        }
      },
      recorded.emit
    )
    await recorded.terminal

    const terminal = recorded.events.at(-1)
    expect(terminal).toEqual({
      type: 'error',
      requestId: 'req-step-limit',
      message: expect.stringContaining('step limit (1 steps)')
    })
    expect(provider.getState().callCount).toBe(1)
  })

  it('user runs CodingAgent with extensions and InMemorySessionStore when tools execute, then custom tools blocks and hooks work end to end', async () => {
    const cwd = await createTemporaryWorkspace('mico-turn-extensions-')
    const store = new InMemorySessionStore()
    const session = store.createSession({ cwd, title: 'Extension Turn Test' })
    const hookOrder: string[] = []
    const echoTool = registerTool(
      defineAgentTool({
        name: 'Echo',
        description: 'Echoes text.',
        inputSchema: z.strictObject({ text: z.string() }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        execute: async ({ text }) => ({ output: `echo:${text}` })
      })
    )
    const extension = defineExtension({
      name: 'e2e-extension',
      setup(api) {
        api.registerTool(echoTool)
        api.registerPromptSection({
          id: 'custom-instructions',
          heading: 'Custom Rules',
          content: 'Prefer Echo over Bash.'
        })
        api.onBeforeTurn((event) => {
          hookOrder.push(`beforeTurn:${event.promptText}`)
        })
        api.onTransformContext(({ messages }) => {
          hookOrder.push(`transformContext:${messages.length}`)
          return undefined
        })
        api.onBeforeModelStep(({ step }) => {
          hookOrder.push(`beforeModelStep:${step}`)
          return undefined
        })
        api.onToolCall((event) => {
          if (event.toolName === 'Bash') {
            return { action: 'block', reason: 'Bash blocked by test extension.' }
          }
          return { action: 'allow' }
        })
        api.onAfterTurn((event) => {
          hookOrder.push(`afterTurn:${event.steps}:${event.aborted}`)
        })
      }
    })

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Echo', { text: 'hello' }, 'call-echo'),
          fauxToolCall('Bash', { command: 'echo forbidden' }, 'call-bash')
        ]),
        fauxResponse('Done using Echo.')
      ]
    })
    const configuration = {
      provider: 'ollama' as const,
      baseUrl: 'http://localhost:11434',
      modelId: 'qwen3'
    }
    const models: SessionModels = {
      resolveForSession: () => ({ provider, configuration, modelEntryId: profile.modelEntryId }),
      resolveForProfile: () => ({ provider, configuration, modelEntryId: profile.modelEntryId }),
      getCapabilities: provider.getModelCapabilities,
      getChatConfigurationForModelEntry: () => configuration,
      toProfile: (_cfg, _entryId, thinkingEffort) => ({ ...profile, thinkingEffort })
    }
    const agent = new CodingAgent({
      runtime: store,
      models,
      requestApproval: async () => true,
      toolProfile: 'minimal',
      promptPreset: 'minimal',
      cacheRetention: 'short',
      extensions: [extension]
    })
    agents.push(agent)

    const recorded = collectEvents()
    agent.startTurn(
      {
        ownerId: 'window-1',
        request: {
          sessionId: session.id,
          requestId: 'req-ext',
          userMessage: { role: 'user', parts: [{ type: 'text', text: 'Run tools' }] }
        }
      },
      recorded.emit
    )
    await recorded.terminal

    expect(recorded.events.at(-1)).toEqual({ type: 'finish', requestId: 'req-ext' })
    const firstRequest = provider.getState().requests[0]
    expect(firstRequest?.cacheRetention).toBe('short')
    expect(firstRequest?.sessionId).toBe(session.id)
    const systemPart = firstRequest?.messages[0]?.parts[0]
    expect(systemPart?.type === 'text' ? systemPart.text : '').toContain('Prefer Echo over Bash.')

    const secondRequest = provider.getState().requests[1]
    const toolMessage = secondRequest?.messages.find((message) => message.role === 'tool')
    expect(toolMessage?.role).toBe('tool')
    const toolParts = toolMessage?.role === 'tool' ? toolMessage.parts : []
    expect(toolParts).toEqual([
      expect.objectContaining({ toolCallId: 'call-echo', output: 'echo:hello', isError: false }),
      expect.objectContaining({
        toolCallId: 'call-bash',
        output: 'Bash blocked by test extension.',
        isError: true
      })
    ])

    expect(hookOrder).toEqual([
      'beforeTurn:Run tools',
      'transformContext:1',
      'beforeModelStep:1',
      'transformContext:3',
      'beforeModelStep:2',
      'afterTurn:2:false'
    ])
    expect(store.getDisplayMessages(session.id)).toHaveLength(2)
  })
})
