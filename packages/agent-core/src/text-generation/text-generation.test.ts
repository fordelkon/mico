import {
  type ChatProviderStreamInput,
  ProviderError,
  type ProviderStreamPart,
  type ProviderUsage,
  providerFinish
} from '@mico/ai-providers'
import { createFauxChatProvider, fauxError, fauxResponse } from '@mico/ai-providers/testing'
import { describe, expect, it, vi } from 'vitest'
import { deferred, providerOf } from '../__tests__/test-helpers'
import {
  createTelemetryCollector,
  TextGeneration,
  TextGenerationRejected,
  type RetryEvent,
  type TelemetrySpanStart
} from '../index'

function streamFrom(
  parts: ProviderStreamPart[],
  onClose: () => void = () => {}
): AsyncIterable<ProviderStreamPart> {
  return {
    async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
      try {
        yield* parts
      } finally {
        onClose()
      }
    }
  }
}

function text(delta: string): ProviderStreamPart {
  return { type: 'text-delta', id: 'text', delta }
}

function input(signal: AbortSignal = new AbortController().signal): ChatProviderStreamInput {
  return {
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'Generate plain text.' }] }],
    thinkingEffort: 'none',
    signal
  }
}

const stop = providerFinish({ reason: 'stop' })

const rejectedResponses: { scenario: string; parts: ProviderStreamPart[]; message: string }[] = [
  { scenario: 'a stream has no finish', parts: [text('Draft')], message: 'without completing' },
  {
    scenario: 'a model hits its limit',
    parts: [text('Draft'), providerFinish({ reason: 'length' })],
    message: 'early (length)'
  },
  {
    scenario: 'a model filters its answer',
    parts: [text('Draft'), providerFinish({ reason: 'content-filter' })],
    message: 'early (content-filter)'
  },
  {
    scenario: 'a model cancels its answer',
    parts: [text('Draft'), providerFinish({ reason: 'cancelled' })],
    message: 'early (cancelled)'
  },
  {
    scenario: 'a model finishes ambiguously',
    parts: [text('Draft'), providerFinish({ reason: 'unknown' })],
    message: 'early (unknown)'
  },
  {
    scenario: 'a model requests tools',
    parts: [text('Draft'), providerFinish({ reason: 'tool-calls' })],
    message: 'tried to run tools'
  },
  {
    scenario: 'a model emits a tool after stop',
    parts: [
      text('Draft'),
      stop,
      { type: 'tool-input-start', toolCallId: 'call', toolName: 'Read' }
    ],
    message: 'tried to run tools'
  },
  {
    scenario: 'a model emits only thinking',
    parts: [text('<think>Hidden</think>  '), stop],
    message: 'empty text'
  }
]

