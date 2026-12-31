import {
  ProviderError,
  providerFinish,
  transformMessages,
  type ChatProvider,
  type ChatProviderMessage,
  type ChatProviderStreamInput,
  type ProviderStreamPart
} from '@mico/ai-providers'
import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxText,
  fauxThinking,
  fauxToolCall
} from '@mico/ai-providers/testing'
import { describe, expect, it, vi } from 'vitest'
import {
  addProviderUsage,
  createTelemetryCollector,
  emptyAggregatedUsage,
  OutputTokenLimitError,
  runModelLoop,
  StepLimitError,
  type AfterStepContext,
  type AgentEvent,
  type AgentStep,
  type ExecutionJournal,
  type ModelLoopInput,
  type ModelLoopPrepareStepContext,
  type ToolCall,
  type ToolExecution,
  type ToolExecutionPort,
  type ToolExecutionSettled,
  type ToolOutputDelta
} from '../index'
import { createToolPort, deferred, makeToolExecution, providerOf } from '../test-helpers'
import { RepeatedToolFailures } from './repeated-tool-failures'

function scriptedInput(
  turns: ProviderStreamPart[][],
  requests: ChatProviderStreamInput[] = []
): ModelLoopInput {
  const provider = providerOf(async (input) => {
    const turn = turns[requests.length]
    requests.push(input)
    return (async function* () {
      yield* turn
    })()
  })
  return {
    provider,
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'Answer fully.' }] }],
    thinkingEffort: 'none',
    signal: new AbortController().signal
  }
}

function makeExecution(toolCallId: string, toolName: string, output: string) {
  return makeToolExecution(
    { toolCallId, toolName, input: { target: toolCallId } },
    { output, startedAt: 10, finishedAt: 20 }
  )
}

