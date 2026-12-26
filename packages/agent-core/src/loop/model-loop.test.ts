import {
  ProviderError,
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
import type { UIMessageChunk } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import {
  addProviderUsage,
  createTelemetryCollector,
  emptyAggregatedUsage,
  runModelLoop,
  StepLimitError,
  type AfterStepContext,
  type AgentEvent,
  type AgentStep,
  type ExecutionJournal,
  type ModelLoopInput,
  type ModelLoopPrepareStepContext,
  type NextStepContext,
  type StepLimitContext,
  type ToolCall,
  type ToolExecution,
  type ToolExecutionPort,
  type ToolExecutionSettled,
  type ToolExecutionTrace,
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
    signal: new AbortController().signal,
    emit: () => undefined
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
        { type: 'finish', finishReason: 'length' }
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
          { type: 'finish', finishReason: 'length' }
        ],
        [{ type: 'text-delta', id: 'answer', delta: 'Completed.' }]
      ],
      requests
    )

    const deltas: string[] = []
    await runModelLoop({
      ...input,
      emit: (chunk) => {
        if (chunk.type === 'text-delta') deltas.push(chunk.delta)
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

  it('user receives an unknown legacy finish when the stream ends, then completion is rejected', async () => {
    // SAFETY: exercises a legacy finish category received at the runtime boundary.
    const unknownFinish = JSON.parse('{"type":"finish","finishReason":"unknown"}') as UIMessageChunk

    await expect(runModelLoop(scriptedInput([[unknownFinish]]))).rejects.toMatchObject({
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
      [{ type: 'finish', finishReason: 'length' }],
      [{ type: 'finish', finishReason: 'length' }]
    ])

    await expect(runModelLoop(input)).rejects.toThrow('output token limit twice')
  })

  it('user encounters repeated invalid calls when a model ignores the final prompt, then further tools cannot run', async () => {
    const requests: ChatProviderStreamInput[] = []
    const steps: AgentStep[] = []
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
        onStep: (step) => steps.push(step),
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
    expect(steps[2].continuationPrompt).toMatch(/different approach/i)
    expect(steps[4].continuationPrompt).toMatch(/summarize/i)
    expect(requests[5].messages.slice(-2)).toEqual([
      { role: 'tool', parts: steps[4].toolResults },
      { role: 'user', parts: [{ type: 'text', text: steps[4].continuationPrompt }] }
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
      emit: () => undefined,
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
        signal: new AbortController().signal,
        emit: () => undefined
      })
    ).rejects.toThrow(StepLimitError)
    expect(provider.getState().callCount).toBe(2)

    await expect(
      runModelLoop({
        provider: createFauxChatProvider({ responses: [fauxResponse('Never called')] }),
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Invalid limit.' }] }],
        thinkingEffort: 'none',
        maxSteps: 0,
        signal: new AbortController().signal,
        emit: () => undefined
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
    const traces: ToolExecutionTrace[] = []
    const steps: AgentStep[] = []
    const chunks: UIMessageChunk[] = []

    await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Write file.' }] }],
      registry: { executeBatch },
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      emit: (chunk) => chunks.push(chunk),
      onStep: (step) => steps.push(step),
      onToolResult: (trace) => traces.push(trace)
    })

    expect(executeBatch).not.toHaveBeenCalled()
    expect(traces).toHaveLength(1)
    expect(traces[0]).toMatchObject({
      toolCallId: 'trunc-1',
      toolName: 'Write',
      input: { path: 'big.txt', content: 'partial' },
      isError: true,
      errorKind: 'execution'
    })
    expect(traces[0].output).toContain('truncated by the model output token limit')
    expect(steps[0].toolResults).toEqual([
      {
        type: 'tool-result',
        toolCallId: 'trunc-1',
        toolName: 'Write',
        output:
          'This tool call was truncated by the model output token limit and was not executed. Retry with concise arguments.',
        isError: true
      }
    ])
    expect(chunks).toContainEqual(
      expect.objectContaining({ type: 'tool-output-error', toolCallId: 'trunc-1' })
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
    const emittedOutputs: string[] = []
    const eventEndIds: string[] = []
    const steps: AgentStep[] = []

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
        expect(emittedOutputs).toEqual(['call-b'])
        firstGate.resolve()
        return Promise.all([runA, runB])
      }
    }

    await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Read two files.' }] }],
      registry,
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      emit: (chunk) => {
        if (chunk.type === 'tool-output-available') emittedOutputs.push(chunk.toolCallId)
      },
      onEvent: (event) => {
        if (event.type === 'tool_execution_end') eventEndIds.push(event.execution.result.toolCallId)
      },
      onStep: (step) => steps.push(step)
    })

    expect(emittedOutputs).toEqual(['call-b', 'call-a'])
    expect(eventEndIds).toEqual(['call-b', 'call-a'])
    expect(steps[0].toolResults.map((result) => result.toolCallId)).toEqual(['call-a', 'call-b'])
    const replayedToolMsg = provider.getState().requests[1].messages.find((m) => m.role === 'tool')
    expect(
      replayedToolMsg?.role === 'tool' ? replayedToolMsg.parts.map((p) => p.toolCallId) : []
    ).toEqual(['call-a', 'call-b'])
  })

  it('user uses a custom tool port when onExecutionSettled is omitted, then results emit and journal once at batch end', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Read', { path: 'one.ts' }, 'call-1'),
          fauxToolCall('Read', { path: 'two.ts' }, 'call-2')
        ]),
        fauxResponse('Finished.')
      ]
    })
    const emittedOutputs: string[] = []
    const endedEventIds: string[] = []
    const settledTraces: ToolExecutionTrace[] = []
    const settledJournal = vi.fn<ExecutionJournal['recordToolExecutionSettled']>()

    const registry: ToolExecutionPort = {
      executeBatch: async ({ calls }) =>
        calls.map((call) => makeExecution(call.toolCallId, call.toolName, `out:${call.toolCallId}`))
    }

    await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Run tools.' }] }],
      registry,
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      emit: (chunk) => {
        if (chunk.type === 'tool-output-available') emittedOutputs.push(chunk.toolCallId)
      },
      onToolResult: (trace) => settledTraces.push(trace),
      journal: {
        recordModelStep: () => {},
        recordToolExecutionStarted: () => {},
        recordToolExecutionSettled: settledJournal
      },
      onEvent: (event) => {
        if (event.type === 'tool_execution_end') {
          endedEventIds.push(event.execution.result.toolCallId)
        }
      }
    })

    expect(emittedOutputs).toEqual(['call-1', 'call-2'])
    expect(endedEventIds).toEqual(['call-1', 'call-2'])
    expect(settledTraces.map((trace) => trace.toolCallId)).toEqual(['call-1', 'call-2'])
    expect(settledJournal).toHaveBeenCalledTimes(2)
    expect(settledJournal).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        index: 1,
        result: expect.objectContaining({ toolCallId: 'call-1', output: 'out:call-1' })
      })
    )
    expect(settledJournal).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        index: 1,
        result: expect.objectContaining({ toolCallId: 'call-2', output: 'out:call-2' })
      })
    )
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
    const steps: AgentStep[] = []
    const registry: ToolExecutionPort = {
      executeBatch: async ({ calls }) =>
        calls.map((call) => makeExecution(call.toolCallId, call.toolName, 'ok'))
    }

    await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Think quietly.' }] }],
      registry,
      thinkingEffort: 'high',
      signal: new AbortController().signal,
      emit: () => undefined,
      onStep: (step) => steps.push(step)
    })

    expect(steps[0].assistant.parts[0]).toEqual({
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

    await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Inspect.' }] }],
      registry,
      thinkingEffort: 'medium',
      retryDelayMs: 0,
      signal: new AbortController().signal,
      emit: () => undefined,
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

    expect(events.map((event) => event.type)).toEqual([
      'agent_start',
      'step_start',
      'retry',
      'thinking_delta',
      'tool_call',
      'tool_execution_start',
      'tool_execution_update',
      'tool_execution_end',
      'step_end',
      'steering_applied',
      'step_start',
      'text_delta',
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

  it('user replaces history with prepareNextStep when continuing, then subsequent steps see the compacted messages', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Done after compaction.')
      ]
    })
    const seenSteps: number[] = []
    const registry: ToolExecutionPort = {
      executeBatch: async ({ calls }) =>
        calls.map((call) => makeExecution(call.toolCallId, call.toolName, 'verbose output'))
    }

    await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Long conversation.' }] }],
      registry,
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      emit: () => undefined,
      prepareNextStep: async ({ step, lastStep }) => {
        seenSteps.push(step)
        expect(lastStep.index).toBe(1)
        return [{ role: 'user', parts: [{ type: 'text', text: 'Compacted checkpoint.' }] }]
      }
    })

    expect(seenSteps).toEqual([2])
    expect(provider.getState().requests[1].messages).toEqual([
      { role: 'user', parts: [{ type: 'text', text: 'Compacted checkpoint.' }] }
    ])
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

    await runModelLoop({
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
      onEvent: (event) => continueEvents.push(event),
      onAfterStep: (step) => {
        if (step.index === 1) {
          return { action: 'continue', continuationPrompt: '  Verify before finishing.  ' }
        }
        if (step.index === 2) return { action: 'continue' }
        return undefined
      }
    })

    expect(continueProvider.getState().callCount).toBe(3)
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

    await runModelLoop({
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
      onAfterStep: () => ({ action: 'stop', continuationPrompt: 'Should not persist.' })
    })

    expect(stopProvider.getState().callCount).toBe(1)
    expect(stopEvents.at(-1)).toMatchObject({ type: 'agent_end', steps: 1 })
    expect(stoppedPrompts).toEqual([])
    expect(stopEvents.some((event) => event.type === 'continuation_injected')).toBe(false)
  })

  it('user queues steering before prepareNextStep when prepareStep rejects, then hook sees steering without applying it', async () => {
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
        emit: () => undefined,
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
        prepareNextStep: ({ history, toolsAllowed }) => {
          seenHistories.push(history)
          seenToolsAllowed.push(toolsAllowed)
          return [...history]
        },
        prepareStep: (history) => {
          if (history.length > 1) throw budgetError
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
      emit: () => undefined,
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
      prepareNextStep: ({ history }) => [...history]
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

  it('user triggers repeated tool failures when prepareNextStep runs before summary, then toolsAllowed is false', async () => {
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
      prepareNextStep: ({ step, toolsAllowed }) => {
        observed.push({ step, toolsAllowed })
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

  it('user receives duplicate toolCallIds in one turn when the provider misbehaves, then each result pairs once', async () => {
    const requests: ChatProviderStreamInput[] = []
    const input = scriptedInput(
      [
        [
          {
            type: 'tool-input-available',
            toolCallId: 'dup-1',
            toolName: 'Read',
            input: { path: 'a.ts' }
          },
          {
            type: 'tool-input-available',
            toolCallId: 'dup-1',
            toolName: 'Read',
            input: { path: 'b.ts' }
          }
        ],
        [{ type: 'text-delta', id: 'done', delta: 'Done.' }]
      ],
      requests
    )
    const steps: AgentStep[] = []
    const traces: ToolExecutionTrace[] = []
    const settledJournal = vi.fn<ExecutionJournal['recordToolExecutionSettled']>()

    await runModelLoop({
      ...input,
      registry: {
        executeBatch: async ({ calls }) =>
          calls.map((call, index) => makeExecution(call.toolCallId, call.toolName, `out-${index}`))
      },
      onStep: (step) => steps.push(step),
      onToolResult: (trace) => traces.push(trace),
      journal: {
        recordModelStep: () => {},
        recordToolExecutionStarted: () => {},
        recordToolExecutionSettled: settledJournal
      }
    })

    expect(steps[0]?.toolResults).toEqual([
      {
        type: 'tool-result',
        toolCallId: 'dup-1',
        toolName: 'Read',
        output: 'out-0',
        isError: false
      },
      {
        type: 'tool-result',
        toolCallId: 'dup-1',
        toolName: 'Read',
        output: 'out-1',
        isError: false
      }
    ])
    expect(traces.map((trace) => trace.output)).toEqual(['out-0', 'out-1'])
    expect(settledJournal).toHaveBeenCalledTimes(2)
    const replayedTool = requests[1]?.messages.find((message) => message.role === 'tool')
    expect(replayedTool?.role === 'tool' ? replayedTool.parts : []).toHaveLength(2)
  })

  it('user omits emit and overrides thinkingEffort in prepareStep when running tools, then step counts and effort advance', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { path: 'a.ts' }, 'call-1')]),
        fauxResponse('Finished without emit.')
      ]
    })
    const seenPrepareContexts: Array<{
      toolsAllowedArg: boolean
      context: ModelLoopPrepareStepContext
    }> = []
    const steps: AgentStep[] = []

    await runModelLoop({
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
      },
      onStep: (step) => steps.push(step)
    })

    expect(steps).toHaveLength(2)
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
    const steps: AgentStep[] = []

    await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Explain design.' }] }],
      thinkingEffort: 'high',
      signal: new AbortController().signal,
      onStep: (step) => steps.push(step)
    })

    const assistant = steps[0]?.assistant
    expect(assistant?.provider).toBe('anthropic-compatible')
    expect(assistant?.modelId).toBe('claude-sonnet-4')

    const transformed = transformMessages(assistant ? [assistant] : [], {
      targetProvider: 'anthropic-compatible',
      targetModelId: 'claude-opus-4'
    })
    expect(transformed[0]?.role).toBe('assistant')
    expect(transformed[0]?.parts).toEqual([{ type: 'text', text: 'Initial answer.' }])
  })

  it('user interleaves failing Edit with succeeding Read five times when key order varies, then warns at three and disables tools at five', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Edit', { file_path: 'a.ts', old: 'x' }, 'e1')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'a.ts' }, 'r1')]),
        fauxResponse([fauxToolCall('Edit', { old: 'x', file_path: 'a.ts' }, 'e2')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'a.ts' }, 'r2')]),
        fauxResponse([fauxToolCall('Edit', { file_path: 'a.ts', old: 'x' }, 'e3')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'a.ts' }, 'r3')]),
        fauxResponse([fauxToolCall('Edit', { old: 'x', file_path: 'a.ts' }, 'e4')]),
        fauxResponse([fauxToolCall('Read', { file_path: 'a.ts' }, 'r4')]),
        fauxResponse([fauxToolCall('Edit', { file_path: 'a.ts', old: 'x' }, 'e5')]),
        fauxResponse('Final summary without tools.')
      ]
    })
    const steps: AgentStep[] = []
    const observedToolsAllowed: boolean[] = []

    await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Fix a.ts' }] }],
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      registry: {
        executeBatch: async ({ calls }) =>
          calls.map((call) => {
            if (call.toolName === 'Edit') {
              return {
                result: {
                  type: 'tool-result' as const,
                  toolCallId: call.toolCallId,
                  toolName: call.toolName,
                  output: 'old_string not found',
                  isError: true
                },
                trace: {
                  ...call,
                  output: 'old_string not found',
                  isError: true,
                  startedAt: 1,
                  finishedAt: 2,
                  durationMs: 1
                }
              }
            }
            return makeExecution(call.toolCallId, call.toolName, 'file body')
          })
      },
      prepareStep: (history, toolsAllowed) => {
        observedToolsAllowed.push(toolsAllowed)
        return {
          messages: [...history],
          tools: [
            { name: 'Read', description: 'Read', inputSchema: { type: 'object' } },
            { name: 'Edit', description: 'Edit', inputSchema: { type: 'object' } }
          ]
        }
      },
      onStep: (step) => steps.push(step)
    })

    expect(steps[4]?.continuationPrompt).toContain(
      'The tool "Edit" has failed with identical arguments 3 times recently.'
    )
    expect(steps[6]?.continuationPrompt).toBeUndefined()
    expect(steps[8]?.continuationPrompt).toContain(
      'The tool "Edit" has failed with identical arguments 5 times recently. Tools are disabled'
    )
    expect(observedToolsAllowed.slice(0, 9)).toEqual(Array(9).fill(true))
    expect(observedToolsAllowed[9]).toBe(false)
    expect(provider.getState().requests[9]?.toolChoice).toBe('none')
  })

  it('user runs concurrent partial-success batches when Bash keeps failing beside Grep, then warns at three and disables tools at five', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([
          fauxToolCall('Grep', { pattern: 'foo' }, 'g1'),
          fauxToolCall('Bash', { command: 'pnpm test' }, 'b1')
        ]),
        fauxResponse([
          fauxToolCall('Grep', { pattern: 'foo' }, 'g2'),
          fauxToolCall('Bash', { command: 'pnpm test' }, 'b2')
        ]),
        fauxResponse([
          fauxToolCall('Grep', { pattern: 'foo' }, 'g3'),
          fauxToolCall('Bash', { command: 'pnpm test' }, 'b3')
        ]),
        fauxResponse([
          fauxToolCall('Grep', { pattern: 'foo' }, 'g4'),
          fauxToolCall('Bash', { command: 'pnpm test' }, 'b4')
        ]),
        fauxResponse([
          fauxToolCall('Grep', { pattern: 'foo' }, 'g5'),
          fauxToolCall('Bash', { command: 'pnpm test' }, 'b5')
        ]),
        fauxResponse('Blocked on Bash.')
      ]
    })
    const steps: AgentStep[] = []
    const observedToolsAllowed: boolean[] = []

    await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Run checks.' }] }],
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      registry: {
        executeBatch: async ({ calls }) =>
          calls.map((call) =>
            call.toolName === 'Bash'
              ? {
                  result: {
                    type: 'tool-result' as const,
                    toolCallId: call.toolCallId,
                    toolName: call.toolName,
                    output: 'exit code 1',
                    isError: true
                  },
                  trace: {
                    ...call,
                    output: 'exit code 1',
                    isError: true,
                    startedAt: 1,
                    finishedAt: 2,
                    durationMs: 1
                  }
                }
              : makeExecution(call.toolCallId, call.toolName, 'match')
          )
      },
      prepareStep: (history, toolsAllowed) => {
        observedToolsAllowed.push(toolsAllowed)
        return {
          messages: [...history],
          tools: [
            { name: 'Grep', description: 'Grep', inputSchema: { type: 'object' } },
            { name: 'Bash', description: 'Bash', inputSchema: { type: 'object' } }
          ]
        }
      },
      onStep: (step) => steps.push(step)
    })

    expect(steps[2]?.continuationPrompt).toContain(
      'The tool "Bash" has failed with identical arguments 3 times recently.'
    )
    expect(steps[4]?.continuationPrompt).toContain(
      'The tool "Bash" has failed with identical arguments 5 times recently. Tools are disabled'
    )
    expect(observedToolsAllowed[5]).toBe(false)
    expect(provider.getState().requests[5]?.toolChoice).toBe('none')
  })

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

  it('user sets maxSteps when running step hooks, then prepareStep, prepareNextStep, and onAfterStep receive budget and elapsedMs', async () => {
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
      const nextContexts: Array<
        Pick<NextStepContext, 'step' | 'maxSteps' | 'remainingSteps' | 'elapsedMs'>
      > = []
      const afterContexts: Array<
        Pick<AfterStepContext, 'maxSteps' | 'remainingSteps' | 'elapsedMs'>
      > = []

      await runModelLoop({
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
        prepareNextStep: ({ step, maxSteps, remainingSteps, elapsedMs }) => {
          nextContexts.push({ step, maxSteps, remainingSteps, elapsedMs })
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
          maxSteps: 3,
          remainingSteps: 1,
          elapsedMs: 50,
          pausedMs: 0,
          totalUsage: expect.objectContaining({ stepsWithUsage: expect.any(Number) }),
          toolCallsCount: 2
        }
      ])
      expect(nextContexts).toEqual([
        { step: 2, maxSteps: 3, remainingSteps: 2, elapsedMs: 25 },
        { step: 3, maxSteps: 3, remainingSteps: 1, elapsedMs: 50 }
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
        delta: 'Recovered after stall.'
      })
      expect(events.at(-1)).toMatchObject({ type: 'agent_end', steps: 1 })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user provides onStepLimit wrap_up when maxSteps is reached, then loop runs one tool-free synthesis step and settles', async () => {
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
      const limitContexts: StepLimitContext[] = []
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
        onStepLimit: (context) => {
          limitContexts.push(context)
          return { action: 'wrap_up', prompt: '  Summarize findings without calling tools.  ' }
        },
        onEvent: (event) => events.push(event)
      })

      expect(limitContexts).toHaveLength(1)
      expect(limitContexts[0]).toMatchObject({
        step: 2,
        maxSteps: 2,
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

  it('user hits maxSteps again after wrap_up when onStepLimit declines or synthesis continues, then StepLimitError is thrown', async () => {
    const onStepLimitThrow = vi.fn<NonNullable<ModelLoopInput['onStepLimit']>>(() => ({
      action: 'throw'
    }))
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
        onStepLimit: onStepLimitThrow
      })
    ).rejects.toBeInstanceOf(StepLimitError)
    expect(onStepLimitThrow).toHaveBeenCalledTimes(1)

    const onStepLimitOnce = vi.fn<NonNullable<ModelLoopInput['onStepLimit']>>(() => ({
      action: 'wrap_up',
      prompt: 'Wrap up now.'
    }))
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
        onStepLimit: onStepLimitOnce,
        onAfterStep: (step) => (step.index === 2 ? { action: 'continue' } : undefined)
      })
    ).rejects.toBeInstanceOf(StepLimitError)
    expect(onStepLimitOnce).toHaveBeenCalledTimes(1)
    expect(continueProvider.getState().callCount).toBe(2)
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
    const nextToolsAllowed: boolean[] = []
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
      prepareNextStep: ({ toolsAllowed }) => {
        nextToolsAllowed.push(toolsAllowed)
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
    expect(nextToolsAllowed).toEqual([false])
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
      const observedNext: Array<Pick<NextStepContext, 'elapsedMs' | 'pausedMs'>> = []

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
        prepareNextStep: ({ elapsedMs, pausedMs }) => {
          observedNext.push({ elapsedMs, pausedMs })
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
      expect(observedNext).toEqual([{ elapsedMs: 50, pausedMs: 500 }])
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
    const chunks: UIMessageChunk[] = []
    const settledJournal: ToolExecutionSettled[] = []
    const steps: AgentStep[] = []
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

    await runModelLoop({
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Run program.' }] }],
      registry,
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      emit: (chunk) => chunks.push(chunk),
      onStep: (step) => steps.push(step),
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
    const deltaChunks = chunks.filter((chunk) => chunk.type === 'data-tool-output-delta')
    expect(deltaChunks).toHaveLength(1)

    const endEvent = events.find(
      (event): event is Extract<AgentEvent, { type: 'tool_execution_end' }> =>
        event.type === 'tool_execution_end'
    )
    expect(endEvent?.execution.structuredContent).toEqual(structuredPayload)
    expect(settledJournal[0]?.structuredContent).toEqual(structuredPayload)

    // Wire tool-result stays lean without structuredContent.
    expect(steps[0]?.toolResults).toEqual([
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
