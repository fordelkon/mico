import {
  createFauxChatProvider,
  fauxResponse,
  fauxText,
  fauxToolCall,
  ProviderError,
  providerFinish,
  type ChatProvider,
  type ProviderStreamPart,
  type ProviderUsage
} from '@mico/ai-providers'
import { describe, expect, it, vi } from 'vitest'
import { createAgentController } from './agent-controller'
import type { AgentEvent, ToolCall, ToolExecutionPort } from './contracts'
import { runModelLoop, StepLimitError } from './loop/model-loop'
import { RepeatedToolFailures } from './loop/repeated-tool-failures'
import {
  createChildTelemetryContext,
  createTelemetryCollector,
  summarizeStepUsages,
  type TelemetrySpanStart
} from './telemetry'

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

describe('zero-ALS telemetry and loop guards', () => {
  it('user summarizes step usage when counters are absent or zero, then missing stays null and zero stays zero', () => {
    const missing = summarizeStepUsages([undefined, undefined])
    expect(missing).toMatchObject({
      inputTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      cacheHitRate: null,
      stepsTotal: 2,
      stepsWithUsage: 0,
      usageStatus: 'missing'
    })

    const partialUsage: ProviderUsage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
    const partial = summarizeStepUsages([partialUsage, undefined])
    expect(partial).toMatchObject({
      inputTokens: 100,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: 20,
      reasoningTokens: null,
      totalTokens: 120,
      cacheHitRate: null,
      stepsTotal: 2,
      stepsWithUsage: 1,
      usageStatus: 'partial'
    })

    const complete = summarizeStepUsages([
      { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, totalTokens: 120 },
      { inputTokens: 20, cachedInputTokens: 80, outputTokens: 10, totalTokens: 110 }
    ])
    expect(complete).toMatchObject({
      inputTokens: 120,
      cachedInputTokens: 80,
      cacheWriteTokens: null,
      outputTokens: 30,
      totalTokens: 230,
      totalInputTokens: 200,
      cacheHitRate: 0.4,
      stepsTotal: 2,
      stepsWithUsage: 2,
      stepsReportingCacheRead: 2,
      usageStatus: 'complete'
    })
  })

  it('user attaches TelemetryContext when running the model loop, then content-free spans link turn, steps, and tools', async () => {
    const collector = createTelemetryCollector({ traceId: 'trace-eval-1' })
    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'secret.txt' }, 'call-1')]),
        fauxResponse([fauxText('TOP_SECRET_PROMPT_OUTPUT')])
      ]
    })
    const registry: ToolExecutionPort = {
      async executeBatch(calls) {
        return calls.map((call) => ({
          result: {
            type: 'tool-result' as const,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            output: 'TOP_SECRET_FILE_BODY',
            isError: false
          },
          trace: {
            ...call,
            output: 'TOP_SECRET_FILE_BODY',
            isError: false,
            startedAt: 10,
            finishedAt: 22,
            durationMs: 12
          }
        }))
      }
    }

    await runModelLoop({
      provider,
      registry,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'TOP_SECRET_USER_PROMPT' }] }],
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      telemetry: createChildTelemetryContext(collector.context, 'root-span')
    })

    const summary = collector.snapshot()
    expect(summary.traceId).toBe('trace-eval-1')
    expect(summary.stepCount).toBe(2)
    expect(summary.toolCalls).toBe(1)
    expect(summary.toolSuccesses).toBe(1)
    expect(summary.toolFailures).toBe(0)
    expect(summary.ttftMs).not.toBeNull()
    expect(summary.usage.usageStatus).toBe('complete')

    const turnSpan = summary.spans.find((span) => span.kind === 'turn')
    const stepSpans = summary.spans.filter((span) => span.kind === 'model_step')
    const toolSpan = summary.spans.find((span) => span.kind === 'tool_execution')
    expect(turnSpan?.parentSpanId).toBe('root-span')
    expect(stepSpans[0]?.parentSpanId).toBe(turnSpan?.spanId)
    expect(toolSpan?.parentSpanId).toBe(stepSpans[0]?.spanId)

    // Privacy invariant: spans must never leak prompts, tool inputs, or outputs.
    const serialized = JSON.stringify(summary)
    expect(serialized).not.toContain('TOP_SECRET_USER_PROMPT')
    expect(serialized).not.toContain('TOP_SECRET_FILE_BODY')
    expect(serialized).not.toContain('TOP_SECRET_PROMPT_OUTPUT')
    expect(serialized).not.toContain('secret.txt')
  })

  it('user hits maxSteps when telemetry is active, then the turn span still closes with step_limit errorKind', async () => {
    const collector = createTelemetryCollector({ traceId: 'trace-limit' })
    const provider = createFauxChatProvider({
      responses: [fauxResponse([fauxToolCall('Ping', {}, 'c1')])]
    })
    const registry: ToolExecutionPort = {
      async executeBatch(calls) {
        return calls.map((call) => ({
          result: {
            type: 'tool-result' as const,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            output: 'ok',
            isError: false
          },
          trace: {
            ...call,
            output: 'ok',
            isError: false,
            startedAt: 1,
            finishedAt: 2,
            durationMs: 1
          }
        }))
      }
    }

    await expect(
      runModelLoop({
        provider,
        registry,
        maxSteps: 1,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Loop.' }] }],
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        telemetry: collector.context
      })
    ).rejects.toBeInstanceOf(StepLimitError)

    const turnSpan = collector.snapshot().spans.find((span) => span.kind === 'turn')
    expect(turnSpan?.status).toBe('error')
    expect(turnSpan?.errorKind).toBe('step_limit')
  })

  it('user injects continuationPrompt from onAfterStep when agent tries to stop, then history stays synced across steps', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxResponse('First draft.'), fauxResponse('Verified final answer.')]
    })
    const events: AgentEvent[] = []
    let nudged = false
    const controller = createAgentController({
      provider,
      onAfterStep: (step) => {
        if (step.toolResults.length === 0 && !nudged) {
          nudged = true
          return { action: 'continue', continuationPrompt: 'Run verification before finishing.' }
        }
        return undefined
      }
    })
    controller.subscribe((event) => events.push(event))

    const result = await controller.prompt('Fix bug.')

    expect(result.text).toBe('Verified final answer.')
    expect(result.steps).toHaveLength(2)
    expect(events.some((event) => event.type === 'continuation_injected')).toBe(true)
    expect(
      result.messages.some(
        (msg) =>
          msg.role === 'user' &&
          msg.parts.some(
            (part) => part.type === 'text' && part.text === 'Run verification before finishing.'
          )
      )
    ).toBe(true)
  })

  it('user oscillates between two failing tool calls when no call succeeds, then the sliding window warns on repeat', () => {
    const guard = new RepeatedToolFailures()
    const callA: ToolCall = { toolCallId: 'a', toolName: 'Edit', input: { file_path: 'a.ts' } }
    const callB: ToolCall = { toolCallId: 'b', toolName: 'Edit', input: { file_path: 'b.ts' } }
    const errA = {
      type: 'tool-result' as const,
      toolCallId: 'a',
      toolName: 'Edit',
      output: 'fail',
      isError: true
    }
    const errB = {
      type: 'tool-result' as const,
      toolCallId: 'b',
      toolName: 'Edit',
      output: 'fail',
      isError: true
    }

    expect(guard.observe([callA], [errA])).toBeUndefined()
    expect(guard.observe([callB], [errB])).toBeUndefined()
    expect(guard.observe([callA], [errA])).toBeUndefined()
    expect(guard.observe([callB], [errB])).toBeUndefined()
    const warning = guard.observe([callA], [errA])
    expect(warning).toContain('Edit')
    expect(warning).toContain('failed with identical arguments')
    expect(guard.toolsAllowed).toBe(true)
  })

  it('user summarizes mixed-coverage step usages when cache or token fields omit values, then rates align and status is partial', () => {
    const mixedCache = summarizeStepUsages([
      { inputTokens: 1_000, outputTokens: 50, totalTokens: 1_050 },
      { inputTokens: 20, cachedInputTokens: 80, outputTokens: 10, totalTokens: 110 }
    ])
    expect(mixedCache).toMatchObject({
      inputTokens: 1_020,
      cachedInputTokens: 80,
      totalInputTokens: 1_100,
      cacheHitRate: 0.8,
      stepsTotal: 2,
      stepsWithUsage: 2,
      stepsReportingCacheRead: 1,
      usageStatus: 'complete'
    })

    const missingOutput = summarizeStepUsages([
      { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      { inputTokens: 50, totalTokens: 50 }
    ])
    expect(missingOutput.usageStatus).toBe('partial')

    const missingInput = summarizeStepUsages([
      { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      { outputTokens: 15, totalTokens: 65 }
    ])
    expect(missingInput.usageStatus).toBe('partial')
  })

  it('user retries a model step when telemetry is active, then TTFT excludes backoff and retries avoid double-counting', async () => {
    vi.useFakeTimers()
    try {
      const autoCollector = createTelemetryCollector({ traceId: 'trace-retry-auto' })
      const dualCollector = createTelemetryCollector({ traceId: 'trace-retry-dual' })
      const attempt2Gate = deferred<void>()
      let calls = 0
      const provider: ChatProvider = {
        getModelCapabilities: async () => null,
        stream: async () => {
          calls += 1
          if (calls === 1) {
            throw new ProviderError('rate_limit', { retryAfterMs: 5_000 })
          }
          return {
            async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
              await attempt2Gate.promise
              yield { type: 'text-delta', id: 't1', delta: 'Recovered.' }
              yield providerFinish({
                reason: 'stop',
                usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 }
              })
            }
          }
        }
      }

      const pending = runModelLoop({
        provider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Retry please.' }] }],
        thinkingEffort: 'medium',
        maxAttempts: 3,
        retryDelayMs: 100,
        signal: new AbortController().signal,
        prepareStep: (history) => ({
          messages: [...history],
          toolChoice: 'auto'
        }),
        onEvent: (event) => {
          if (event.type === 'retry') {
            dualCollector.recordRetry()
          }
        },
        telemetry: {
          traceId: autoCollector.traceId,
          sink: {
            onSpanStart: (span) => {
              autoCollector.sink.onSpanStart?.(span)
              dualCollector.sink.onSpanStart?.(span)
            },
            onSpanEnd: (span) => {
              autoCollector.sink.onSpanEnd?.(span)
              dualCollector.sink.onSpanEnd?.(span)
            },
            onRetry: (event) => {
              autoCollector.sink.onRetry?.(event)
              dualCollector.sink.onRetry?.(event)
            }
          }
        }
      })

      await vi.advanceTimersByTimeAsync(5_000)
      vi.advanceTimersByTime(40)
      attempt2Gate.resolve()
      await pending

      const autoSummary = autoCollector.snapshot()
      expect(autoSummary.retries).toBe(1)
      expect(dualCollector.snapshot().retries).toBe(1)

      const stepSpan = autoSummary.spans.find((span) => span.kind === 'model_step')
      expect(stepSpan).toMatchObject({
        status: 'ok',
        finishReason: 'stop',
        timeToFirstTokenMs: 40,
        thinkingEffort: 'medium',
        toolChoice: 'auto'
      })
      expect(stepSpan?.durationMs).toBeGreaterThanOrEqual(5_040)

      const manualCollector = createTelemetryCollector({ traceId: 'trace-manual-retry' })
      manualCollector.recordRetry()
      manualCollector.recordRetry()
      expect(manualCollector.snapshot().retries).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user hits a provider error or abort before finish when telemetry is active, then finishReason is omitted', async () => {
    const errorCollector = createTelemetryCollector({ traceId: 'trace-error-step' })
    const failingProvider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async () => {
        throw new ProviderError('http', { status: 400 })
      }
    }
    await expect(
      runModelLoop({
        provider: failingProvider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Fail.' }] }],
        thinkingEffort: 'none',
        maxAttempts: 1,
        retryDelayMs: 0,
        signal: new AbortController().signal,
        telemetry: errorCollector.context
      })
    ).rejects.toBeInstanceOf(ProviderError)

    const errorSummary = errorCollector.snapshot()
    const errorStep = errorSummary.spans.find((span) => span.kind === 'model_step')
    expect(errorStep?.status).toBe('error')
    expect(errorStep?.errorKind).toBe('provider')
    expect(errorStep?.finishReason).toBeUndefined()
    expect(errorSummary.finishReasons).toEqual([])

    const abortController = new AbortController()
    const abortCollector = createTelemetryCollector({ traceId: 'trace-abort-step' })
    const abortingProvider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async () => ({
        async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
          yield { type: 'text-delta', id: 't1', delta: 'Partial' }
          abortController.abort(new Error('User stopped'))
          yield { type: 'text-delta', id: 't1', delta: 'ignored' }
        }
      })
    }
    await expect(
      runModelLoop({
        provider: abortingProvider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Stop mid-stream.' }] }],
        thinkingEffort: 'none',
        signal: abortController.signal,
        telemetry: abortCollector.context
      })
    ).rejects.toThrow('User stopped')

    const abortSummary = abortCollector.snapshot()
    const abortStep = abortSummary.spans.find((span) => span.kind === 'model_step')
    expect(abortStep?.status).toBe('aborted')
    expect(abortStep?.errorKind).toBe('aborted')
    expect(abortStep?.finishReason).toBeUndefined()
    expect(abortSummary.finishReasons).toEqual([])
  })

  it('user starts tool execution with callbacks when telemetry is active, then tool_execution spans pair start and end', async () => {
    const collector = createTelemetryCollector({ traceId: 'trace-tool-start' })
    const startedSpans: TelemetrySpanStart[] = []
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'a.ts' }, 'call-1')]),
        fauxResponse([fauxText('Done.')])
      ]
    })
    const registry: ToolExecutionPort = {
      async executeBatch(calls, _signal, _onDelta, callbacks) {
        const call = calls[0]
        callbacks?.onExecutionStarted?.(call, 100)
        const execution = {
          result: {
            type: 'tool-result' as const,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            output: 'ok',
            isError: false
          },
          trace: {
            ...call,
            output: 'ok',
            isError: false,
            startedAt: 100,
            finishedAt: 115,
            durationMs: 15
          }
        }
        callbacks?.onExecutionSettled?.(execution)
        return [execution]
      }
    }

    await runModelLoop({
      provider,
      registry,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Read file.' }] }],
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      telemetry: {
        traceId: collector.traceId,
        sink: {
          onSpanStart: (span) => {
            startedSpans.push(span)
          },
          onSpanEnd: collector.sink.onSpanEnd
        }
      }
    })

    const toolStart = startedSpans.find((span) => span.kind === 'tool_execution')
    const toolEnd = collector.snapshot().spans.find((span) => span.kind === 'tool_execution')
    expect(toolStart).toBeDefined()
    expect(toolEnd).toBeDefined()
    expect(toolStart?.spanId).toBe(toolEnd?.spanId)
    expect(toolStart?.parentSpanId).toBe(toolEnd?.parentSpanId)
    expect(toolStart?.startedAtMs).toBe(toolEnd?.startedAtMs)
    expect(toolStart?.toolName).toBe('Read')
  })
})
