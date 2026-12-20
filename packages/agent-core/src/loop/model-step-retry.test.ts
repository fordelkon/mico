import { type ChatProvider, ProviderError, type ProviderStreamPart } from '@mico/ai-providers'
import { describe, expect, it, vi } from 'vitest'
import { ModelStepRetry } from './model-step-retry'

const request = {
  messages: [],
  thinkingEffort: 'none' as const,
  signal: new AbortController().signal
}
async function consume(stream: AsyncIterable<ProviderStreamPart>): Promise<void> {
  for await (const chunk of stream) {
    expect(chunk).toBeDefined()
  }
}

describe('ModelStepRetry', () => {
  it.each([
    { cause: 'exhausted quota', error: new ProviderError('quota', { status: 429 }), attempts: 1 },
    { cause: 'forbidden access', error: new ProviderError('http', { status: 403 }), attempts: 1 },
    {
      cause: 'unauthorized access',
      error: new ProviderError('http', { status: 401 }),
      attempts: 1
    },
    { cause: 'server error', error: new ProviderError('http', { status: 500 }), attempts: 2 },
    {
      cause: 'service unavailable',
      error: new ProviderError('http', { status: 503 }),
      attempts: 2
    },
    { cause: 'request timeout', error: new ProviderError('http', { status: 408 }), attempts: 2 },
    { cause: 'rate limit', error: new ProviderError('rate_limit', { status: 429 }), attempts: 2 },
    { cause: 'transport error', error: new ProviderError('transport'), attempts: 2 },
    { cause: 'incomplete stream', error: new ProviderError('incomplete_stream'), attempts: 2 },
    { cause: 'network type error', error: new TypeError('fetch failed'), attempts: 2 },
    { cause: 'unexpected error', error: new Error('Unexpected failure'), attempts: 1 }
  ])(
    'user sends a request when the provider reports $cause, then it makes $attempts attempt(s)',
    async ({ error, attempts }) => {
      const stream = vi.fn<ChatProvider['stream']>().mockRejectedValue(error)
      const retry = new ModelStepRetry({ maxAttempts: 2, retryDelayMs: 0 })
      await expect(
        consume(retry.stream({ stream, getModelCapabilities: async () => null }, request))
      ).rejects.toBe(error)
      expect(stream).toHaveBeenCalledTimes(attempts)
    }
  )

  it('user retries successive model steps when transport fails, then the turn budget stays bounded', async () => {
    let calls = 0
    const provider: ChatProvider = {
      getModelCapabilities: async () => null,
      stream: async () => {
        calls += 1
        if (calls !== 2) throw new ProviderError('transport')
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'text-delta' as const, id: 'a', delta: 'ok' }
          }
        }
      }
    }
    const retry = new ModelStepRetry({ maxAttempts: 2, retryDelayMs: 0 })
    await consume(retry.stream(provider, request))
    await expect(consume(retry.stream(provider, request))).rejects.toThrow(/connection|aborted/i)
    expect(calls).toBe(3)
  })

  it('user receives partial output when transport fails, then the step is not regenerated', async () => {
    const stream = vi.fn<ChatProvider['stream']>(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'text-delta' as const, id: 'a', delta: 'partial' }
        throw new ProviderError('transport')
      }
    }))
    await expect(
      consume(
        new ModelStepRetry({ maxAttempts: 3, retryDelayMs: 0 }).stream(
          { stream, getModelCapabilities: async () => null },
          request
        )
      )
    ).rejects.toThrow(/connection|aborted/i)
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it.each([5_000, 120_001])(
    'user receives a server retry deadline when waiting %s milliseconds, then requests never run early',
    async (delay) => {
      vi.useFakeTimers()
      try {
        let calls = 0
        const stream = vi.fn<ChatProvider['stream']>(async () => {
          calls += 1
          if (calls === 1)
            throw new ProviderError('rate_limit', { retryAfterMs: 1, retryAt: Date.now() + delay })
          return {
            async *[Symbol.asyncIterator]() {
              yield* []
            }
          }
        })
        const controller = new AbortController()
        const pending = consume(
          new ModelStepRetry({ maxAttempts: 2, retryDelayMs: 0 }).stream(
            { stream, getModelCapabilities: async () => null },
            { ...request, signal: controller.signal }
          )
        ).catch((error) => error)
        await vi.advanceTimersByTimeAsync(0)
        await vi.advanceTimersByTimeAsync(Math.min(delay - 1, 120_000))
        expect(stream).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        const result = await pending
        expect(result instanceof Error).toBe(delay > 120_000)
        expect(vi.getTimerCount()).toBe(0)
        expect(stream).toHaveBeenCalledTimes(delay > 120_000 ? 1 : 2)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('user cancels during provider backoff when rate limited, then no request follows', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const stream = vi.fn<ChatProvider['stream']>(async () => {
        throw new ProviderError('rate_limit', { retryAfterMs: 5_000 })
      })
      const onRetry =
        vi.fn<(event: { attempt: number; maxAttempts: number; retryDelayMs: number }) => void>()
      const pending = consume(
        new ModelStepRetry({ maxAttempts: 2, retryDelayMs: 1, onRetry }).stream(
          { stream, getModelCapabilities: async () => null },
          { ...request, signal: controller.signal }
        )
      )
      const rejected = pending.catch((error) => error)
      await vi.advanceTimersByTimeAsync(0)
      expect(onRetry).toHaveBeenCalledWith({ attempt: 2, maxAttempts: 2, retryDelayMs: 5_000 })
      controller.abort()
      expect(await rejected).toBe(controller.signal.reason)
      expect(stream).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user receives an excessive retryAfterMs header when rate limited, then retries abort immediately', async () => {
    vi.useFakeTimers()
    try {
      const error = new ProviderError('rate_limit', { retryAfterMs: 3_600_000 })
      const stream = vi.fn<ChatProvider['stream']>().mockRejectedValue(error)
      const onRetry =
        vi.fn<(event: { attempt: number; maxAttempts: number; retryDelayMs: number }) => void>()
      const retry = new ModelStepRetry({ maxAttempts: 3, retryDelayMs: 1_000, onRetry })
      await expect(
        consume(retry.stream({ stream, getModelCapabilities: async () => null }, request))
      ).rejects.toBe(error)
      expect(stream).toHaveBeenCalledTimes(1)
      expect(onRetry).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user configures maxRetryAfterMs when provider sends retryAfterMs, then ceiling enforces immediate abort', async () => {
    vi.useFakeTimers()
    try {
      const tooLong = new ProviderError('rate_limit', { retryAfterMs: 10_001 })
      const rejectedStream = vi.fn<ChatProvider['stream']>().mockRejectedValue(tooLong)
      const onRetryRejected =
        vi.fn<(event: { attempt: number; maxAttempts: number; retryDelayMs: number }) => void>()
      await expect(
        consume(
          new ModelStepRetry({
            maxAttempts: 3,
            retryDelayMs: 100,
            maxRetryAfterMs: 10_000,
            onRetry: onRetryRejected
          }).stream({ stream: rejectedStream, getModelCapabilities: async () => null }, request)
        )
      ).rejects.toBe(tooLong)
      expect(rejectedStream).toHaveBeenCalledTimes(1)
      expect(onRetryRejected).not.toHaveBeenCalled()

      let calls = 0
      const attemptStarts: number[] = []
      const allowedStream = vi.fn<ChatProvider['stream']>(async () => {
        calls += 1
        if (calls === 1) throw new ProviderError('rate_limit', { retryAfterMs: 10_000 })
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'text-delta' as const, id: 'a', delta: 'ok' }
          }
        }
      })
      const pending = consume(
        new ModelStepRetry({
          maxAttempts: 2,
          retryDelayMs: 100,
          maxRetryAfterMs: 10_000
        }).stream(
          { stream: allowedStream, getModelCapabilities: async () => null },
          request,
          (attempt) => attemptStarts.push(attempt)
        )
      )
      await vi.advanceTimersByTimeAsync(9_999)
      expect(attemptStarts).toEqual([1])
      expect(allowedStream).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await pending
      expect(attemptStarts).toEqual([1, 2])
      expect(allowedStream).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
