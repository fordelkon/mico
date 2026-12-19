import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxToolCall,
  ProviderError,
  type ChatProviderMessage,
  type ChatProviderTool
} from '@mico/ai-providers'
import type { UIMessageChunk } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import {
  AgentController,
  createAgentController,
  StepLimitError,
  type AgentAfterRunContext,
  type AgentBeforePassContext,
  type AgentBeforeRunContext,
  type AgentEvent,
  type AgentHistoryPort,
  type ModelLoopPrepareStepContext,
  type ToolExecution,
  type ToolExecutionPort
} from './index'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

const READ_TOOL: ChatProviderTool = {
  name: 'Read',
  description: 'Read a file.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } }
}

function makeToolExecution(toolCallId: string, toolName: string, output: string): ToolExecution {
  return {
    result: { type: 'tool-result', toolCallId, toolName, output, isError: false },
    trace: {
      toolCallId,
      toolName,
      input: {},
      output,
      isError: false,
      startedAt: 1,
      finishedAt: 2,
      durationMs: 1
    }
  }
}

describe('AgentController', () => {
  it('user sends a single prompt when configured with a system prompt, then text, history, and usage are returned', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('Hello world.', {
          usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 }
        })
      ]
    })
    const chunks: UIMessageChunk[] = []
    const controller = createAgentController({
      provider,
      systemPrompt: 'Be brief.',
      onChunk: (chunk) => chunks.push(chunk)
    })

    const result = await controller.prompt('Hi')

    expect(controller).toBeInstanceOf(AgentController)
    expect(result.text).toBe('Hello world.')
    expect(result.aborted).toBe(false)
    expect(result.steps).toHaveLength(1)
    expect(result.usage).toMatchObject({
      inputTokens: 12,
      outputTokens: 4,
      totalTokens: 16,
      stepsWithUsage: 1
    })
    expect(result.messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Hello world.' }] }
    ])
    expect(provider.getState().requests[0].messages).toEqual([
      { role: 'system', parts: [{ type: 'text', text: 'Be brief.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Hi' }] }
    ])
    expect(chunks.some((chunk) => chunk.type === 'text-delta')).toBe(true)

    const snapshot = controller.getState()
    expect(snapshot.isRunning).toBe(false)
    expect(snapshot.error).toBeNull()
    expect(snapshot.totalUsage).toEqual(result.usage)
  })

  it('user runs a multi-step tool loop when tools are supplied, then results replay and final text returns', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'README.md' }, 'call-1')], {
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 }
        }),
        fauxResponse('README contains docs.', {
          usage: { inputTokens: 40, outputTokens: 8, totalTokens: 48 }
        })
      ]
    })
    const registry: ToolExecutionPort = {
      executeBatch: async ({ calls, callbacks }) => {
        const execution = makeToolExecution(calls[0].toolCallId, calls[0].toolName, '# Docs')
        callbacks?.onExecutionSettled?.(execution)
        return [execution]
      }
    }
    const controller = createAgentController({
      provider,
      tools: [READ_TOOL],
      registry
    })

    const result = await controller.prompt('Inspect README')

    expect(result.text).toBe('README contains docs.')
    expect(result.steps).toHaveLength(2)
    expect(result.usage.totalTokens).toBe(78)
    expect(result.usage.stepsWithUsage).toBe(2)
    expect(provider.getState().requests[0].tools).toEqual([READ_TOOL])
    expect(result.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant'
    ])
  })

  it('user steers in all mode when multiple updates arrive mid-turn, then all steering texts apply together', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Applied all steering.')
      ]
    })
    const controller = createAgentController({
      provider,
      tools: [READ_TOOL],
      steeringMode: 'all',
      registry: {
        executeBatch: async ({ calls }) => {
          controller.steer('  First steer  ')
          controller.steer('   ')
          controller.steer('Second steer')
          return calls.map((call) => makeToolExecution(call.toolCallId, call.toolName, 'ok'))
        }
      }
    })

    const result = await controller.prompt('Start')

    expect(result.text).toBe('Applied all steering.')
    expect(provider.getState().callCount).toBe(2)
    expect(controller.getState().steeringQueue).toEqual([])
    const secondRequestTexts = provider
      .getState()
      .requests[1].messages.filter((message) => message.role === 'user')
      .map((message) => (message.parts[0]?.type === 'text' ? message.parts[0].text : ''))
    expect(secondRequestTexts).toEqual(['Start', 'First steer', 'Second steer'])
  })

  it('user steers in one-at-a-time mode when two updates arrive, then each update runs on its own step', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Handled first.'),
        fauxResponse('Handled second.')
      ]
    })
    const controller = createAgentController({
      provider,
      tools: [READ_TOOL],
      steeringMode: 'one-at-a-time',
      registry: {
        executeBatch: async ({ calls }) => {
          controller.steer('First correction')
          controller.steer('Second correction')
          return calls.map((call) => makeToolExecution(call.toolCallId, call.toolName, 'ok'))
        }
      }
    })

    const result = await controller.prompt('Start')

    expect(result.text).toBe('Handled second.')
    expect(provider.getState().callCount).toBe(3)
    expect(controller.getState().steeringQueue).toEqual([])
    const secondTexts = provider
      .getState()
      .requests[1].messages.filter((message) => message.role === 'user')
      .map((message) => (message.parts[0]?.type === 'text' ? message.parts[0].text : ''))
    const thirdTexts = provider
      .getState()
      .requests[2].messages.filter((message) => message.role === 'user')
      .map((message) => (message.parts[0]?.type === 'text' ? message.parts[0].text : ''))
    expect(secondTexts).toEqual(['Start', 'First correction'])
    expect(thirdTexts).toEqual(['Start', 'First correction', 'Second correction'])
  })

  it('user queues follow-ups when running in one-at-a-time or all mode, then follow-ups drain on success', async () => {
    const oneAtATimeProvider = createFauxChatProvider({
      responses: [fauxResponse('Turn 1.'), fauxResponse('Turn 2.'), fauxResponse('Turn 3.')]
    })
    const oneAtATime = createAgentController({
      provider: oneAtATimeProvider,
      followUpMode: 'one-at-a-time'
    })
    oneAtATime.followUp('  Second prompt  ')
    oneAtATime.followUp('  ')
    oneAtATime.followUp('Third prompt')

    const firstResult = await oneAtATime.prompt('First prompt')

    expect(firstResult.text).toBe('Turn 3.')
    expect(firstResult.steps).toHaveLength(3)
    expect(oneAtATimeProvider.getState().callCount).toBe(3)
    expect(oneAtATime.getState().followUpQueue).toEqual([])

    const allProvider = createFauxChatProvider({
      responses: [fauxResponse('Turn 1.'), fauxResponse('Batch turn.')]
    })
    const batchController = createAgentController({
      provider: allProvider,
      followUpMode: 'all'
    })
    batchController.followUp('Follow A')
    batchController.followUp('Follow B')

    const batchResult = await batchController.prompt('Initial')

    expect(batchResult.text).toBe('Batch turn.')
    expect(allProvider.getState().callCount).toBe(2)
    expect(batchController.getState().followUpQueue).toEqual([])
    const secondUserTexts = allProvider
      .getState()
      .requests[1].messages.filter((message) => message.role === 'user')
      .map((message) => (message.parts[0]?.type === 'text' ? message.parts[0].text : ''))
    expect(secondUserTexts).toEqual(['Initial', 'Follow A', 'Follow B'])
  })

  it('user encounters an error when follow-ups are queued, then follow-ups stay paused and error clears on recovery', async () => {
    const failure = new ProviderError('http', { status: 400 })
    const provider = createFauxChatProvider({
      responses: [fauxError(failure), fauxResponse('Recovered.')]
    })
    const controller = createAgentController({
      provider,
      maxAttempts: 1,
      retryDelayMs: 0
    })
    controller.followUp('Keep waiting')

    await expect(controller.prompt('Trigger failure')).rejects.toBe(failure)
    expect(controller.getState().error).toBe(failure)
    expect(controller.getState().followUpQueue).toEqual(['Keep waiting'])

    controller.clearQueues()
    expect(controller.getState().followUpQueue).toEqual([])

    const recovered = await controller.continue()
    expect(recovered.text).toBe('Recovered.')
    expect(controller.getState().error).toBeNull()
  })

  it('user continues a conversation when ending on user, tool, or queued assistant tails, then invalid tails are rejected', async () => {
    const emptyController = createAgentController({
      provider: createFauxChatProvider()
    })
    await expect(emptyController.continue()).rejects.toThrow(/without a conversation message/i)

    const systemOnly = createAgentController({
      provider: createFauxChatProvider(),
      initialMessages: [{ role: 'system', parts: [{ type: 'text', text: 'System only' }] }]
    })
    await expect(systemOnly.continue()).rejects.toThrow(/without a conversation message/i)

    const systemTail = createAgentController({
      provider: createFauxChatProvider(),
      initialMessages: [
        { role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
        { role: 'system', parts: [{ type: 'text', text: 'Trailing system' }] }
      ]
    })
    await expect(systemTail.continue()).rejects.toThrow(/last message is a system message/i)

    const assistantTailProvider = createFauxChatProvider({
      responses: [fauxResponse('Steered reply.'), fauxResponse('Follow-up reply.')]
    })
    const assistantTail = createAgentController({
      provider: assistantTailProvider,
      initialMessages: [
        { role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'Hello.' }] }
      ]
    })
    await expect(assistantTail.continue()).rejects.toThrow(/without queued steering or follow-up/i)

    assistantTail.steer('Adjust tone')
    const steered = await assistantTail.continue()
    expect(steered.text).toBe('Steered reply.')

    assistantTail.followUp('Next question')
    const followed = await assistantTail.continue()
    expect(followed.text).toBe('Follow-up reply.')

    const toolTailProvider = createFauxChatProvider({
      responses: [fauxResponse('Resumed after tool.')]
    })
    const toolTailMessages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Read file' }] },
      {
        role: 'assistant',
        parts: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'Read', argumentsJson: '{}' }]
      },
      {
        role: 'tool',
        parts: [
          { type: 'tool-result', toolCallId: 'c1', toolName: 'Read', output: 'ok', isError: false }
        ]
      }
    ]
    const toolTail = createAgentController({
      provider: toolTailProvider,
      initialMessages: toolTailMessages
    })
    const resumed = await toolTail.continue()
    expect(resumed.text).toBe('Resumed after tool.')
  })

  it('user aborts an active run when using abort or external signal, then follow-ups pause and result marks aborted', async () => {
    const toolStarted = deferred<void>()
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Should not run.')
      ]
    })
    const controller = createAgentController({
      provider,
      tools: [READ_TOOL],
      registry: {
        executeBatch: async ({ calls: _calls, signal }) => {
          toolStarted.resolve()
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
          return []
        }
      }
    })
    controller.followUp('Do not drain on abort')

    const runPromise = controller.prompt('Start work')
    await toolStarted.promise
    expect(controller.getState().isRunning).toBe(true)

    controller.abort()
    const abortedResult = await runPromise

    expect(abortedResult.aborted).toBe(true)
    expect(controller.getState().isRunning).toBe(false)
    expect(controller.getState().error).toBeNull()
    expect(controller.getState().followUpQueue).toEqual(['Do not drain on abort'])

    const externalAbort = new AbortController()
    externalAbort.abort(new Error('Cancelled upfront'))
    const preAbortedProvider = createFauxChatProvider({ responses: [fauxResponse('Unused')] })
    const preAbortedController = createAgentController({ provider: preAbortedProvider })
    const preAbortedResult = await preAbortedController.prompt('Never sent', {
      signal: externalAbort.signal
    })
    expect(preAbortedResult.aborted).toBe(true)
    expect(preAbortedProvider.getState().callCount).toBe(0)

    const liveSignalAbort = new AbortController()
    const liveStarted = deferred<void>()
    const liveController = createAgentController({
      provider: createFauxChatProvider({
        responses: [fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-live')])]
      }),
      tools: [READ_TOOL],
      registry: {
        executeBatch: async ({ calls: _calls, signal }) => {
          liveStarted.resolve()
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
          return []
        }
      }
    })
    const liveRun = liveController.prompt('Abort via external signal', {
      signal: liveSignalAbort.signal
    })
    await liveStarted.promise
    liveSignalAbort.abort(new Error('External cancel'))
    const liveResult = await liveRun
    expect(liveResult.aborted).toBe(true)
  })

  it('user invokes concurrent operations when a run is active, then prompt, continue, and reset are rejected while waitForIdle waits', async () => {
    const gate = deferred<void>()
    const started = deferred<void>()
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Finished.')
      ]
    })
    const controller = createAgentController({
      provider,
      tools: [READ_TOOL],
      registry: {
        executeBatch: async ({ calls }) => {
          started.resolve()
          await gate.promise
          return calls.map((call) => makeToolExecution(call.toolCallId, call.toolName, 'ok'))
        }
      }
    })

    await expect(controller.waitForIdle()).resolves.toBeUndefined()

    const activeRun = controller.prompt('First')
    await started.promise

    let idleResolved = false
    const idle = controller.waitForIdle().then(() => {
      idleResolved = true
    })

    await expect(controller.prompt('Concurrent')).rejects.toThrow(/already running/i)
    await expect(controller.continue()).rejects.toThrow(/already running/i)
    expect(() => controller.reset()).toThrow(/cannot reset while the agent is running/i)
    expect(idleResolved).toBe(false)

    gate.resolve()
    const result = await activeRun
    await idle

    expect(result.text).toBe('Finished.')
    expect(idleResolved).toBe(true)
  })

  it('user subscribes to events when listeners unsubscribe or throw, then remaining subscribers still receive the lifecycle', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxResponse('First.'), fauxResponse('Second.')]
    })
    const controller = createAgentController({ provider })
    const healthyEvents: string[] = []
    const removedEvents: string[] = []

    const unsubscribeRemoved = controller.subscribe((event) => removedEvents.push(event.type))
    controller.subscribe(() => {
      throw new Error('Listener failure')
    })
    controller.subscribe((event: AgentEvent) => healthyEvents.push(event.type))

    await controller.prompt('Run 1')
    unsubscribeRemoved()
    await controller.prompt('Run 2')

    expect(removedEvents).toEqual([
      'agent_start',
      'step_start',
      'text_delta',
      'step_end',
      'agent_end'
    ])
    expect(healthyEvents).toEqual([
      'agent_start',
      'step_start',
      'text_delta',
      'step_end',
      'agent_end',
      'agent_start',
      'step_start',
      'text_delta',
      'step_end',
      'agent_end'
    ])
  })

  it('user resets state when between runs, then history, queues, usage, and errors are cleared', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('Done.', { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })
      ]
    })
    const controller = createAgentController({ provider })
    await controller.prompt('Hello')
    controller.steer('Queued steer')
    controller.followUp('Queued follow-up')

    controller.reset()
    expect(controller.getState()).toEqual({
      messages: [],
      isRunning: false,
      steeringQueue: [],
      followUpQueue: [],
      totalUsage: {
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        stepsWithUsage: 0
      },
      error: null
    })

    const seed: ChatProviderMessage[] = [{ role: 'user', parts: [{ type: 'text', text: 'Seed' }] }]
    controller.reset(seed)
    expect(controller.getState().messages).toEqual(seed)
  })

  it('user configures transformContext, cacheRetention, sessionId, and step hooks when prompting, then options forward cleanly', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Final.')
      ]
    })
    const transformContext = vi.fn<
      (
        messages: readonly ChatProviderMessage[],
        toolsAllowed: boolean
      ) => { messages: ChatProviderMessage[]; tools?: readonly ChatProviderTool[] }
    >((messages) => ({
      messages: [...messages, { role: 'user', parts: [{ type: 'text', text: 'Injected note' }] }]
    }))
    const controller = createAgentController({
      provider,
      tools: [READ_TOOL],
      registry: {
        executeBatch: async ({ calls }) =>
          calls.map((call) => makeToolExecution(call.toolCallId, call.toolName, 'ok'))
      },
      cacheRetention: 'long',
      sessionId: 'session-42',
      maxSteps: 2,
      transformContext,
      prepareNextStep: ({ history }) => [
        ...history,
        { role: 'user', parts: [{ type: 'text', text: 'Post-step note' }] }
      ],
      onAfterStep: () => undefined
    })

    const result = await controller.prompt('Run')

    expect(result.text).toBe('Final.')
    expect(transformContext).toHaveBeenCalledTimes(2)
    const firstRequest = provider.getState().requests[0]
    expect(firstRequest.cacheRetention).toBe('long')
    expect(firstRequest.sessionId).toBe('session-42')
    expect(firstRequest.tools).toEqual([READ_TOOL])
    expect(firstRequest.messages.at(-1)).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: 'Injected note' }]
    })
    expect(
      provider
        .getState()
        .requests[1].messages.some(
          (message) =>
            message.role === 'user' &&
            message.parts[0]?.type === 'text' &&
            message.parts[0].text === 'Post-step note'
        )
    ).toBe(true)

    const customTool: ChatProviderTool = {
      name: 'CustomTool',
      description: 'Injected tool.',
      inputSchema: { type: 'object' }
    }
    const overrideToolsProvider = createFauxChatProvider({ responses: [fauxResponse('Ok.')] })
    const overrideController = createAgentController({
      provider: overrideToolsProvider,
      tools: [READ_TOOL],
      transformContext: (messages) => ({ messages: [...messages], tools: [customTool] })
    })
    await overrideController.prompt('Use custom tools')
    expect(overrideToolsProvider.getState().requests[0].tools).toEqual([customTool])

    const limitedProvider = createFauxChatProvider({
      responses: [fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')])]
    })
    const limitedController = createAgentController({
      provider: limitedProvider,
      maxSteps: 1,
      registry: {
        executeBatch: async ({ calls }) =>
          calls.map((call) => makeToolExecution(call.toolCallId, call.toolName, 'ok'))
      }
    })
    await expect(limitedController.prompt('Exceed')).rejects.toThrow(StepLimitError)
    expect(() => createAgentController({ provider, maxSteps: 0 })).toThrow(RangeError)
  })

  it('user clears queues and steers again when prepareNextStep is pending, then the new steer stays queued', async () => {
    const hookEntered = deferred<void>()
    const hookGate = deferred<void>()
    let hookCalls = 0
    const seenHookHistories: Array<readonly ChatProviderMessage[]> = []

    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Applied stale.'),
        fauxResponse('Applied fresh.')
      ]
    })
    const controller = createAgentController({
      provider,
      tools: [READ_TOOL],
      registry: {
        executeBatch: async ({ calls }) => {
          controller.steer('Stale steer')
          return calls.map((call) => makeToolExecution(call.toolCallId, call.toolName, 'ok'))
        }
      },
      prepareNextStep: async ({ history }) => {
        hookCalls += 1
        seenHookHistories.push(history)
        if (hookCalls === 1) {
          hookEntered.resolve()
          await hookGate.promise
        }
        return [...history]
      }
    })

    const runPromise = controller.prompt('Start')
    await hookEntered.promise
    controller.clearQueues()
    controller.steer('Fresh steer')
    hookGate.resolve()

    const result = await runPromise

    expect(result.text).toBe('Applied fresh.')
    expect(provider.getState().callCount).toBe(3)
    expect(controller.getState().steeringQueue).toEqual([])
    expect(seenHookHistories[0]?.at(-1)).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: 'Stale steer' }]
    })
    const step2UserTexts = provider
      .getState()
      .requests[1].messages.filter((message) => message.role === 'user')
      .map((message) => (message.parts[0]?.type === 'text' ? message.parts[0].text : ''))
    expect(step2UserTexts).toEqual(['Start', 'Stale steer'])
    const step3UserTexts = provider
      .getState()
      .requests[2].messages.filter((message) => message.role === 'user')
      .map((message) => (message.parts[0]?.type === 'text' ? message.parts[0].text : ''))
    expect(step3UserTexts).toEqual(['Start', 'Stale steer', 'Fresh steer'])
  })

  it('user hits output limit before the next step fails when prompting, then continuationPrompt persists on messages', async () => {
    const failure = new ProviderError('http', { status: 500 })
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('Partial answer.', { finishReason: 'length' }),
        fauxError(failure),
        fauxResponse('Resumed cleanly.')
      ]
    })
    const controller = createAgentController({
      provider,
      maxAttempts: 1,
      retryDelayMs: 0
    })

    await expect(controller.prompt('Write essay')).rejects.toBe(failure)

    expect(controller.getState().messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Write essay' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Partial answer.' }] },
      {
        role: 'user',
        parts: [
          {
            type: 'text',
            text: 'Output token limit hit. Resume directly from where you stopped. Do not apologize or recap.'
          }
        ]
      }
    ])

    const resumed = await controller.continue()
    expect(resumed.text).toBe('Resumed cleanly.')
  })

  it('user supplies an append-only history port when tools, steering, and follow-ups run, then entries append in order', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Pass 1 done.'),
        fauxResponse('Pass 2 done.')
      ]
    })
    const stored: ChatProviderMessage[] = []
    const timeline: string[] = []
    const seenPasses: Array<{ passIndex: number; count: number }> = []
    let resetCalls = 0

    const history: AgentHistoryPort = {
      getMessages: () => [...stored],
      append: (messages) => {
        stored.push(...messages)
        timeline.push(`append:${messages.map((message) => message.role).join(',')}`)
      },
      flush: async () => {
        timeline.push('flush')
      }
    }

    const controller = createAgentController({
      provider,
      history,
      tools: [READ_TOOL],
      registry: {
        executeBatch: async ({ calls }) => {
          controller.steer('Focus on summary')
          return calls.map((call) => makeToolExecution(call.toolCallId, call.toolName, 'file body'))
        }
      },
      prepareNextStep: ({ history: stepHistory }) => [...stepHistory],
      onBeforeRun: ({ text }) => {
        timeline.push(`beforeRun:${text ?? ''}`)
      },
      onBeforePass: ({ passIndex, history: passHistory }: AgentBeforePassContext) => {
        seenPasses.push({ passIndex, count: passHistory.length })
        timeline.push(`beforePass:${passIndex}`)
      },
      onAfterRun: ({ text, aborted }: AgentAfterRunContext) => {
        timeline.push(`afterRun:${aborted ? 'aborted' : text}`)
      },
      onReset: () => {
        resetCalls += 1
        stored.length = 0
      }
    })
    controller.followUp('Follow-up question')

    const result = await controller.prompt('Start')

    expect(result.text).toBe('Pass 2 done.')
    expect(result.aborted).toBe(false)
    expect(seenPasses).toEqual([
      { passIndex: 0, count: 1 },
      { passIndex: 1, count: 6 }
    ])
    expect(stored.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
      'assistant',
      'user',
      'assistant'
    ])
    expect(
      stored
        .filter((message) => message.role === 'user')
        .map((message) => (message.parts[0]?.type === 'text' ? message.parts[0].text : ''))
    ).toEqual(['Start', 'Focus on summary', 'Follow-up question'])
    expect(timeline).toEqual([
      'beforeRun:Start',
      'append:user',
      'flush',
      'beforePass:0',
      'append:assistant,tool',
      'append:user',
      'append:assistant',
      'flush',
      'append:user',
      'flush',
      'beforePass:1',
      'append:assistant',
      'flush',
      'flush',
      'afterRun:Pass 2 done.'
    ])

    controller.reset()
    expect(resetCalls).toBe(1)
    expect(controller.getState().messages).toEqual([])
  })

  it('user encounters a flush error when finalizing a run, then clean runs fail while primary errors stay unmasked', async () => {
    const cleanFlushError = new Error('Final flush disk full')
    let cleanFlushes = 0
    const cleanAfterRuns: AgentAfterRunContext[] = []
    const cleanStore: ChatProviderMessage[] = []
    const cleanController = createAgentController({
      provider: createFauxChatProvider({ responses: [fauxResponse('Done.')] }),
      history: {
        getMessages: () => [...cleanStore],
        append: (messages) => cleanStore.push(...messages),
        flush: async () => {
          cleanFlushes += 1
          if (cleanFlushes === 3) throw cleanFlushError
        }
      },
      onAfterRun: (context) => {
        cleanAfterRuns.push(context)
      }
    })

    await expect(cleanController.prompt('Clean turn')).rejects.toBe(cleanFlushError)
    expect(cleanController.getState().error).toBe(cleanFlushError)
    expect(cleanAfterRuns).toEqual([
      {
        text: 'Done.',
        steps: expect.any(Array),
        aborted: false,
        error: cleanFlushError
      }
    ])

    const primaryError = new ProviderError('http', { status: 400 })
    const secondaryFlushError = new Error('Ignored finally flush error')
    let failedFlushes = 0
    const failedAfterRuns: AgentAfterRunContext[] = []
    const failedStore: ChatProviderMessage[] = []
    const failedController = createAgentController({
      provider: createFauxChatProvider({ responses: [fauxError(primaryError)] }),
      maxAttempts: 1,
      retryDelayMs: 0,
      history: {
        getMessages: () => [...failedStore],
        append: (messages) => failedStore.push(...messages),
        flush: async () => {
          failedFlushes += 1
          if (failedFlushes === 2) throw secondaryFlushError
        }
      },
      onAfterRun: (context) => {
        failedAfterRuns.push(context)
      }
    })

    await expect(failedController.prompt('Failing turn')).rejects.toBe(primaryError)
    expect(failedController.getState().error).toBe(primaryError)
    expect(failedAfterRuns).toEqual([
      {
        text: '',
        steps: [],
        aborted: false,
        error: primaryError
      }
    ])

    const abortFlushError = new Error('Ignored abort flush error')
    let abortFlushes = 0
    const abortAfterRuns: AgentAfterRunContext[] = []
    const abortStore: ChatProviderMessage[] = []
    const abortController = createAgentController({
      provider: createFauxChatProvider({ responses: [fauxResponse('Unused.')] }),
      history: {
        getMessages: () => [...abortStore],
        append: (messages) => abortStore.push(...messages),
        flush: async () => {
          abortFlushes += 1
          if (abortFlushes === 2) throw abortFlushError
        }
      },
      onBeforePass: () => {
        abortController.abort()
      },
      onAfterRun: (context) => {
        abortAfterRuns.push(context)
      }
    })

    const abortedResult = await abortController.prompt('Abort in pass')
    expect(abortedResult.aborted).toBe(true)
    expect(abortController.getState().error).toBeNull()
    expect(abortAfterRuns).toEqual([
      {
        text: '',
        steps: [],
        aborted: true
      }
    ])
  })

  it('user aborts while onBeforeRun is pending when starting a prompt, then single-flight holds and history stays clean', async () => {
    const beforeEntered = deferred<void>()
    let observedBeforeContext: AgentBeforeRunContext | undefined
    let beforePassCalls = 0
    const afterRuns: AgentAfterRunContext[] = []
    const provider = createFauxChatProvider({ responses: [fauxResponse('Never sent.')] })

    const controller = createAgentController({
      provider,
      onBeforeRun: async (context) => {
        observedBeforeContext = context
        beforeEntered.resolve()
        await new Promise<void>((_resolve, reject) => {
          context.signal.addEventListener('abort', () => reject(context.signal.reason), {
            once: true
          })
        })
      },
      onBeforePass: () => {
        beforePassCalls += 1
      },
      onAfterRun: (context) => {
        afterRuns.push(context)
      }
    })

    const runPromise = controller.prompt('Blocked prompt')
    await beforeEntered.promise

    expect(controller.getState().isRunning).toBe(true)
    expect(observedBeforeContext?.text).toBe('Blocked prompt')
    expect(observedBeforeContext?.signal.aborted).toBe(false)
    await expect(controller.prompt('Concurrent')).rejects.toThrow(/already running/i)

    controller.abort()
    expect(observedBeforeContext?.signal.aborted).toBe(true)

    const result = await runPromise
    expect(result.aborted).toBe(true)
    expect(result.messages).toEqual([])
    expect(provider.getState().callCount).toBe(0)
    expect(beforePassCalls).toBe(0)
    expect(afterRuns).toEqual([{ text: '', steps: [], aborted: true }])
    expect(controller.getState().isRunning).toBe(false)
  })

  it('user awaits waitForIdle when onAfterRun runs async teardown, then idle resolves only after onAfterRun completes', async () => {
    const afterEntered = deferred<void>()
    const afterGate = deferred<void>()
    const provider = createFauxChatProvider({ responses: [fauxResponse('Complete.')] })
    let runningDuringAfterRun = false
    let receivedAfterContext: AgentAfterRunContext | undefined

    const controller = createAgentController({
      provider,
      onAfterRun: async (context) => {
        runningDuringAfterRun = controller.getState().isRunning
        receivedAfterContext = context
        afterEntered.resolve()
        await afterGate.promise
      }
    })

    const runPromise = controller.prompt('Work')
    await afterEntered.promise

    let idleResolved = false
    const idlePromise = controller.waitForIdle().then(() => {
      idleResolved = true
    })
    await Promise.resolve()

    expect(runningDuringAfterRun).toBe(true)
    expect(controller.getState().isRunning).toBe(true)
    expect(idleResolved).toBe(false)
    await expect(controller.prompt('Too early')).rejects.toThrow(/already running/i)

    afterGate.resolve()
    const result = await runPromise
    await idlePromise

    expect(idleResolved).toBe(true)
    expect(controller.getState().isRunning).toBe(false)
    expect(result.text).toBe('Complete.')
    expect(receivedAfterContext).toEqual({
      text: 'Complete.',
      steps: result.steps,
      aborted: false
    })
  })

  it('user provides a custom prepareStep when prompting, then step context and overrides replace static defaults', async () => {
    const dynamicTool: ChatProviderTool = {
      name: 'DynamicTool',
      description: 'Injected dynamically per step.',
      inputSchema: { type: 'object' }
    }
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('DynamicTool', {}, 'call-1')]),
        fauxResponse('Dynamic step 2.'),
        fauxResponse('Continued.')
      ]
    })
    const seenPrepareSteps: Array<{ toolsAllowed: boolean; context: ModelLoopPrepareStepContext }> =
      []
    const beforeRunTexts: Array<string | undefined> = []

    const controller = createAgentController({
      provider,
      systemPrompt: 'Static prompt that should be overridden',
      tools: [READ_TOOL],
      registry: {
        executeBatch: async ({ calls }) =>
          calls.map((call) => makeToolExecution(call.toolCallId, call.toolName, 'dynamic ok'))
      },
      onBeforeRun: ({ text }) => {
        beforeRunTexts.push(text)
      },
      prepareStep: (history, toolsAllowed, context) => {
        seenPrepareSteps.push({ toolsAllowed, context })
        return {
          messages: [
            { role: 'system', parts: [{ type: 'text', text: `Dynamic step ${context.step}` }] },
            ...history
          ],
          tools: toolsAllowed ? [dynamicTool] : undefined
        }
      }
    })

    const result = await controller.prompt('Run dynamic')
    expect(result.text).toBe('Dynamic step 2.')
    expect(seenPrepareSteps).toEqual([
      {
        toolsAllowed: true,
        context: { step: 1, toolsAllowed: true, elapsedMs: expect.any(Number) }
      },
      {
        toolsAllowed: true,
        context: { step: 2, toolsAllowed: true, elapsedMs: expect.any(Number) }
      }
    ])
    expect(provider.getState().requests[0]?.messages[0]).toEqual({
      role: 'system',
      parts: [{ type: 'text', text: 'Dynamic step 1' }]
    })
    expect(provider.getState().requests[0]?.tools).toEqual([dynamicTool])
    expect(provider.getState().requests[1]?.messages[0]).toEqual({
      role: 'system',
      parts: [{ type: 'text', text: 'Dynamic step 2' }]
    })

    controller.followUp('Continue without prompt text')
    const continued = await controller.continue()
    expect(continued.text).toBe('Continued.')
    expect(beforeRunTexts).toEqual(['Run dynamic', undefined])
  })

  it('user disables tools after five failures when cacheRetention is active or none, then prefix tools follow retention', async () => {
    const failingRegistry: ToolExecutionPort = {
      executeBatch: async ({ calls }) =>
        calls.map((call) => ({
          result: {
            type: 'tool-result' as const,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            output: 'permission denied',
            isError: true
          },
          trace: {
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            input: call.input,
            output: 'permission denied',
            isError: true,
            startedAt: 1,
            finishedAt: 2,
            durationMs: 1
          }
        }))
    }
    const repeatedResponses = () => [
      fauxResponse([fauxToolCall('Read', { path: 'secret.ts' }, 'f1')]),
      fauxResponse([fauxToolCall('Read', { path: 'secret.ts' }, 'f2')]),
      fauxResponse([fauxToolCall('Read', { path: 'secret.ts' }, 'f3')]),
      fauxResponse([fauxToolCall('Read', { path: 'secret.ts' }, 'f4')]),
      fauxResponse([fauxToolCall('Read', { path: 'secret.ts' }, 'f5')]),
      fauxResponse('Summary after tools disabled.')
    ]

    const defaultRetentionProvider = createFauxChatProvider({ responses: repeatedResponses() })
    const defaultRetentionController = createAgentController({
      provider: defaultRetentionProvider,
      tools: [READ_TOOL],
      registry: failingRegistry
    })
    const defaultResult = await defaultRetentionController.prompt('Read secret')
    expect(defaultResult.text).toBe('Summary after tools disabled.')
    const defaultFinalRequest = defaultRetentionProvider.getState().requests[5]
    expect(defaultFinalRequest?.tools).toEqual([READ_TOOL])
    expect(defaultFinalRequest?.toolChoice).toBe('none')

    const shortRetentionProvider = createFauxChatProvider({ responses: repeatedResponses() })
    const shortRetentionController = createAgentController({
      provider: shortRetentionProvider,
      tools: [READ_TOOL],
      registry: failingRegistry,
      cacheRetention: 'short'
    })
    await shortRetentionController.prompt('Read secret with short cache')
    const shortFinalRequest = shortRetentionProvider.getState().requests[5]
    expect(shortFinalRequest?.tools).toEqual([READ_TOOL])
    expect(shortFinalRequest?.toolChoice).toBe('none')

    const noCacheProvider = createFauxChatProvider({ responses: repeatedResponses() })
    const noCacheController = createAgentController({
      provider: noCacheProvider,
      tools: [READ_TOOL],
      registry: failingRegistry,
      cacheRetention: 'none'
    })
    await noCacheController.prompt('Read secret without cache')
    const noCacheFinalRequest = noCacheProvider.getState().requests[5]
    expect(noCacheFinalRequest?.tools).toBeUndefined()
    expect(noCacheFinalRequest?.toolChoice).toBeUndefined()
  })
})