describe('runModelLoop', () => {
  it('user withdraws tools when a reply is truncated, then output recovery cannot dispatch a call', async () => {
    const dispatch = vi
      .fn<ToolExecutionPort['executeBatch']>()
      .mockRejectedValue(new Error('Unexpected dispatch'))
    const input = scriptedInput([
      [
        { type: 'text-delta', id: 'draft', delta: 'Incomplete' },
        providerFinish({ reason: 'length' })
      ],
      [
        {
          type: 'tool-input-available',
          toolName: 'Write',
          toolCallId: 'late',
          input: { path: 'x' }
        }
      ]
    ])
    await expect(
      runModelLoop({
        ...input,
        maxAttempts: 1,
        maxSteps: 2,
        registry: { executeBatch: dispatch },
        onAfterStep: () => ({ action: 'continue', disableTools: true })
      })
    ).rejects.toThrow(/text-only continuation/i)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('user gets a completed answer when the output limit is hit, then the run resumes', async () => {
    const requests: ChatProviderStreamInput[] = []
    const input = scriptedInput(
      [
        [
          { type: 'text-delta', id: 'answer', delta: 'Partial answer. ' },
          providerFinish({ reason: 'length' })
        ],
        [{ type: 'text-delta', id: 'answer', delta: 'Completed.' }]
      ],
      requests
    )

    const deltas: string[] = []
    await runModelLoop({
      ...input,
      onEvent: (event) => {
        if (event.type === 'text_delta') deltas.push(event.delta)
      }
    })

    expect(deltas).toEqual(['Partial answer. ', 'Completed.'])
    expect(requests).toHaveLength(2)
    expect(requests[1]?.messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Answer fully.' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Partial answer. ' }] },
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
  })

  it('user receives an unknown provider finish when the stream ends, then completion is rejected', async () => {
    await expect(
      runModelLoop(scriptedInput([[providerFinish({ reason: 'unknown' })]]))
    ).rejects.toMatchObject({
      name: 'ProviderError',
      kind: 'provider'
    })
  })

  it('user sees an error when tools are used outside a project, then the run fails', async () => {
    const input = scriptedInput([
      [
        {
          type: 'tool-input-available',
          toolCallId: 'call-1',
          toolName: 'Read',
          input: { file_path: 'a.txt' }
        }
      ]
    ])

    await expect(runModelLoop(input)).rejects.toThrow(
      'The model requested a tool outside a project session.'
    )
  })

  it('user requests a tool when recording model intent fails, then dispatch never starts', async () => {
    const input = scriptedInput([
      [
        {
          type: 'tool-input-available',
          toolCallId: 'read-1',
          toolName: 'Read',
          input: { path: 'notes.md' }
        }
      ]
    ])
    const executeBatch = vi.fn<ToolExecutionPort['executeBatch']>()
    const failure = new Error('Session storage is unavailable.')

    await expect(
      runModelLoop({
        ...input,
        registry: { executeBatch },
        journal: {
          recordModelStep: () => {
            throw failure
          },
          recordToolExecutionStarted: () => {},
          recordToolExecutionSettled: () => {}
        }
      })
    ).rejects.toBe(failure)
    expect(executeBatch).not.toHaveBeenCalled()
  })

  it('user sees a failure when the output limit is hit twice, then the run stops', async () => {
    const input = scriptedInput([
      [providerFinish({ reason: 'length' })],
      [providerFinish({ reason: 'length' })]
    ])

    await expect(runModelLoop(input)).rejects.toThrow('output token limit twice')
  })

  it('user encounters repeated invalid calls when a model ignores the final prompt, then further tools cannot run', async () => {
    const requests: ChatProviderStreamInput[] = []
    const steps: AgentStep[] = []
    const continuations: Array<{ step: number; text: string }> = []
    const dispatch = vi.fn<ToolExecutionPort['executeBatch']>(async () => [])
    const settle = vi.fn<ExecutionJournal['recordToolExecutionSettled']>()
    const invalid: ProviderStreamPart[][] = Array.from({ length: 5 }, (_, index) => [
      {
        type: 'tool-input-error',
        toolName: 'Read',
        toolCallId: `invalid-${index}`,
        input: '{',
        errorText: 'Invalid JSON.'
      }
    ])
    const input = scriptedInput(
      [
        ...invalid,
        [
          {
            type: 'tool-input-available',
            toolName: 'Write',
            toolCallId: 'late',
            input: { path: 'x' }
          }
        ]
      ],
      requests
    )
    await expect(
      runModelLoop({
        ...input,
        registry: { executeBatch: dispatch },
        onEvent: (event) => {
          if (event.type === 'step_end') steps.push(event.step)
          if (event.type === 'continuation_injected') {
            continuations.push({ step: event.step, text: event.text })
          }
        },
        journal: {
          recordModelStep: () => {},
          recordToolExecutionStarted: () => {},
          recordToolExecutionSettled: settle
        }
      })
    ).rejects.toThrow(/repeated tool failures/i)
    expect(dispatch).not.toHaveBeenCalled()
    expect(settle).toHaveBeenLastCalledWith(
      expect.objectContaining({
        index: 6,
        result: expect.objectContaining({ toolCallId: 'late', isError: true }),
        trace: expect.objectContaining({ input: { path: 'x' }, errorKind: 'blocked' })
      })
    )
    expect(continuations).toEqual([
      { step: 3, text: expect.stringMatching(/different approach/i) },
      { step: 5, text: expect.stringMatching(/summarize/i) }
    ])
    expect('continuationPrompt' in steps[2]).toBe(false)
    expect('continuationPrompt' in steps[4]).toBe(false)
    expect(requests[5].messages.slice(-2)).toEqual([
      { role: 'tool', parts: steps[4].toolResults },
      { role: 'user', parts: [{ type: 'text', text: continuations[1].text }] }
    ])
  })

  it('user supplies initial messages when steering and tool steps run, then the caller array stays untouched', async () => {
    const initialMessages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Start task.' }] }
    ]
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Done after steer.')
      ]
    })
    let pendingSteering: string[] = ['Also check tests.']

    await runModelLoop({
      provider,
      messages: initialMessages,
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      registry: {
        executeBatch: async ({ calls, callbacks }) => {
          const execution = makeExecution(calls[0].toolCallId, calls[0].toolName, 'file body')
          callbacks?.onExecutionSettled?.(execution)
          return [execution]
        }
      },
      getSteering: () => {
        if (!pendingSteering.length) return undefined
        const texts = [...pendingSteering]
        return {
          texts,
          apply: () => {
            pendingSteering = []
          }
        }
      }
    })

    expect(initialMessages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Start task.' }] }
    ])
    expect(provider.getState().requests).toHaveLength(2)
  })

  it('user sets a step limit when the agent exceeds maxSteps, then StepLimitError stops dispatch', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse([fauxToolCall('Read', { path: 'b.ts' }, 'call-2')]),
        fauxResponse('Should not run.')
      ]
    })
    const registry: ToolExecutionPort = {
      executeBatch: async ({ calls }) =>
        calls.map((call) => makeExecution(call.toolCallId, call.toolName, 'ok'))
    }

    await expect(
      runModelLoop({
        provider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Loop tools.' }] }],
        registry,
        thinkingEffort: 'none',
        maxSteps: 2,
        signal: new AbortController().signal
      })
    ).rejects.toThrow(StepLimitError)
    expect(provider.getState().callCount).toBe(2)

    await expect(
      runModelLoop({
        provider: createFauxChatProvider({ responses: [fauxResponse('Never called')] }),
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Invalid limit.' }] }],
        thinkingEffort: 'none',
        maxSteps: 0,
        signal: new AbortController().signal
      })
    ).rejects.toThrow(RangeError)
  })

  it('user receives truncated tool calls when finishReason is length, then tools never execute and model recovers', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Write', { path: 'big.txt', content: 'partial' }, 'trunc-1')], {
          finishReason: 'length'
        }),
        fauxResponse('Retried cleanly.')
      ]
    })
    const executeBatch = vi.fn<ToolExecutionPort['executeBatch']>()
    const events: AgentEvent[] = []

    const result = await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Write file.' }] }],
      registry: { executeBatch },
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event)
    })

    expect(executeBatch).not.toHaveBeenCalled()
    expect(result.text).toBe('Retried cleanly.')
    expect(result.toolTraces).toHaveLength(1)
    expect(result.toolTraces[0]).toMatchObject({
      toolCallId: 'trunc-1',
      toolName: 'Write',
      input: { path: 'big.txt', content: 'partial' },
      isError: true,
      errorKind: 'execution'
    })
    expect(result.toolTraces[0].output).toContain('truncated by the model output token limit')
    expect(result.steps[0].toolResults).toEqual([
      {
        type: 'tool-result',
        toolCallId: 'trunc-1',
        toolName: 'Write',
        output:
          'This tool call was truncated by the model output token limit and was not executed. Retry with concise arguments.',
        isError: true
      }
    ])
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool_execution_end',
        step: 1,
        execution: expect.objectContaining({
          result: expect.objectContaining({ toolCallId: 'trunc-1', isError: true })
        })
      })
    )
    expect(provider.getState().callCount).toBe(2)
  })

  it('user runs parallel tools when the second settles first, then UI streams live while history preserves submission order', async () => {
    const firstGate = deferred<void>()
    const secondDone = deferred<void>()
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Read', { path: 'slow.ts' }, 'call-a'),
          fauxToolCall('Read', { path: 'fast.ts' }, 'call-b')
        ]),
        fauxResponse('All done.')
      ]
    })
    const eventEndIds: string[] = []

    const registry: ToolExecutionPort = {
      executeBatch: async ({ calls, callbacks }) => {
        const execA = makeExecution(calls[0].toolCallId, calls[0].toolName, 'slow-result')
        const execB = makeExecution(calls[1].toolCallId, calls[1].toolName, 'fast-result')
        const runA = firstGate.promise.then(() => {
          callbacks?.onExecutionSettled?.(execA)
          return execA
        })
        const runB = Promise.resolve().then(() => {
          callbacks?.onExecutionSettled?.(execB)
          secondDone.resolve()
          return execB
        })
        await secondDone.promise
        expect(eventEndIds).toEqual(['call-b'])
        firstGate.resolve()
        return Promise.all([runA, runB])
      }
    }

    const result = await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Read two files.' }] }],
      registry,
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      onEvent: (event) => {
        if (event.type === 'tool_execution_end') eventEndIds.push(event.execution.result.toolCallId)
      }
    })

    expect(eventEndIds).toEqual(['call-b', 'call-a'])
    expect(result.toolTraces.map((trace) => trace.toolCallId)).toEqual(['call-b', 'call-a'])
    expect(result.steps[0].toolResults.map((result) => result.toolCallId)).toEqual([
      'call-a',
      'call-b'
    ])
    const replayedToolMsg = provider.getState().requests[1].messages.find((m) => m.role === 'tool')
    expect(
      replayedToolMsg?.role === 'tool' ? replayedToolMsg.parts.map((p) => p.toolCallId) : []
    ).toEqual(['call-a', 'call-b'])
  })

  it.each([
    { scenario: 'distinct IDs without callbacks', secondId: 'b', early: false },
    { scenario: 'distinct IDs with only the second callback', secondId: 'b', early: true },
    { scenario: 'repeated IDs without callbacks', secondId: 'a', early: false },
    { scenario: 'repeated IDs with only the second callback', secondId: 'a', early: true }
  ])(
    'user runs a batch when the model sends $scenario, then results publish once and replay in order',
    async ({ secondId, early }) => {
      const requests: ChatProviderStreamInput[] = []
      const input = scriptedInput(
        [
          [
            {
              type: 'tool-input-available',
              toolCallId: 'a',
              toolName: 'Read',
              input: { path: 'a.ts' }
            },
            {
              type: 'tool-input-available',
              toolCallId: secondId,
              toolName: 'Read',
              input: { path: 'b.ts' }
            }
          ],
          [{ type: 'text-delta', id: 'done', delta: 'Done.' }]
        ],
        requests
      )
      const ends: string[] = []
      const journal: ToolExecutionSettled[] = []
      const order: string[] = []

      const result = await runModelLoop({
        ...input,
        registry: {
          executeBatch: async ({ calls, callbacks }) => {
            const results = calls.map((call, index) =>
              makeToolExecution(call, { output: `out-${index}` })
            )
            if (early) callbacks?.onExecutionSettled?.(structuredClone(results[1]))
            return results
          }
        },
        onEvent: (event) => {
          if (event.type === 'tool_execution_end') {
            ends.push(event.execution.result.output)
            order.push(`event:${event.execution.result.output}`)
          }
        },
        journal: {
          recordModelStep: () => {},
          recordToolExecutionStarted: () => {},
          recordToolExecutionSettled: (entry) => {
            journal.push(entry)
            order.push(`journal:${entry.result.output}`)
          }
        }
      })

      const ids = result.steps[0].assistant.parts
        .filter((part) => part.type === 'tool-call')
        .map((part) => part.toolCallId)
      expect(ids).toHaveLength(2)
      expect(ids[0]).toBe('a')
      expect(ids[1]).not.toBe('a')
      const replay = [
        { type: 'tool-result', toolName: 'Read', toolCallId: 'a', output: 'out-0', isError: false },
        {
          type: 'tool-result',
          toolName: 'Read',
          toolCallId: secondId === 'a' ? ids[1] : secondId,
          output: 'out-1',
          isError: false
        }
      ]
      const published = early ? [replay[1], replay[0]] : replay
      const expected = published.map((result) => result.output)
      expect(ends).toEqual(expected)
      expect(result.toolTraces.map((trace) => trace.output)).toEqual(expected)
      expect(order).toEqual(expected.flatMap((output) => [`journal:${output}`, `event:${output}`]))
      expect(journal.map(({ index, result }) => ({ index, result }))).toEqual(
        published.map((result) => ({ index: 1, result }))
      )
      expect(result.steps[0].toolResults).toEqual(replay)
      expect(requests[1].messages).toContainEqual({ role: 'tool', parts: replay })
    }
  )

  it('user streams duplicate call IDs when an alias collides, then events and replay keep every pair without a stale response ID', async () => {
    const requests: ChatProviderStreamInput[] = []
    const events: AgentEvent[] = []
    const rawIds = ['call_mico_1_1', 'd', 'd', 'call_mico_1_2']
    const calls = rawIds.flatMap((toolCallId): ProviderStreamPart[] => [
      { type: 'tool-input-start', toolCallId, toolName: 'Read' },
      { type: 'tool-input-delta', toolCallId, inputTextDelta: '{}' },
      { type: 'tool-input-available', toolCallId, toolName: 'Read', input: {} }
    ])
    await runModelLoop({
      ...scriptedInput(
        [
          [
            ...calls,
            {
              type: 'provider-finish',
              reason: 'tool-calls',
              continuation: { provider: 'openai-responses', responseId: 'resp-1' }
            }
          ],
          [{ type: 'text-delta', id: 'done', delta: 'Done.' }]
        ],
        requests
      ),
      registry: createToolPort(),
      onEvent: (event) => events.push(event)
    })
    const ids = events
      .filter((event) => event.type === 'tool_input_start')
      .map((event) => event.toolCallId)
    expect(new Set(ids).size).toBe(rawIds.length)
    expect(ids.slice(0, 2)).toEqual(rawIds.slice(0, 2))
    expect(
      events.filter((event) => event.type === 'tool_input_delta').map((event) => event.toolCallId)
    ).toEqual(ids)
    expect(
      events.filter((event) => event.type === 'tool_call').map((event) => event.call.toolCallId)
    ).toEqual(ids)
    const replay = transformMessages(requests[1].messages, {
      targetProvider: 'openai-responses',
      targetModelId: 'test'
    })
    const assistant = replay.find((m) => m.role === 'assistant')
    expect(assistant?.replay).toBeUndefined()
    expect(assistant?.providerMetadata?.mico.originalToolCallIds).toEqual({
      [ids[2]]: rawIds[2],
      [ids[3]]: rawIds[3]
    })
    expect(assistant?.parts).toMatchObject(ids.map((toolCallId) => ({ toolCallId })))
    expect(replay.find((m) => m.role === 'tool')?.parts.map((part) => part.toolCallId)).toEqual(ids)
  })

  it('user receives overlapping starts when a call ID is still open, then no ambiguous tool runs', async () => {
    const executeBatch = vi.fn<ToolExecutionPort['executeBatch']>()
    await expect(
      runModelLoop({
        ...scriptedInput([
          [
            { type: 'tool-input-start', toolCallId: 'a', toolName: 'Read' },
            { type: 'tool-input-start', toolCallId: 'a', toolName: 'Write' },
            { type: 'tool-input-available', toolCallId: 'a', toolName: 'Write', input: {} }
          ]
        ]),
        registry: { executeBatch }
      })
    ).rejects.toBeInstanceOf(ProviderError)
    expect(executeBatch).not.toHaveBeenCalled()
  })

  it('user receives a valid call followed by invalid input when IDs repeat, then replay keeps the error second', async () => {
    const requests: ChatProviderStreamInput[] = []
    const events: AgentEvent[] = []
    const input = scriptedInput(
      [
        [
          { type: 'tool-input-available', toolCallId: 'a', toolName: 'Read', input: {} },
          { type: 'tool-input-delta', toolCallId: 'a', inputTextDelta: '{' },
          {
            type: 'tool-input-error',
            toolCallId: 'a',
            toolName: 'Read',
            input: '{',
            errorText: 'Invalid JSON.'
          }
        ],
        [{ type: 'text-delta', id: 'done', delta: 'Done.' }]
      ],
      requests
    )
    await runModelLoop({
      ...input,
      registry: createToolPort(),
      onEvent: (event) => events.push(event)
    })

    const replay = requests[1].messages.find((message) => message.role === 'tool')
    expect(events.some((event) => event.type === 'tool_input_delta')).toBe(false)
    expect(events.find((event) => event.type === 'tool_call_error')?.toolCallId).toBe(
      replay?.parts[1].toolCallId
    )
    expect(replay?.parts).toMatchObject([
      { isError: false, output: 'ok' },
      { isError: true, output: expect.stringContaining('Invalid JSON.') }
    ])
  })

  it('user gets a warning when malformed calls share IDs with changing successful reads, then the third failure is counted', async () => {
    const rounds: ProviderStreamPart[][] = ['a', 'b', 'c'].map((path) => [
      {
        type: 'tool-input-error',
        toolCallId: 'dup',
        toolName: 'Read',
        input: '{',
        errorText: 'Invalid JSON.'
      },
      { type: 'tool-input-available', toolCallId: 'dup', toolName: 'Read', input: { path } }
    ])
    const continuations: Array<{ step: number; text: string }> = []
    await runModelLoop({
      ...scriptedInput([...rounds, [{ type: 'text-delta', id: 'done', delta: 'Done.' }]]),
      registry: createToolPort(),
      onEvent: (event) => {
        if (event.type === 'continuation_injected') {
          continuations.push({ step: event.step, text: event.text })
        }
      }
    })
    expect(continuations).toEqual([
      {
        step: 3,
        text: expect.stringContaining(
          'The tool "Read" has failed with identical arguments 3 times recently.'
        )
      }
    ])
  })

  it('user receives empty signed or redacted reasoning when streaming, then the part is preserved for replay', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxThinking('', { redacted: true, signature: 'sig-abc' }),
          fauxToolCall('Read', { path: 'notes.md' }, 'call-1')
        ]),
        fauxResponse('Replayed with reasoning.')
      ]
    })
    const registry: ToolExecutionPort = {
      executeBatch: async ({ calls }) =>
        calls.map((call) => makeExecution(call.toolCallId, call.toolName, 'ok'))
    }

    const result = await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Think quietly.' }] }],
      registry,
      thinkingEffort: 'high',
      signal: new AbortController().signal
    })

    expect(result.steps[0].assistant.parts[0]).toEqual({
      type: 'reasoning',
      text: '',
      providerMetadata: { faux: { signature: 'sig-abc', redacted: true } }
    })
    const replayedAssistant = provider
      .getState()
      .requests[1].messages.find((message) => message.role === 'assistant')
    expect(replayedAssistant?.parts[0]).toEqual({
      type: 'reasoning',
      text: '',
      providerMetadata: { faux: { signature: 'sig-abc', redacted: true } }
    })
  })

  it('user observes the full AgentEvent lifecycle when retries, tools, and steering occur, then usage aggregates accurately', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxError(new ProviderError('transport')),
        fauxResponse([fauxThinking('Plan'), fauxToolCall('Read', { path: 'a.ts' }, 'call-1')], {
          usage: {
            inputTokens: 100,
            cachedInputTokens: 20,
            cacheWriteTokens: 10,
            outputTokens: 30,
            reasoningTokens: 5,
            totalTokens: 130
          }
        }),
        fauxResponse([fauxText('Final answer.')], {
          usage: {
            inputTokens: 150,
            cachedInputTokens: 40,
            outputTokens: 25,
            totalTokens: 175
          }
        })
      ]
    })
    const events: AgentEvent[] = []
    let steerQueued = true

    const registry: ToolExecutionPort = {
      executeBatch: async ({ calls, onOutputDelta, callbacks }) => {
        callbacks?.onExecutionStarted?.(calls[0], 100)
        onOutputDelta?.({
          toolCallId: calls[0].toolCallId,
          toolName: calls[0].toolName,
          stream: 'stdout',
          delta: 'chunk-1'
        })
        const execution = makeExecution(calls[0].toolCallId, calls[0].toolName, 'chunk-1')
        callbacks?.onExecutionSettled?.(execution)
        return [execution]
      }
    }

    const result = await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Inspect.' }] }],
      registry,
      thinkingEffort: 'medium',
      retryDelayMs: 0,
      signal: new AbortController().signal,
      prepareStep: (history, toolsAllowed) => ({
        messages: [...history],
        tools: toolsAllowed
          ? [{ name: 'Read', description: 'Read file', inputSchema: { type: 'object' } }]
          : undefined,
        cacheRetention: 'short',
        sessionId: 'sess-1',
        maxTokens: 2048,
        temperature: 0.2
      }),
      getSteering: () => {
        if (!steerQueued) return undefined
        return {
          texts: ['Focus on summary.'],
          apply: () => {
            steerQueued = false
          }
        }
      },
      onEvent: (event) => events.push(event)
    })

    expect(result).toMatchObject({
      text: 'Final answer.',
      stopReason: 'completed',
      usage: {
        inputTokens: 250,
        cachedInputTokens: 60,
        cacheWriteTokens: 10,
        outputTokens: 55,
        reasoningTokens: 5,
        totalTokens: 305,
        stepsWithUsage: 2
      }
    })
    expect(result.steps).toHaveLength(2)
    expect(result.toolTraces).toHaveLength(1)
    expect(result.toolTraces[0]?.toolCallId).toBe('call-1')

    expect(events.map((event) => event.type)).toEqual([
      'agent_start',
      'step_start',
      'retry',
      'thinking_start',
      'thinking_delta',
      'thinking_end',
      'tool_input_start',
      'tool_input_delta',
      'tool_call',
      'tool_execution_start',
      'tool_execution_update',
      'tool_execution_end',
      'step_end',
      'steering_applied',
      'step_start',
      'text_start',
      'text_delta',
      'text_end',
      'step_end',
      'agent_end'
    ])
    const agentEnd = events.find((event) => event.type === 'agent_end')
    expect(agentEnd).toMatchObject({
      type: 'agent_end',
      steps: 2,
      usage: {
        inputTokens: 250,
        cachedInputTokens: 60,
        cacheWriteTokens: 10,
        outputTokens: 55,
        reasoningTokens: 5,
        totalTokens: 305,
        stepsWithUsage: 2
      }
    })
    const sentRequest = provider.getState().requests[0]
    expect(sentRequest).toMatchObject({
      cacheRetention: 'short',
      sessionId: 'sess-1',
      maxTokens: 2048,
      temperature: 0.2
    })
  })

  it('user replaces history in prepareStep when continuing, then subsequent steps see compacted messages', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse([fauxToolCall('Read', { path: 'b.ts' }, 'call-2')]),
        fauxResponse('Done after compaction.')
      ]
    })
    const seenLastSteps: Array<number | undefined> = []
    const registry: ToolExecutionPort = {
      executeBatch: async ({ calls }) =>
        calls.map((call) => makeExecution(call.toolCallId, call.toolName, 'verbose output'))
    }

    const result = await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Long conversation.' }] }],
      registry,
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      prepareStep: async (history, _toolsAllowed, { step, lastStep }) => {
        seenLastSteps.push(lastStep?.index)
        if (step === 2) {
          const compacted: ChatProviderMessage[] = [
            { role: 'user', parts: [{ type: 'text', text: 'Compacted checkpoint.' }] }
          ]
          return { messages: compacted, replaceHistory: compacted }
        }
        return { messages: [...history] }
      }
    })

    expect(seenLastSteps).toEqual([undefined, 1, 2])
    expect(provider.getState().requests[1].messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Compacted checkpoint.' }] }
    ])
    expect('replaceHistory' in provider.getState().requests[1]).toBe(false)
    expect(provider.getState().requests[2].messages[0]).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: 'Compacted checkpoint.' }]
    })
    expect(result.messages[0]).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: 'Compacted checkpoint.' }]
    })
  })

  it('user controls loop termination with onAfterStep when continuing or stopping, then journal persists only non-stop prompts', async () => {
    const continueProvider = createFauxChatProvider({
      responses: [
        fauxResponse('Initial draft.'),
        fauxResponse('Second draft.'),
        fauxResponse('Verified answer.')
      ]
    })
    const recordedPrompts: Array<{ index: number; text: string }> = []
    const continueEvents: AgentEvent[] = []
    const lifecycleOrder: string[] = []

    const continueResult = await runModelLoop({
      provider: continueProvider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Check work.' }] }],
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      journal: {
        recordModelStep: () => {},
        recordToolExecutionStarted: () => {},
        recordToolExecutionSettled: () => {},
        recordContinuationPrompt: (entry) => recordedPrompts.push(entry)
      },
      onEvent: (event) => {
        continueEvents.push(event)
        if (event.type === 'step_end') lifecycleOrder.push(`step_end:${event.step.index}`)
        if (event.type === 'agent_end') lifecycleOrder.push('agent_end')
      },
      onAfterStep: (step) => {
        lifecycleOrder.push(`onAfterStep:${step.index}`)
        if (step.index === 1) {
          return { action: 'continue', continuationPrompt: '  Verify before finishing.  ' }
        }
        if (step.index === 2) return { action: 'continue' }
        return undefined
      }
    })

    expect(continueProvider.getState().callCount).toBe(3)
    expect(continueResult.text).toBe('Verified answer.')
    expect(continueResult.stopReason).toBe('completed')
    expect(continueResult.steps).toHaveLength(3)
    expect(lifecycleOrder).toEqual([
      'step_end:1',
      'onAfterStep:1',
      'step_end:2',
      'onAfterStep:2',
      'step_end:3',
      'onAfterStep:3',
      'agent_end'
    ])
    expect(continueEvents.at(-1)).toMatchObject({ type: 'agent_end', steps: 3 })
    expect(recordedPrompts).toEqual([{ index: 1, text: 'Verify before finishing.' }])
    expect(continueEvents).toContainEqual({
      type: 'continuation_injected',
      step: 1,
      text: 'Verify before finishing.'
    })

    const stopProvider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Never reached.')
      ]
    })
    const stoppedPrompts: Array<{ index: number; text: string }> = []
    const stopEvents: AgentEvent[] = []

    const stopResult = await runModelLoop({
      provider: stopProvider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'One step only.' }] }],
      registry: createToolPort(),
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      journal: {
        recordModelStep: () => {},
        recordToolExecutionStarted: () => {},
        recordToolExecutionSettled: () => {},
        recordContinuationPrompt: (entry) => stoppedPrompts.push(entry)
      },
      onEvent: (event) => stopEvents.push(event),
      onAfterStep: () => ({ action: 'stop' })
    })

    expect(stopProvider.getState().callCount).toBe(1)
    expect(stopResult.stopReason).toBe('stopped_by_hook')
    expect(stopResult.steps).toHaveLength(1)
    expect(stopResult.toolTraces).toHaveLength(1)
    expect(stopEvents.at(-1)).toMatchObject({ type: 'agent_end', steps: 1 })
    expect(stoppedPrompts).toEqual([])
    expect(stopEvents.some((event) => event.type === 'continuation_injected')).toBe(false)
  })

  it('user queues steering before async prepareStep when prepareStep rejects, then hook sees steering without applying it', async () => {
    const budgetError = new Error('Step budget exceeded.')
    const seenHistories: Array<readonly ChatProviderMessage[]> = []
    const seenToolsAllowed: boolean[] = []
    let applyCount = 0
    let pendingSteering = ['Focus on edge cases.']

    const failingProvider = createFauxChatProvider({
      responses: [fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')])]
    })
    await expect(
      runModelLoop({
        provider: failingProvider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Start.' }] }],
        registry: {
          executeBatch: async ({ calls }) =>
            calls.map((call) => makeExecution(call.toolCallId, call.toolName, 'ok'))
        },
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        getSteering: () =>
          pendingSteering.length > 0
            ? {
                texts: [...pendingSteering],
                apply: () => {
                  applyCount += 1
                  pendingSteering = []
                }
              }
            : undefined,
        prepareStep: async (history, toolsAllowed, { lastStep }) => {
          if (lastStep !== undefined) {
            seenHistories.push(history)
            seenToolsAllowed.push(toolsAllowed)
            throw budgetError
          }
          return { messages: [...history] }
        }
      })
    ).rejects.toBe(budgetError)

    expect(applyCount).toBe(0)
    expect(pendingSteering).toEqual(['Focus on edge cases.'])
    expect(seenToolsAllowed).toEqual([true])
    expect(seenHistories[0]?.at(-1)).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: 'Focus on edge cases.' }]
    })

    const succeedingProvider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-2')]),
        fauxResponse('Done.')
      ]
    })
    await runModelLoop({
      provider: succeedingProvider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Start.' }] }],
      registry: {
        executeBatch: async ({ calls }) =>
          calls.map((call) => makeExecution(call.toolCallId, call.toolName, 'ok'))
      },
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      getSteering: () =>
        pendingSteering.length > 0
          ? {
              texts: [...pendingSteering],
              apply: () => {
                applyCount += 1
                pendingSteering = []
              }
            }
          : undefined,
      prepareStep: async (history) => ({ messages: [...history] })
    })

    expect(applyCount).toBe(1)
    expect(pendingSteering).toEqual([])
    const steeringMessages = succeedingProvider
      .getState()
      .requests[1].messages.filter(
        (message) =>
          message.role === 'user' &&
          message.parts[0]?.type === 'text' &&
          message.parts[0].text === 'Focus on edge cases.'
      )
    expect(steeringMessages).toHaveLength(1)
  })

  it('user triggers repeated tool failures when prepareStep runs before summary, then toolsAllowed is false', async () => {
    const failedTurns: ProviderStreamPart[][] = Array.from({ length: 5 }, (_, index) => [
      {
        type: 'tool-input-error',
        toolName: 'Read',
        toolCallId: `bad-${index}`,
        input: '{',
        errorText: 'Invalid JSON.'
      }
    ])
    const input = scriptedInput([
      ...failedTurns,
      [{ type: 'text-delta', id: 'summary', delta: 'Summary after disabling tools.' }]
    ])
    const observed: Array<{ step: number; toolsAllowed: boolean }> = []

    await runModelLoop({
      ...input,
      prepareStep: (history, toolsAllowed, { step, lastStep }) => {
        if (lastStep !== undefined) observed.push({ step, toolsAllowed })
        return { messages: [...history] }
      }
    })

    expect(observed).toEqual([
      { step: 2, toolsAllowed: true },
      { step: 3, toolsAllowed: true },
      { step: 4, toolsAllowed: true },
      { step: 5, toolsAllowed: true },
      { step: 6, toolsAllowed: false }
    ])
  })

  it('user omits onEvent and overrides thinkingEffort in prepareStep when running tools, then step counts and effort advance', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Finished without onEvent.')
      ]
    })
    const seenPrepareContexts: Array<{
      toolsAllowedArg: boolean
      context: ModelLoopPrepareStepContext
    }> = []

    const result = await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Inspect.' }] }],
      registry: {
        executeBatch: async ({ calls, onOutputDelta, callbacks }) => {
          onOutputDelta?.({
            toolCallId: calls[0].toolCallId,
            toolName: calls[0].toolName,
            stream: 'stdout',
            delta: 'line 1'
          })
          const execution = makeExecution(calls[0].toolCallId, calls[0].toolName, 'ok')
          callbacks?.onExecutionSettled?.(execution)
          return [execution]
        }
      },
      thinkingEffort: 'medium',
      signal: new AbortController().signal,
      prepareStep: (history, toolsAllowed, context) => {
        seenPrepareContexts.push({ toolsAllowedArg: toolsAllowed, context })
        return {
          messages: [
            { role: 'system', parts: [{ type: 'text', text: `Step ${context.step}` }] },
            ...history
          ],
          thinkingEffort: context.step === 1 ? 'high' : 'low'
        }
      }
    })

    expect(result.steps).toHaveLength(2)
    expect(seenPrepareContexts).toEqual([
      {
        toolsAllowedArg: true,
        context: {
          step: 1,
          toolsAllowed: true,
          elapsedMs: expect.any(Number),
          pausedMs: 0,
          totalUsage: emptyAggregatedUsage(),
          toolCallsCount: 0
        }
      },
      {
        toolsAllowedArg: true,
        context: {
          step: 2,
          toolsAllowed: true,
          lastStep: result.steps[0],
          elapsedMs: expect.any(Number),
          pausedMs: 0,
          totalUsage: expect.objectContaining({ stepsWithUsage: expect.any(Number) }),
          toolCallsCount: 1
        }
      }
    ])
    expect(provider.getState().requests[0]?.messages[0]).toEqual({
      role: 'system',
      parts: [{ type: 'text', text: 'Step 1' }]
    })
    expect(provider.getState().requests[1]?.messages[0]).toEqual({
      role: 'system',
      parts: [{ type: 'text', text: 'Step 2' }]
    })
    expect(provider.getState().requests[0]?.thinkingEffort).toBe('high')
    expect(provider.getState().requests[1]?.thinkingEffort).toBe('low')
  })

  it.each([
    {
      label: 'short',
      cacheRetention: 'short' as const,
      expectedTools: [{ name: 'Edit', description: 'Edit', inputSchema: { type: 'object' } }],
      expectedToolChoice: 'none' as const
    },
    {
      label: 'omitted',
      cacheRetention: undefined,
      expectedTools: [{ name: 'Edit', description: 'Edit', inputSchema: { type: 'object' } }],
      expectedToolChoice: 'none' as const
    },
    {
      label: 'none',
      cacheRetention: 'none' as const,
      expectedTools: undefined,
      expectedToolChoice: undefined
    }
  ])(
    'user hits five consecutive tool failures when cacheRetention is $label, then tools and toolChoice follow caching',
    async ({ cacheRetention, expectedTools, expectedToolChoice }) => {
      const editTool = { name: 'Edit', description: 'Edit', inputSchema: { type: 'object' } }
      const provider = createFauxChatProvider({
        responses: [
          ...Array.from({ length: 5 }, (_, index) =>
            fauxResponse([fauxToolCall('Edit', { path: 'a.ts' }, `f${index + 1}`)])
          ),
          fauxResponse('Summarizing blocker.')
        ],
        simulatePromptCache: cacheRetention === 'short'
      })

      await runModelLoop({
        provider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Edit file.' }] }],
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        registry: createToolPort((call) =>
          makeToolExecution(call, { output: 'failed', isError: true })
        ),
        prepareStep: (history) => ({
          messages: [...history],
          tools: [editTool],
          cacheRetention,
          toolChoice: cacheRetention === 'none' ? 'auto' : undefined,
          sessionId: cacheRetention === 'short' ? 'cache-keep-tools' : undefined
        })
      })

      const finalReq = provider.getState().requests[5]
      expect(finalReq?.tools).toEqual(expectedTools)
      expect(finalReq?.toolChoice).toBe(expectedToolChoice)
    }
  )

  it('user runs a provider with provenance metadata when switching models, then assistant messages enable stale signature stripping', async () => {
    const baseProvider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxThinking('Internal plan', { signature: 'sig-sonnet-4' }),
          fauxText('Initial answer.')
        ])
      ]
    })
    const provider: ChatProvider = {
      provider: 'anthropic-compatible',
      modelId: 'claude-sonnet-4',
      getModelCapabilities: () => baseProvider.getModelCapabilities(),
      stream: (input) => baseProvider.stream(input)
    }

    const result = await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Explain design.' }] }],
      thinkingEffort: 'high',
      signal: new AbortController().signal
    })

    const assistant = result.steps[0]?.assistant
    expect(assistant?.provider).toBe('anthropic-compatible')
    expect(assistant?.modelId).toBe('claude-sonnet-4')

    const transformed = transformMessages(assistant ? [assistant] : [], {
      targetProvider: 'anthropic-compatible',
      targetModelId: 'claude-opus-4'
    })
    expect(transformed[0]?.role).toBe('assistant')
    expect(transformed[0]?.parts).toEqual([{ type: 'text', text: 'Initial answer.' }])
  })

  it.each([
    { failing: 'Edit', succeeding: 'Read', stride: 2 },
    { failing: 'Bash', succeeding: 'Grep', stride: 1 }
  ])(
    'user repeats $failing when $succeeding succeeds, then the third failure warns and the fifth withdraws tools',
    async ({ failing, succeeding, stride }) => {
      const responses = [1, 2, 3, 4, 5].flatMap((round) => {
        if (failing === 'Bash') {
          return [
            fauxResponse([
              fauxToolCall('Grep', { pattern: 'foo' }, `g${round}`),
              fauxToolCall('Bash', { command: 'pnpm test' }, `b${round}`)
            ])
          ]
        }
        // Equivalent Edit inputs may arrive in a different key order across steps.
        const input = round % 2 ? { file_path: 'a.ts', old: 'x' } : { old: 'x', file_path: 'a.ts' }
        const edit = fauxResponse([fauxToolCall('Edit', input, `e${round}`)])
        if (round === 5) return [edit]
        return [edit, fauxResponse([fauxToolCall('Read', { file_path: 'a.ts' }, `r${round}`)])]
      })
      const provider = createFauxChatProvider({
        responses: [...responses, fauxResponse('Final summary without tools.')]
      })
      const observedToolsAllowed: boolean[] = []
      const continuations = new Map<number, string>()

      await runModelLoop({
        provider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Run checks.' }] }],
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        registry: createToolPort((call) =>
          makeToolExecution(call, {
            output: call.toolName === failing ? 'failed' : 'ok',
            isError: call.toolName === failing
          })
        ),
        onEvent: (event) => {
          if (event.type === 'continuation_injected') continuations.set(event.step, event.text)
        },
        prepareStep: (history, toolsAllowed) => {
          observedToolsAllowed.push(toolsAllowed)
          return {
            messages: [...history],
            tools: [succeeding, failing].map((name) => ({
              name,
              description: name,
              inputSchema: { type: 'object' }
            }))
          }
        }
      })

      expect(continuations.get(2 * stride + 1)).toContain(
        `The tool "${failing}" has failed with identical arguments 3 times recently.`
      )
      expect(continuations.get(3 * stride + 1)).toBeUndefined()
      expect(continuations.get(4 * stride + 1)).toContain(
        `The tool "${failing}" has failed with identical arguments 5 times recently. Tools are disabled`
      )
      expect(observedToolsAllowed).toEqual([...responses.map(() => true), false])
      expect(provider.getState().requests.at(-1)?.toolChoice).toBe('none')
    }
  )

  it('user edits two files in one batch when sibling targets succeed, then unrelated failures still escalate while same-target success clears', () => {
    const guard = new RepeatedToolFailures()
    const makePair = (step: number) => ({
      calls: [
        { toolCallId: `a-${step}`, toolName: 'Edit', input: { file_path: 'a.ts', old: 'x' } },
        { toolCallId: `b-${step}`, toolName: 'Edit', input: { file_path: 'b.ts', old: 'y' } }
      ],
      results: [
        {
          type: 'tool-result' as const,
          toolCallId: `a-${step}`,
          toolName: 'Edit',
          output: 'fail',
          isError: true
        },
        {
          type: 'tool-result' as const,
          toolCallId: `b-${step}`,
          toolName: 'Edit',
          output: 'ok',
          isError: false
        }
      ]
    })

    expect(guard.observe(makePair(1).calls, makePair(1).results)).toBeUndefined()
    expect(guard.observe(makePair(2).calls, makePair(2).results)).toBeUndefined()
    const warn = guard.observe(makePair(3).calls, makePair(3).results)
    expect(warn).toContain('The tool "Edit" has failed with identical arguments 3 times recently.')
    expect(guard.toolsAllowed).toBe(true)

    expect(guard.observe(makePair(4).calls, makePair(4).results)).toBeUndefined()
    const stopPrompt = guard.observe(makePair(5).calls, makePair(5).results)
    expect(stopPrompt).toContain('Tools are disabled')
    expect(guard.toolsAllowed).toBe(false)

    // Same-target success clears prior failures for that target without disabling tools.
    const sameTargetGuard = new RepeatedToolFailures()
    const failA: ToolCall = {
      toolCallId: 'f1',
      toolName: 'Edit',
      input: { file_path: 'a.ts', old: 'x' }
    }
    const failAResult = {
      type: 'tool-result' as const,
      toolCallId: 'f1',
      toolName: 'Edit',
      output: 'fail',
      isError: true
    }
    const okA: ToolCall = {
      toolCallId: 'ok1',
      toolName: 'Edit',
      input: { file_path: 'a.ts', old: 'z' }
    }
    const okAResult = {
      type: 'tool-result' as const,
      toolCallId: 'ok1',
      toolName: 'Edit',
      output: 'ok',
      isError: false
    }

    expect(sameTargetGuard.observe([failA], [failAResult])).toBeUndefined()
    expect(sameTargetGuard.observe([failA], [failAResult])).toBeUndefined()
    expect(sameTargetGuard.observe([okA], [okAResult])).toBeUndefined()
    expect(sameTargetGuard.observe([failA], [failAResult])).toBeUndefined()
    expect(sameTargetGuard.toolsAllowed).toBe(true)
  })

  it('user cycles four failing tools when repeating the sequence, then the window warns at three and disables tools at five', () => {
    const guard = new RepeatedToolFailures()
    const cycle: ToolCall[] = [
      { toolCallId: 'c1', toolName: 'Read', input: { file_path: '1.ts' } },
      { toolCallId: 'c2', toolName: 'Edit', input: { file_path: '2.ts' } },
      { toolCallId: 'c3', toolName: 'Grep', input: { pattern: 'missing' } },
      { toolCallId: 'c4', toolName: 'Bash', input: { command: 'npm test' } }
    ]
    const failFor = (call: ToolCall) => ({
      type: 'tool-result' as const,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      output: 'failed',
      isError: true
    })

    for (let round = 0; round < 2; round += 1) {
      for (const call of cycle) {
        expect(guard.observe([call], [failFor(call)])).toBeUndefined()
      }
    }
    const thirdRead = guard.observe([cycle[0]], [failFor(cycle[0])])
    expect(thirdRead).toContain(
      'The tool "Read" has failed with identical arguments 3 times recently.'
    )
    expect(guard.toolsAllowed).toBe(true)

    // Complete round 3, round 4, and strike 5 of Read (17th failure in window).
    for (const call of cycle.slice(1)) {
      guard.observe([call], [failFor(call)])
    }
    for (const call of cycle) {
      guard.observe([call], [failFor(call)])
    }
    const fifthRead = guard.observe([cycle[0]], [failFor(cycle[0])])
    expect(fifthRead).toContain('Tools are disabled')
    expect(guard.toolsAllowed).toBe(false)
  })

  it('user observes duplicate toolCallIds and simultaneous triggers when batches fail, then inputs pair cleanly and both tools report', () => {
    const dupGuard = new RepeatedToolFailures()
    const dupCalls: ToolCall[] = [
      { toolCallId: 'dup-1', toolName: 'Edit', input: { file_path: 'a.ts', old: 'x' } },
      { toolCallId: 'dup-1', toolName: 'Edit', input: { file_path: 'b.ts', old: 'y' } }
    ]
    const dupResults = [
      {
        type: 'tool-result' as const,
        toolCallId: 'dup-1',
        toolName: 'Edit',
        output: 'fail',
        isError: true
      },
      {
        type: 'tool-result' as const,
        toolCallId: 'dup-1',
        toolName: 'Edit',
        output: 'ok',
        isError: false
      }
    ]
    expect(dupGuard.observe(dupCalls, dupResults)).toBeUndefined()
    expect(dupGuard.observe(dupCalls, dupResults)).toBeUndefined()
    const dupWarn = dupGuard.observe(dupCalls, dupResults)
    expect(dupWarn).toContain(
      'The tool "Edit" has failed with identical arguments 3 times recently.'
    )

    const multiGuard = new RepeatedToolFailures()
    const editCall: ToolCall = { toolCallId: 'e', toolName: 'Edit', input: { file_path: 'a.ts' } }
    const bashCall: ToolCall = {
      toolCallId: 'b',
      toolName: 'Bash',
      input: { command: 'pnpm test' }
    }
    const readCall: ToolCall = { toolCallId: 'r', toolName: 'Read', input: { file_path: 'ok.ts' } }
    const errEdit = {
      type: 'tool-result' as const,
      toolCallId: 'e',
      toolName: 'Edit',
      output: 'err',
      isError: true
    }
    const errBash = {
      type: 'tool-result' as const,
      toolCallId: 'b',
      toolName: 'Bash',
      output: 'err',
      isError: true
    }
    const okRead = {
      type: 'tool-result' as const,
      toolCallId: 'r',
      toolName: 'Read',
      output: 'ok',
      isError: false
    }

    expect(
      multiGuard.observe([editCall, bashCall, readCall], [errEdit, errBash, okRead])
    ).toBeUndefined()
    expect(
      multiGuard.observe([editCall, bashCall, readCall], [errEdit, errBash, okRead])
    ).toBeUndefined()
    const dualWarning = multiGuard.observe(
      [editCall, bashCall, readCall],
      [errEdit, errBash, okRead]
    )
    expect(dualWarning).toContain('"Edit"')
    expect(dualWarning).toContain('"Bash"')
  })

  it('user sets maxSteps when running step hooks, then prepareStep and onAfterStep receive budget, lastStep, and elapsedMs', async () => {
    vi.useFakeTimers()
    try {
      const provider = createFauxChatProvider({
        responses: [
          fauxResponse([fauxToolCall('Read', { path: '1.ts' }, 'c1')]),
          fauxResponse([fauxToolCall('Read', { path: '2.ts' }, 'c2')]),
          fauxResponse('Done on step 3.')
        ]
      })
      const prepareContexts: ModelLoopPrepareStepContext[] = []
      const afterContexts: Array<
        Pick<AfterStepContext, 'maxSteps' | 'remainingSteps' | 'elapsedMs'>
      > = []

      const result = await runModelLoop({
        provider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Work within budget.' }] }],
        thinkingEffort: 'none',
        maxSteps: 3,
        signal: new AbortController().signal,
        registry: {
          executeBatch: async ({ calls }) => {
            vi.advanceTimersByTime(25)
            return calls.map((call) => makeExecution(call.toolCallId, call.toolName, 'ok'))
          }
        },
        prepareStep: (history, _toolsAllowed, context) => {
          prepareContexts.push(context)
          return { messages: [...history] }
        },
        onAfterStep: (_step, { maxSteps, remainingSteps, elapsedMs }) => {
          afterContexts.push({ maxSteps, remainingSteps, elapsedMs })
          return undefined
        }
      })

      expect(prepareContexts).toEqual([
        {
          step: 1,
          toolsAllowed: true,
          maxSteps: 3,
          remainingSteps: 3,
          elapsedMs: 0,
          pausedMs: 0,
          totalUsage: emptyAggregatedUsage(),
          toolCallsCount: 0
        },
        {
          step: 2,
          toolsAllowed: true,
          lastStep: result.steps[0],
          maxSteps: 3,
          remainingSteps: 2,
          elapsedMs: 25,
          pausedMs: 0,
          totalUsage: expect.objectContaining({ stepsWithUsage: expect.any(Number) }),
          toolCallsCount: 1
        },
        {
          step: 3,
          toolsAllowed: true,
          lastStep: result.steps[1],
          maxSteps: 3,
          remainingSteps: 1,
          elapsedMs: 50,
          pausedMs: 0,
          totalUsage: expect.objectContaining({ stepsWithUsage: expect.any(Number) }),
          toolCallsCount: 2
        }
      ])
      expect(afterContexts).toEqual([
        { maxSteps: 3, remainingSteps: 2, elapsedMs: 25 },
        { maxSteps: 3, remainingSteps: 1, elapsedMs: 50 },
        { maxSteps: 3, remainingSteps: 0, elapsedMs: 50 }
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('user pushes more than twenty failures when sliding window fills, then evicted keys reset without count drift', () => {
    const guard = new RepeatedToolFailures()
    const targetCall: ToolCall = {
      toolCallId: 'target',
      toolName: 'Edit',
      input: { file_path: 'target.ts' }
    }
    const failResult = (call: ToolCall) => ({
      type: 'tool-result' as const,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      output: 'failed',
      isError: true
    })
    const filler = (index: number): ToolCall => ({
      toolCallId: `filler-${index}`,
      toolName: 'Read',
      input: { file_path: `filler-${index}.ts` }
    })

    expect(guard.observe([targetCall], [failResult(targetCall)])).toBeUndefined()
    expect(guard.observe([filler(1)], [failResult(filler(1))])).toBeUndefined()
    expect(guard.observe([targetCall], [failResult(targetCall)])).toBeUndefined()
    expect(guard.observe([filler(2)], [failResult(filler(2))])).toBeUndefined()
    const initialWarning = guard.observe([targetCall], [failResult(targetCall)])
    expect(initialWarning).toContain(
      'The tool "Edit" has failed with identical arguments 3 times recently.'
    )

    // Push 20 distinct failures to evict all three earlier target entries (both remaining > 0 and remaining === 0).
    for (let index = 3; index <= 22; index += 1) {
      const call = filler(index)
      expect(guard.observe([call], [failResult(call)])).toBeUndefined()
    }

    // Re-failing target starts fresh at count 1 and warns again on the 3rd new failure without disabling tools.
    expect(guard.observe([targetCall], [failResult(targetCall)])).toBeUndefined()
    expect(guard.observe([filler(23)], [failResult(filler(23))])).toBeUndefined()
    expect(guard.observe([targetCall], [failResult(targetCall)])).toBeUndefined()
    expect(guard.observe([filler(24)], [failResult(filler(24))])).toBeUndefined()
    const warningAfterEviction = guard.observe([targetCall], [failResult(targetCall)])
    expect(warningAfterEviction).toContain(
      'The tool "Edit" has failed with identical arguments 3 times recently.'
    )
    expect(guard.toolsAllowed).toBe(true)
  })

  it('user configures stepStallTimeoutMs when an initial model step hangs, then runModelLoop retries and completes', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const stream = vi.fn<ChatProvider['stream']>(async () => {
        calls += 1
        if (calls === 1) {
          return new Promise<AsyncIterable<ProviderStreamPart>>(() => {})
        }
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'text-delta' as const, id: 'answer', delta: 'Recovered after stall.' }
          }
        }
      })
      const events: AgentEvent[] = []
      const pending = runModelLoop({
        provider: providerOf(stream),
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Answer cleanly.' }] }],
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        maxAttempts: 2,
        retryDelayMs: 0,
        stepStallTimeoutMs: 1_000,
        onEvent: (event) => events.push(event)
      })

      await vi.advanceTimersByTimeAsync(1_000)
      await pending

      expect(stream).toHaveBeenCalledTimes(2)
      expect(events).toContainEqual({
        type: 'retry',
        attempt: 2,
        maxAttempts: 2,
        retryDelayMs: 0
      })
      expect(events).toContainEqual({
        type: 'text_delta',
        step: 1,
        id: 'answer',
        delta: 'Recovered after stall.'
      })
      expect(events.at(-1)).toMatchObject({ type: 'agent_end', steps: 1 })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user returns wrap_up from onAfterStep when maxSteps is reached, then loop runs one tool-free synthesis step and settles', async () => {
    vi.useFakeTimers()
    try {
      const readTool = { name: 'Read', description: 'Read file', inputSchema: { type: 'object' } }
      const provider = createFauxChatProvider({
        responses: [
          fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')], {
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
          }),
          fauxResponse([fauxToolCall('Read', { path: 'b.ts' }, 'call-2')], {
            usage: { inputTokens: 140, outputTokens: 30, totalTokens: 170 }
          }),
          fauxResponse('Synthesized final summary.')
        ]
      })
      const wrapUpContexts: AfterStepContext[] = []
      const recordedPrompts: Array<{ index: number; text: string }> = []
      const events: AgentEvent[] = []
      const prepareCalls: ModelLoopPrepareStepContext[] = []

      await runModelLoop({
        provider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Investigate codebase.' }] }],
        registry: {
          executeBatch: async ({ calls }) => {
            vi.advanceTimersByTime(30)
            return calls.map((call) => makeExecution(call.toolCallId, call.toolName, 'ok'))
          }
        },
        thinkingEffort: 'none',
        maxSteps: 2,
        signal: new AbortController().signal,
        journal: {
          recordModelStep: () => {},
          recordToolExecutionStarted: () => {},
          recordToolExecutionSettled: () => {},
          recordContinuationPrompt: (entry) => recordedPrompts.push(entry)
        },
        prepareStep: (history, _toolsAllowed, context) => {
          prepareCalls.push(context)
          return {
            messages: [...history],
            tools: [readTool],
            cacheRetention: 'short'
          }
        },
        onAfterStep: (step, context) => {
          if (step.toolResults.length > 0 && context.remainingSteps === 0) {
            wrapUpContexts.push(context)
            return {
              action: 'wrap_up',
              continuationPrompt: '  Summarize findings without calling tools.  '
            }
          }
          return undefined
        },
        onEvent: (event) => events.push(event)
      })

      expect(wrapUpContexts).toHaveLength(1)
      expect(wrapUpContexts[0]).toMatchObject({
        maxSteps: 2,
        remainingSteps: 0,
        elapsedMs: 60,
        pausedMs: 0,
        toolCallsCount: 2,
        totalUsage: {
          inputTokens: 240,
          outputTokens: 50,
          totalTokens: 290,
          stepsWithUsage: 2
        }
      })
      expect(recordedPrompts).toEqual([
        { index: 2, text: 'Summarize findings without calling tools.' }
      ])
      expect(events).toContainEqual({
        type: 'continuation_injected',
        step: 2,
        text: 'Summarize findings without calling tools.'
      })
      expect(prepareCalls[2]).toMatchObject({
        step: 3,
        toolsAllowed: false,
        maxSteps: 2,
        remainingSteps: 0,
        toolCallsCount: 2
      })
      const finalReq = provider.getState().requests[2]
      expect(finalReq?.tools).toEqual([readTool])
      expect(finalReq?.toolChoice).toBe('none')
      expect(finalReq?.messages.at(-1)).toEqual({
        role: 'user',
        parts: [{ type: 'text', text: 'Summarize findings without calling tools.' }]
      })
      expect(events.at(-1)).toMatchObject({ type: 'agent_end', steps: 3 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('user hits maxSteps when wrap_up is blank or exhausted, then StepLimitError throws without phantom prompts', async () => {
    const blankRecorded: Array<{ index: number; text: string }> = []
    const blankEvents: AgentEvent[] = []
    await expect(
      runModelLoop({
        provider: createFauxChatProvider({
          responses: [fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')])]
        }),
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Loop.' }] }],
        registry: createToolPort(),
        thinkingEffort: 'none',
        maxSteps: 1,
        signal: new AbortController().signal,
        journal: {
          recordModelStep: () => {},
          recordToolExecutionStarted: () => {},
          recordToolExecutionSettled: () => {},
          recordContinuationPrompt: (entry) => blankRecorded.push(entry)
        },
        onEvent: (event) => blankEvents.push(event),
        onAfterStep: () => ({ action: 'wrap_up', continuationPrompt: '   ' })
      })
    ).rejects.toBeInstanceOf(StepLimitError)
    expect(blankRecorded).toEqual([])
    expect(blankEvents.some((event) => event.type === 'continuation_injected')).toBe(false)

    // Truncated text at maxSteps exposes pendingContinuation to onAfterStep,
    // and throws StepLimitError without emitting a phantom continuation_injected or journal entry.
    const truncatedRecorded: Array<{ index: number; text: string }> = []
    const truncatedEvents: AgentEvent[] = []
    let seenPendingContinuation: string | undefined
    await expect(
      runModelLoop({
        provider: createFauxChatProvider({
          responses: [fauxResponse('Cut off', { finishReason: 'length' })]
        }),
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Long answer.' }] }],
        thinkingEffort: 'none',
        maxSteps: 1,
        signal: new AbortController().signal,
        journal: {
          recordModelStep: () => {},
          recordToolExecutionStarted: () => {},
          recordToolExecutionSettled: () => {},
          recordContinuationPrompt: (entry) => truncatedRecorded.push(entry)
        },
        onEvent: (event) => truncatedEvents.push(event),
        onAfterStep: (_step, context) => {
          seenPendingContinuation = context.pendingContinuation
          return undefined
        }
      })
    ).rejects.toBeInstanceOf(StepLimitError)
    expect(seenPendingContinuation).toMatch(/Output token limit hit/i)
    expect(truncatedRecorded).toEqual([])
    expect(truncatedEvents.some((event) => event.type === 'continuation_injected')).toBe(false)

    // Second output truncation at maxSteps preserves OutputTokenLimitError precedence over StepLimitError.
    await expect(
      runModelLoop({
        provider: createFauxChatProvider({
          responses: [
            fauxResponse('Part 1', { finishReason: 'length' }),
            fauxResponse('Part 2', { finishReason: 'length' })
          ]
        }),
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Very long answer.' }] }],
        thinkingEffort: 'none',
        maxSteps: 2,
        signal: new AbortController().signal
      })
    ).rejects.toBeInstanceOf(OutputTokenLimitError)

    // Attempting to continue after the single wrap_up step throws StepLimitError with no extra prompt.
    const wrapRecorded: Array<{ index: number; text: string }> = []
    const continueProvider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Still not done.')
      ]
    })
    await expect(
      runModelLoop({
        provider: continueProvider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Keep going.' }] }],
        registry: createToolPort(),
        thinkingEffort: 'none',
        maxSteps: 1,
        signal: new AbortController().signal,
        journal: {
          recordModelStep: () => {},
          recordToolExecutionStarted: () => {},
          recordToolExecutionSettled: () => {},
          recordContinuationPrompt: (entry) => wrapRecorded.push(entry)
        },
        onAfterStep: (step) =>
          step.index === 1
            ? { action: 'wrap_up', continuationPrompt: 'Wrap up now.' }
            : { action: 'continue', continuationPrompt: 'Should not be recorded.' }
      })
    ).rejects.toBeInstanceOf(StepLimitError)
    expect(continueProvider.getState().callCount).toBe(2)
    expect(wrapRecorded).toEqual([{ index: 1, text: 'Wrap up now.' }])
  })

  it('user returns disableTools in getSteering when stepping, then next step disables tools with toolChoice none', async () => {
    const readTool = { name: 'Read', description: 'Read file', inputSchema: { type: 'object' } }
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Answering without tools.')
      ]
    })
    let steerPending = true
    let applied = 0
    const prepareToolsAllowed: boolean[] = []

    await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Inspect then answer.' }] }],
      registry: createToolPort(),
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      getSteering: () => {
        if (!steerPending) return undefined
        return {
          texts: ['Stop calling tools and answer now.'],
          disableTools: true,
          apply: () => {
            applied += 1
            steerPending = false
          }
        }
      },
      prepareStep: (history, toolsAllowed) => {
        prepareToolsAllowed.push(toolsAllowed)
        return {
          messages: [...history],
          tools: [readTool],
          cacheRetention: 'short'
        }
      }
    })

    expect(applied).toBe(1)
    expect(prepareToolsAllowed).toEqual([true, false])
    const secondReq = provider.getState().requests[1]
    expect(secondReq?.tools).toEqual([readTool])
    expect(secondReq?.toolChoice).toBe('none')
    expect(secondReq?.messages.at(-1)).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: 'Stop calling tools and answer now.' }]
    })
  })

  it('user invokes ref-counted pauseTimer when tools pause with overlaps, then elapsedMs excludes pauses and turn span records pausedMs', async () => {
    vi.useFakeTimers()
    try {
      const collector = createTelemetryCollector({ traceId: 'trace-pause' })
      const provider = createFauxChatProvider({
        responses: [
          fauxResponse([fauxToolCall('Bash', { command: 'rm -i foo' }, 'call-1')]),
          fauxResponse('Finished after approval.')
        ]
      })
      const events: AgentEvent[] = []
      const observedAfter: Array<Pick<AfterStepContext, 'elapsedMs' | 'pausedMs'>> = []
      const observedPrepare: Array<Pick<ModelLoopPrepareStepContext, 'elapsedMs' | 'pausedMs'>> = []

      const registry: ToolExecutionPort = {
        executeBatch: async ({ calls, pauseTimer }) => {
          vi.advanceTimersByTime(20)
          const resumeFirst = pauseTimer?.('approval')
          vi.advanceTimersByTime(100)
          const resumeSecond = pauseTimer?.('approval')
          vi.advanceTimersByTime(150)
          resumeFirst?.()
          // Calling resume twice must be idempotent and not underflow the active ref-count.
          resumeFirst?.()
          vi.advanceTimersByTime(250)
          resumeSecond?.()
          vi.advanceTimersByTime(30)
          return calls.map((call) => makeExecution(call.toolCallId, call.toolName, 'approved'))
        }
      }

      await runModelLoop({
        provider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Run command.' }] }],
        registry,
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        telemetry: collector.context,
        onEvent: (event) => events.push(event),
        prepareStep: (history, _toolsAllowed, context) => {
          observedPrepare.push({ elapsedMs: context.elapsedMs, pausedMs: context.pausedMs })
          return { messages: [...history] }
        },
        onAfterStep: (_step, { elapsedMs, pausedMs }) => {
          observedAfter.push({ elapsedMs, pausedMs })
        }
      })

      const pauseEvents = events.filter(
        (event) => event.type === 'loop_paused' || event.type === 'loop_resumed'
      )
      expect(pauseEvents).toEqual([
        { type: 'loop_paused', step: 1, reason: 'approval' },
        { type: 'loop_resumed', step: 1, reason: 'approval', pausedMs: 500 }
      ])
      // Wall clock elapsed is 550ms (20 active + 500 paused + 30 active); net active is 50ms.
      expect(observedAfter).toEqual([
        { elapsedMs: 50, pausedMs: 500 },
        { elapsedMs: 50, pausedMs: 500 }
      ])
      expect(observedPrepare).toEqual([
        { elapsedMs: 0, pausedMs: 0 },
        { elapsedMs: 50, pausedMs: 500 }
      ])
      const turnSpan = collector.snapshot().spans.find((span) => span.kind === 'turn')
      expect(turnSpan?.pausedMs).toBe(500)
      expect(turnSpan?.durationMs).toBe(550)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user returns structuredContent and nested output deltas when tools run, then payload stays off wire results and deltas validate', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('CodeProgram', { script: 'run()' }, 'parent-1')]),
        fauxResponse('Done.')
      ]
    })
    const events: AgentEvent[] = []
    const settledJournal: ToolExecutionSettled[] = []
    const structuredPayload = { rows: [{ id: 1, ok: true }], nestedCount: 1 }

    const registry: ToolExecutionPort = {
      executeBatch: async ({ calls, onOutputDelta, callbacks }) => {
        const call = calls[0]
        // Plain empty delta must still be ignored by schema validation.
        onOutputDelta?.({
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          stream: 'stdout',
          delta: ''
        })
        // Nested lifecycle delta with parentToolCallId and nestedCall validates even with empty text delta.
        onOutputDelta?.({
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          stream: 'preview',
          delta: '',
          parentToolCallId: call.toolCallId,
          nestedCall: {
            toolCallId: 'child-1',
            toolName: 'Read',
            phase: 'end',
            isError: false,
            durationMs: 12,
            summary: 'Read a.ts (10 lines)'
          }
        })
        const execution: ToolExecution = {
          ...makeExecution(call.toolCallId, call.toolName, 'summary text'),
          structuredContent: structuredPayload
        }
        callbacks?.onExecutionSettled?.(execution)
        return [execution]
      }
    }

    const result = await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Run program.' }] }],
      registry,
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
      journal: {
        recordModelStep: () => {},
        recordToolExecutionStarted: () => {},
        recordToolExecutionSettled: (settled) => settledJournal.push(settled)
      }
    })

    const updateEvents = events.filter(
      (event): event is Extract<AgentEvent, { type: 'tool_execution_update' }> =>
        event.type === 'tool_execution_update'
    )
    expect(updateEvents).toEqual([
      {
        type: 'tool_execution_update',
        step: 1,
        delta: {
          toolCallId: 'parent-1',
          toolName: 'CodeProgram',
          stream: 'preview',
          delta: '',
          parentToolCallId: 'parent-1',
          nestedCall: {
            toolCallId: 'child-1',
            toolName: 'Read',
            phase: 'end',
            isError: false,
            durationMs: 12,
            summary: 'Read a.ts (10 lines)'
          }
        }
      }
    ])
    const endEvent = events.find(
      (event): event is Extract<AgentEvent, { type: 'tool_execution_end' }> =>
        event.type === 'tool_execution_end'
    )
    expect(endEvent?.execution.structuredContent).toEqual(structuredPayload)
    expect(settledJournal[0]?.structuredContent).toEqual(structuredPayload)

    // Wire tool-result stays lean without structuredContent.
    expect(result.steps[0]?.toolResults).toEqual([
      {
        type: 'tool-result',
        toolCallId: 'parent-1',
        toolName: 'CodeProgram',
        output: 'summary text',
        isError: false
      }
    ])
    const replayedToolMsg = provider.getState().requests[1]?.messages.find((m) => m.role === 'tool')
    expect(replayedToolMsg?.role === 'tool' ? replayedToolMsg.parts : []).toEqual([
      {
        type: 'tool-result',
        toolCallId: 'parent-1',
        toolName: 'CodeProgram',
        output: 'summary text',
        isError: false
      }
    ])
    const deltaWithNested: ToolOutputDelta | undefined = updateEvents[0]?.delta
    expect(deltaWithNested?.nestedCall?.phase).toBe('end')
  })

  it('user receives provider metadata and empty-identity tool chunks when streaming, then metadata keys stay clean and empty tool chunks drop', async () => {
    const events: AgentEvent[] = []
    const meta = { anthropic: { signature: 'sig-1' } }

    const result = await runModelLoop({
      ...scriptedInput([
        [
          { type: 'reasoning-start', id: 'r1' },
          { type: 'reasoning-delta', id: 'r1', delta: 'Think' },
          { type: 'reasoning-end', id: 'r1', providerMetadata: meta },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'Answer' },
          { type: 'text-end', id: 't1', providerMetadata: meta },
          { type: 'tool-input-available', toolCallId: '', toolName: 'Read', input: {} },
          {
            type: 'tool-input-error',
            toolCallId: 'bad-1',
            toolName: '',
            input: '{',
            errorText: 'Invalid JSON.'
          }
        ]
      ]),
      onEvent: (event) => events.push(event)
    })

    const streamEvents = events.filter(
      (event) =>
        event.type === 'thinking_start' ||
        event.type === 'thinking_delta' ||
        event.type === 'thinking_end' ||
        event.type === 'text_start' ||
        event.type === 'text_delta' ||
        event.type === 'text_end'
    )
    expect(streamEvents).toEqual([
      { type: 'thinking_start', step: 1, id: 'r1' },
      { type: 'thinking_delta', step: 1, id: 'r1', delta: 'Think' },
      { type: 'thinking_end', step: 1, id: 'r1', providerMetadata: meta },
      { type: 'text_start', step: 1, id: 't1' },
      { type: 'text_delta', step: 1, id: 't1', delta: 'Answer' },
      { type: 'text_end', step: 1, id: 't1', providerMetadata: meta }
    ])
    expect(Object.hasOwn(streamEvents[0], 'providerMetadata')).toBe(false)
    expect(Object.hasOwn(streamEvents[3], 'providerMetadata')).toBe(false)
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
    expect(events.some((event) => event.type === 'tool_call_error')).toBe(false)
    expect(result.steps[0]?.assistant.parts).toEqual([
      { type: 'reasoning', text: 'Think', providerMetadata: meta },
      { type: 'text', text: 'Answer' }
    ])
  })

  it('user disables failureGuard when tools fail repeatedly, then tools are not withdrawn', async () => {
    const provider = createFauxChatProvider({
      responses: [
        ...Array.from({ length: 6 }, (_, index) =>
          fauxResponse([fauxToolCall('flaky', { n: 1 }, `f-${index}`)])
        ),
        fauxResponse('recovered')
      ]
    })
    let calls = 0
    const continuations: Array<{ step: number; text: string }> = []

    const result = await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Try until done' }] }],
      failureGuard: false,
      registry: createToolPort((call) => {
        calls += 1
        return makeToolExecution(call, { output: 'temporary error', isError: true })
      }),
      onEvent: (event) => {
        if (event.type === 'continuation_injected') {
          continuations.push({ step: event.step, text: event.text })
        }
      }
    })

    expect(calls).toBe(6)
    expect(result.text).toBe('recovered')
    expect(result.toolTraces).toHaveLength(6)
    expect(continuations).toEqual([])
  })
})

describe('AggregatedUsage helpers', () => {
  it('user aggregates provider usage when invalid counters appear, then undefined, negative, and non-finite values are ignored', () => {
    const start = emptyAggregatedUsage()
    const afterUndefined = addProviderUsage(start, undefined)
    const afterAllInvalid = addProviderUsage(afterUndefined, {
      inputTokens: -5,
      outputTokens: Number.NaN,
      totalTokens: Number.POSITIVE_INFINITY
    })
    const afterValid = addProviderUsage(afterAllInvalid, {
      inputTokens: 10,
      cachedInputTokens: -2,
      cacheWriteTokens: 4,
      outputTokens: 6,
      reasoningTokens: Number.NaN,
      totalTokens: 16
    })

    expect(afterUndefined).toEqual(start)
    expect(afterAllInvalid.stepsWithUsage).toBe(0)
    expect(afterValid).toEqual({
      inputTokens: 10,
      cachedInputTokens: 0,
      cacheWriteTokens: 4,
      outputTokens: 6,
      reasoningTokens: 0,
      totalTokens: 16,
      stepsWithUsage: 1
    })
  })
})
