import {
  ProviderError,
  type ProviderStreamPart,
  type ProviderUsage,
  providerFinish
} from '@mico/ai-providers'
import {
  createFauxChatProvider,
  fauxResponse,
  fauxText,
  fauxToolCall
} from '@mico/ai-providers/testing'
import { describe, expect, it, vi } from 'vitest'
import { createToolPort, deferred, makeToolExecution, providerOf } from '../__tests__/test-helpers'
import {
  OutputTokenLimitError,
  StepLimitError,
  TextGenerationRejected,
  ToolLoopError
} from '../contracts/errors'
import type { RetryEvent } from '../contracts/events'
import type { ToolExecutionPort } from '../contracts/tools'
import { runModelLoop } from '../loop/model-loop'
import { summarizeStepUsages } from '../usage/provider-usage'
import { createTelemetryCollector } from './collector'
import {
  classifySpanFailure,
  createChildTelemetryContext,
  createToolSpanTracker,
  emitRetry
} from './spans'
import { type TelemetrySpanStart, toTelemetryFinishReason } from './types'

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
    const registry = createToolPort((call) =>
      makeToolExecution(call, {
        output: 'TOP_SECRET_FILE_BODY',
        startedAt: 10,
        finishedAt: 22
      })
    )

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
    const registry = createToolPort()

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
      const provider = providerOf(async () => {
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
      })

      const pending = runModelLoop({
        provider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Retry please.' }] }],
        thinkingEffort: 'medium',
        maxAttempts: 3,
        retryDelayMs: 100,
        signal: new AbortController().signal,
        prepareStep: ({ history }) => ({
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
    const failingProvider = providerOf(async () => {
      throw new ProviderError('http', { status: 400 })
    })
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
    const abortingProvider = providerOf(async () => ({
      async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
        yield { type: 'text-delta', id: 't1', delta: 'Partial' }
        abortController.abort(new Error('User stopped'))
        yield { type: 'text-delta', id: 't1', delta: 'ignored' }
      }
    }))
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
      async executeBatch({ calls, callbacks }) {
        const call = calls[0]
        callbacks?.onExecutionStarted?.(call, 100)
        const execution = makeToolExecution(call, { startedAt: 100, finishedAt: 115 })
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

  it('user emits a retry event when the telemetry observer throws or is absent, then execution is not disrupted', () => {
    const event: RetryEvent = { attempt: 2, maxAttempts: 3, retryDelayMs: 500 }
    const observed: RetryEvent[] = []

    expect(() => emitRetry(undefined, event)).not.toThrow()
    expect(() => emitRetry({ traceId: 'trace-no-retry', sink: {} }, event)).not.toThrow()

    emitRetry(
      {
        traceId: 'trace-retry-ok',
        sink: {
          onRetry: (retryEvent) => {
            observed.push(retryEvent)
          }
        }
      },
      event
    )
    expect(observed).toEqual([event])

    expect(() =>
      emitRetry(
        {
          traceId: 'trace-retry-throw',
          sink: {
            onRetry: () => {
              throw new Error('sink exploded')
            }
          }
        },
        event
      )
    ).not.toThrow()
  })

  it('user classifies span failures when aborted or domain and provider errors occur, then aborted always wins before domain classification', () => {
    const providerError = new ProviderError('transport')
    const stepLimitError = new StepLimitError('limit reached')
    const toolLoopError = new ToolLoopError('tool loop detected')
    const outputLimitError = new OutputTokenLimitError('output limit reached')
    const textOutputLimitError = new TextGenerationRejected('too long', 'output-limit')
    const textEmptyError = new TextGenerationRejected('empty', 'empty')

    expect(classifySpanFailure(providerError, true)).toEqual({
      status: 'aborted',
      errorKind: 'aborted'
    })
    expect(classifySpanFailure(stepLimitError, true)).toEqual({
      status: 'aborted',
      errorKind: 'aborted'
    })
    expect(classifySpanFailure(toolLoopError, true)).toEqual({
      status: 'aborted',
      errorKind: 'aborted'
    })
    expect(classifySpanFailure(outputLimitError, true)).toEqual({
      status: 'aborted',
      errorKind: 'aborted'
    })
    expect(classifySpanFailure(textOutputLimitError, true)).toEqual({
      status: 'aborted',
      errorKind: 'aborted'
    })

    expect(classifySpanFailure(stepLimitError, false)).toEqual({
      status: 'error',
      errorKind: 'step_limit'
    })
    expect(classifySpanFailure(toolLoopError, false)).toEqual({
      status: 'error',
      errorKind: 'tool_loop'
    })
    expect(classifySpanFailure(outputLimitError, false)).toEqual({
      status: 'error',
      errorKind: 'output_limit'
    })
    expect(classifySpanFailure(textOutputLimitError, false)).toEqual({
      status: 'error',
      errorKind: 'output_limit'
    })
    expect(classifySpanFailure(textEmptyError, false)).toEqual({
      status: 'error',
      errorKind: 'execution'
    })
    expect(classifySpanFailure(providerError, false)).toEqual({
      status: 'error',
      errorKind: 'provider'
    })
    expect(classifySpanFailure(new Error('unexpected'), false)).toEqual({
      status: 'error',
      errorKind: 'execution'
    })
    expect(classifySpanFailure('non-error rejection', false)).toEqual({
      status: 'error',
      errorKind: 'execution'
    })
  })

  it('user maps provider finish reasons when recording telemetry, then non-standard reasons normalize to unknown', () => {
    expect(toTelemetryFinishReason('stop')).toBe('stop')
    expect(toTelemetryFinishReason('length')).toBe('length')
    expect(toTelemetryFinishReason('tool-calls')).toBe('tool-calls')
    expect(toTelemetryFinishReason('content-filter')).toBe('unknown')
    expect(toTelemetryFinishReason('cancelled')).toBe('unknown')
    expect(toTelemetryFinishReason('unknown')).toBe('unknown')
  })

  it('user closes pending tool spans after a batch failure when tools have started, then orphan spans end once with error or aborted status', () => {
    const errorCollector = createTelemetryCollector({ traceId: 'trace-orphan-err' })
    const errorTracker = createToolSpanTracker(errorCollector.context, 2)
    errorTracker.start({ toolCallId: 'c1', toolName: 'Bash' })
    errorTracker.closePendingOnError(false)
    errorTracker.closePendingOnError(false)

    expect(errorCollector.snapshot().spans).toMatchObject([
      {
        kind: 'tool_execution',
        name: 'tool:Bash',
        step: 2,
        toolName: 'Bash',
        status: 'error',
        errorKind: 'execution'
      }
    ])

    const abortCollector = createTelemetryCollector({ traceId: 'trace-orphan-abort' })
    const abortTracker = createToolSpanTracker(abortCollector.context, 3)
    abortTracker.start({ toolCallId: 'c2', toolName: 'Read' })
    abortTracker.closePendingOnError(true)

    expect(abortCollector.snapshot().spans).toMatchObject([
      {
        kind: 'tool_execution',
        name: 'tool:Read',
        step: 3,
        toolName: 'Read',
        status: 'aborted',
        errorKind: 'aborted'
      }
    ])
  })
})