describe('TextGeneration', () => {
  it('user receives trimmed text when reasoning and inline think tags appear, then thinking is removed', async () => {
    const runner = new TextGeneration()
    const provider = providerOf(async () =>
      streamFrom([
        { type: 'reasoning-delta', id: 'reasoning', delta: 'why' },
        text('<think>hidden</think> ok '),
        stop
      ])
    )
    await expect(runner.generate({ provider, request: input(), maxOutputChars: 30 })).resolves.toBe(
      'ok'
    )
  })

  it.each(rejectedResponses)(
    'user receives no text when $scenario, then the response is rejected',
    async ({ parts, message }) => {
      const runner = new TextGeneration()
      const provider = providerOf(async () => streamFrom(parts))
      const result = runner.generate({ provider, request: input(), maxOutputChars: 100 })
      await expect(result).rejects.toThrow(TextGenerationRejected)
      await expect(result).rejects.toThrow(message)
    }
  )

  it('user receives reasoning beyond maxOutputChars when within maxReasoningChars, then text succeeds', async () => {
    const runner = new TextGeneration()
    const provider = providerOf(async () =>
      streamFrom([
        { type: 'reasoning-delta', id: 'reasoning', delta: '1234567890' },
        text('abc'),
        stop
      ])
    )
    await expect(runner.generate({ provider, request: input(), maxOutputChars: 6 })).resolves.toBe(
      'abc'
    )
  })

  it.each([
    {
      label: 'text deltas overflow maxOutputChars',
      parts: [text('1234'), text('567'), stop],
      maxOutputChars: 6,
      maxReasoningChars: undefined,
      message: 'maximum length of 6 characters'
    },
    {
      label: 'reasoning deltas overflow maxReasoningChars',
      parts: [
        { type: 'reasoning-delta' as const, id: 'reasoning', delta: '12345' },
        text('ok'),
        stop
      ],
      maxOutputChars: 6,
      maxReasoningChars: 4,
      message: 'maximum length of 4 characters'
    }
  ])(
    'user exceeds limit when $label, then the stream closes',
    async ({ parts, maxOutputChars, maxReasoningChars, message }) => {
      let closed = false
      const runner = new TextGeneration()
      const provider = providerOf(async () =>
        streamFrom(parts, () => {
          closed = true
        })
      )
      const pending = runner.generate({
        provider,
        request: input(),
        maxOutputChars,
        maxReasoningChars
      })
      await expect(pending).rejects.toThrow(TextGenerationRejected)
      await expect(pending).rejects.toThrow(message)
      expect(closed).toBe(true)
    }
  )

  it('user receives excessive stream parts when text stays small, then the stream closes', async () => {
    let closed = false
    const runner = new TextGeneration()
    const provider = providerOf(async () => ({
      async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
        try {
          for (let index = 0; index < 100_001; index += 1) yield stop
        } finally {
          closed = true
        }
      }
    }))
    await expect(
      runner.generate({ provider, request: input(), maxOutputChars: 6 })
    ).rejects.toThrow('resource limit')
    expect(closed).toBe(true)
  })

  it('user starts with an aborted request when generating, then no provider call starts', async () => {
    const parent = new AbortController()
    const reason = new Error('Cancelled before starting')
    parent.abort(reason)
    let called = false
    const provider = providerOf(async () => {
      called = true
      return streamFrom([text('Ignored'), stop])
    })
    const runner = new TextGeneration()
    await expect(
      runner.generate({ provider, request: input(parent.signal), maxOutputChars: 100 })
    ).rejects.toBe(reason)
    expect(called).toBe(false)
    await runner.drain()
  })

  it('user cancels during acquisition when a stream arrives late, then it closes before drain', async () => {
    const parent = new AbortController()
    const reason = new Error('Parent cancelled')
    const acquired = deferred<AsyncIterable<ProviderStreamPart>>()
    let providerSignal: AbortSignal | undefined
    let closed = false
    const provider = providerOf(async (request) => {
      providerSignal = request.signal
      return acquired.promise
    })
    const runner = new TextGeneration()
    const result = runner.generate({ provider, request: input(parent.signal), maxOutputChars: 100 })
    const rejected = result.catch((error: Error) => error)
    let drained = false
    const draining = runner.drain().then(() => {
      drained = true
    })
    parent.abort(reason)
    expect(providerSignal).not.toBe(parent.signal)
    expect(providerSignal?.aborted).toBe(true)
    await Promise.resolve()
    expect(drained).toBe(false)
    acquired.resolve({
      [Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
        return {
          next: async () => ({ done: true, value: undefined }),
          return: async () => {
            closed = true
            return { done: true, value: undefined }
          }
        }
      }
    })
    await expect(rejected).resolves.toBe(reason)
    await draining
    expect(closed).toBe(true)
    expect(drained).toBe(true)
  })

  it('user cancels while reading when a provider still emits text, then the stream closes', async () => {
    const parent = new AbortController()
    const reason = new Error('Cancelled while streaming')
    let closed = false
    const provider = providerOf(async () => ({
      async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
        try {
          yield text('Draft')
          parent.abort(reason)
          yield stop
        } finally {
          closed = true
        }
      }
    }))
    const runner = new TextGeneration()
    await expect(
      runner.generate({ provider, request: input(parent.signal), maxOutputChars: 100 })
    ).rejects.toBe(reason)
    expect(closed).toBe(true)
  })

  it('user cancels at stream completion when text was valid, then cancellation wins', async () => {
    const parent = new AbortController()
    const reason = new Error('Cancelled at completion')
    const provider = providerOf(async () => ({
      async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
        yield text('Draft')
        yield stop
        parent.abort(reason)
      }
    }))
    const runner = new TextGeneration()
    await expect(
      runner.generate({ provider, request: input(parent.signal), maxOutputChars: 100 })
    ).rejects.toBe(reason)
  })

  it('user shuts down during provider dispatch when generating, then pending work is aborted', async () => {
    const runner = new TextGeneration()
    let aborted = false
    const provider = providerOf(async (request) => {
      runner.dispose()
      aborted = request.signal?.aborted ?? false
      return streamFrom([text('Ignored'), stop])
    })
    await expect(
      runner.generate({ provider, request: input(), maxOutputChars: 100 })
    ).rejects.toThrow(/abort/i)
    expect(aborted).toBe(true)
    await expect(
      runner.generate({ provider, request: input(), maxOutputChars: 100 })
    ).rejects.toThrow('disposed')
    await runner.drain()
  })

  it('user shuts down concurrent requests when providers ignore abort, then drain waits for both', async () => {
    const runner = new TextGeneration()
    const first = deferred<AsyncIterable<ProviderStreamPart>>()
    const second = deferred<AsyncIterable<ProviderStreamPart>>()
    const signals: AbortSignal[] = []
    const provider = providerOf(async (request) => {
      if (request.signal) signals.push(request.signal)
      return signals.length === 1 ? first.promise : second.promise
    })
    const results = [first, second].map(() =>
      runner.generate({ provider, request: input(), maxOutputChars: 100 })
    )
    const rejections = results.map((result) => expect(result).rejects.toThrow(/abort/i))
    runner.dispose()
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
    let drained = false
    const draining = runner.drain().then(() => {
      drained = true
    })
    first.resolve(streamFrom([]))
    await rejections[0]
    expect(drained).toBe(false)
    second.resolve(streamFrom([]))
    await rejections[1]
    await draining
    expect(drained).toBe(true)
  })

  it('user encounters a provider failure when generating, then the original error survives', async () => {
    const failure = new Error('Network disconnected')
    const provider = providerOf(async () => {
      throw failure
    })
    const runner = new TextGeneration()
    await expect(runner.generate({ provider, request: input(), maxOutputChars: 100 })).rejects.toBe(
      failure
    )
    await runner.drain()
  })

  it('user attaches telemetry and onUsage when generating text, then model_step span and usage are recorded', async () => {
    vi.useFakeTimers()
    try {
      const collector = createTelemetryCollector({ traceId: 'trace-text-gen' })
      const startedSpans: TelemetrySpanStart[] = []
      const telemetry = {
        traceId: collector.traceId,
        parentSpanId: 'parent-compaction',
        sink: {
          onSpanStart: (span: TelemetrySpanStart) => {
            startedSpans.push(span)
          },
          onSpanEnd: collector.sink.onSpanEnd
        }
      }
      const receivedUsages: ProviderUsage[] = []
      const usage: ProviderUsage = {
        inputTokens: 120,
        cachedInputTokens: 80,
        outputTokens: 25,
        totalTokens: 225
      }
      const provider = providerOf(async () => ({
        async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
          vi.advanceTimersByTime(35)
          yield { type: 'reasoning-delta', id: 'r1', delta: 'brief check' }
          vi.advanceTimersByTime(15)
          yield text('Compacted summary.')
          yield providerFinish({ reason: 'stop', usage })
        }
      }))
      const runner = new TextGeneration()
      const request: ChatProviderStreamInput = {
        ...input(),
        thinkingEffort: 'low',
        toolChoice: 'none'
      }

      await expect(
        runner.generate({
          provider,
          request,
          maxOutputChars: 200,
          telemetry,
          telemetrySpanName: 'compaction_summary',
          onUsage: (reported) => receivedUsages.push(reported)
        })
      ).resolves.toBe('Compacted summary.')

      expect(receivedUsages).toEqual([usage])
      expect(startedSpans).toHaveLength(1)
      expect(startedSpans[0]).toMatchObject({
        traceId: 'trace-text-gen',
        parentSpanId: 'parent-compaction',
        kind: 'model_step',
        name: 'compaction_summary'
      })

      const summary = collector.snapshot()
      expect(summary.stepCount).toBe(1)
      expect(summary.ttftMs).toBe(35)
      expect(summary.usage.usageStatus).toBe('complete')
      expect(summary.usage.cacheHitRate).toBe(0.4)
      expect(summary.spans[0]).toMatchObject({
        spanId: startedSpans[0]?.spanId,
        parentSpanId: 'parent-compaction',
        kind: 'model_step',
        name: 'compaction_summary',
        status: 'ok',
        finishReason: 'stop',
        timeToFirstTokenMs: 35,
        durationMs: 50,
        thinkingEffort: 'low',
        toolChoice: 'none',
        usage
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('user encounters a rejection with telemetry attached when generating text, then error span omits fabricated stop', async () => {
    const collector = createTelemetryCollector({ traceId: 'trace-text-err' })
    const runner = new TextGeneration()
    const usage: ProviderUsage = { inputTokens: 50, outputTokens: 10, totalTokens: 60 }
    const observedUsages: ProviderUsage[] = []
    const provider = providerOf(async () =>
      streamFrom([text('Truncated'), providerFinish({ reason: 'length', usage })])
    )

    await expect(
      runner.generate({
        provider,
        request: input(),
        maxOutputChars: 100,
        telemetry: collector.context,
        onUsage: (reported) => observedUsages.push(reported)
      })
    ).rejects.toThrow(TextGenerationRejected)

    expect(observedUsages).toEqual([usage])
    const summary = collector.snapshot()
    expect(summary.spans[0]).toMatchObject({
      kind: 'model_step',
      name: 'text_generation',
      status: 'error',
      errorKind: 'execution',
      finishReason: 'length',
      usage
    })
  })

  it('user requests text with telemetry or onUsage when collectPerformanceMetrics is omitted, then usage metrics are enabled automatically', async () => {
    const receivedRequests: ChatProviderStreamInput[] = []
    const provider = providerOf(async (request) => {
      receivedRequests.push(request)
      return streamFrom([text('OK'), providerFinish({ reason: 'stop' })])
    })
    const runner = new TextGeneration()
    const collector = createTelemetryCollector({ traceId: 'trace-perf-metrics' })

    // 1. Telemetry attached with collectPerformanceMetrics omitted -> defaults to true.
    await runner.generate({
      provider,
      request: input(),
      maxOutputChars: 100,
      telemetry: collector.context
    })
    // 2. onUsage attached with collectPerformanceMetrics omitted -> defaults to true.
    await runner.generate({
      provider,
      request: input(),
      maxOutputChars: 100,
      onUsage: () => undefined
    })
    // 3. Explicit collectPerformanceMetrics: false is respected even with telemetry attached.
    await runner.generate({
      provider,
      request: { ...input(), collectPerformanceMetrics: false },
      maxOutputChars: 100,
      telemetry: collector.context
    })
    // 4. Neither telemetry nor onUsage attached -> leaves collectPerformanceMetrics undefined.
    await runner.generate({
      provider,
      request: input(),
      maxOutputChars: 100
    })

    expect(receivedRequests.map((req) => req.collectPerformanceMetrics)).toEqual([
      true,
      true,
      false,
      undefined
    ])
  })

  it('user enables retries when TextGeneration hits a transient transport error, then ModelStepRetry recovers', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxError(new ProviderError('transport')), fauxResponse('Recovered title')]
    })
    const onRetry = vi.fn<(event: RetryEvent) => void>()

    const generated = await new TextGeneration().generate({
      provider,
      request: { messages: [{ role: 'user', parts: [{ type: 'text', text: 'Title?' }] }] },
      maxOutputChars: 100,
      maxAttempts: 2,
      retryDelayMs: 0,
      onRetry
    })

    expect(generated).toBe('Recovered title')
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})
