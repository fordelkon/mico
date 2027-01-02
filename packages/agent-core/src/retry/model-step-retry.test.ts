import { type ChatProvider, ProviderError, type ProviderStreamPart } from '@mico/ai-providers'
import { describe, expect, it, vi } from 'vitest'
import { deferred, providerOf } from '../__tests__/test-helpers'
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

async function collect(
  stream: AsyncIterable<ProviderStreamPart>,
  received: ProviderStreamPart[] = []
): Promise<ProviderStreamPart[]> {
  for await (const chunk of stream) {
    received.push(chunk)
  }
  return received
}

describe('ModelStepRetry', () => {
  it.each([
    { cause: 'exhausted quota', error: new ProviderError('quota', { status: 429 }), attempts: 1 },
    { cause: 'context overflow', error: new ProviderError('context_overflow'), attempts: 1 },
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
      await expect(consume(retry.stream(providerOf(stream), request))).rejects.toBe(error)
      expect(stream).toHaveBeenCalledTimes(attempts)
    }
  )

  it('user retries successive model steps when transport fails, then the turn budget stays bounded', async () => {
    let calls = 0
    const provider = providerOf(async () => {
      calls += 1
      if (calls !== 2) throw new ProviderError('transport')
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'text-delta' as const, id: 'a', delta: 'ok' }
        }
      }
    })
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
        new ModelStepRetry({ maxAttempts: 3, retryDelayMs: 0 }).stream(providerOf(stream), request)
      )
    ).rejects.toThrow(/connection|aborted/i)
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it.each([
    {
      label: 'retryAt within default ceiling',
      createError: () =>
        new ProviderError('rate_limit', { retryAfterMs: 1, retryAt: Date.now() + 5_000 }),
      maxRetryAfterMs: undefined,
      delayMs: 5_000
    },
    {
      label: 'retryAfterMs at configured ceiling',
      createError: () => new ProviderError('rate_limit', { retryAfterMs: 10_000 }),
      maxRetryAfterMs: 10_000,
      delayMs: 10_000
    }
  ])(
    'user receives an allowed retry deadline when $label applies, then requests never run early',
    async ({ createError, maxRetryAfterMs, delayMs }) => {
      vi.useFakeTimers()
      try {
        let calls = 0
        const attemptStarts: number[] = []
        const stream = vi.fn<ChatProvider['stream']>(async () => {
          calls += 1
          if (calls === 1) throw createError()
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
            maxRetryAfterMs
          }).stream(providerOf(stream), request, (attempt) => attemptStarts.push(attempt))
        )
        await vi.advanceTimersByTimeAsync(delayMs - 1)
        expect(attemptStarts).toEqual([1])
        expect(stream).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        await pending
        expect(attemptStarts).toEqual([1, 2])
        expect(stream).toHaveBeenCalledTimes(2)
        expect(vi.getTimerCount()).toBe(0)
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
          providerOf(stream),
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

  it.each([
    {
      label: 'retryAt beyond default ceiling',
      createError: () =>
        new ProviderError('rate_limit', { retryAfterMs: 1, retryAt: Date.now() + 120_001 }),
      maxRetryAfterMs: undefined
    },
    {
      label: 'retryAfterMs beyond default ceiling',
      createError: () => new ProviderError('rate_limit', { retryAfterMs: 3_600_000 }),
      maxRetryAfterMs: undefined
    },
    {
      label: 'retryAfterMs beyond configured ceiling',
      createError: () => new ProviderError('rate_limit', { retryAfterMs: 10_001 }),
      maxRetryAfterMs: 10_000
    },
    {
      label: 'infinite retryAfterMs',
      createError: () =>
        new ProviderError('rate_limit', { retryAfterMs: Number.POSITIVE_INFINITY }),
      maxRetryAfterMs: undefined
    }
  ])(
    'user receives $label when rate limited, then retries abort immediately without timers',
    async ({ createError, maxRetryAfterMs }) => {
      vi.useFakeTimers()
      try {
        const error = createError()
        const stream = vi.fn<ChatProvider['stream']>().mockRejectedValue(error)
        const onRetry =
          vi.fn<(event: { attempt: number; maxAttempts: number; retryDelayMs: number }) => void>()
        const retry = new ModelStepRetry({
          maxAttempts: 3,
          retryDelayMs: 1_000,
          maxRetryAfterMs,
          onRetry
        })
        await expect(consume(retry.stream(providerOf(stream), request))).rejects.toBe(error)
        expect(stream).toHaveBeenCalledTimes(1)
        expect(onRetry).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('user cancels while opening a stream when no stall watchdog is configured, then late stream cleanup is awaited before rejecting', async () => {
    const controller = new AbortController()
    const cancelReason = new Error('user cancelled during stream open')
    const pendingStream = deferred<AsyncIterable<ProviderStreamPart>>()
    const closeGate = deferred<void>()
    let returnStarted = false
    let returnFinished = false

    const stream = vi.fn<ChatProvider['stream']>(() => pendingStream.promise)
    const retry = new ModelStepRetry({ maxAttempts: 2, retryDelayMs: 0 })

    let settled = false
    const rejected = consume(
      retry.stream(providerOf(stream), { ...request, signal: controller.signal })
    )
      .catch((error) => error)
      .finally(() => {
        settled = true
      })

    controller.abort(cancelReason)
    pendingStream.resolve({
      [Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
        return {
          next: async () => ({ value: undefined, done: true }),
          return: async () => {
            returnStarted = true
            await closeGate.promise
            returnFinished = true
            return { value: undefined, done: true }
          }
        }
      }
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(returnStarted).toBe(true)
    expect(returnFinished).toBe(false)
    expect(settled).toBe(false)

    closeGate.resolve()
    expect(await rejected).toBe(cancelReason)
    expect(returnFinished).toBe(true)
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it.each([
    { stage: 'opening the stream', mode: 'hang-open' as const },
    { stage: 'waiting for the first chunk', mode: 'hang-first-chunk' as const },
    { stage: 'throwing a generic abort error', mode: 'abort-error' as const }
  ])(
    'user receives a recovered response when attempt one stalls while $stage, then the step retries once',
    async ({ mode }) => {
      vi.useFakeTimers()
      try {
        const attemptSignals: AbortSignal[] = []
        let returnCalled = false
        const stream = vi.fn<ChatProvider['stream']>(async (input) => {
          if (input.signal) attemptSignals.push(input.signal)
          if (attemptSignals.length === 1) {
            if (mode === 'hang-open') {
              return new Promise<AsyncIterable<ProviderStreamPart>>(() => {})
            }
            if (mode === 'abort-error') {
              return new Promise<AsyncIterable<ProviderStreamPart>>((_resolve, reject) => {
                input.signal?.addEventListener('abort', () => reject(new Error('Aborted')), {
                  once: true
                })
              })
            }
            return {
              [Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
                return {
                  next: () => new Promise<IteratorResult<ProviderStreamPart>>(() => {}),
                  return: async () => {
                    returnCalled = true
                    return { value: undefined, done: true }
                  }
                }
              }
            }
          }
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'text-delta' as const, id: 'a', delta: 'recovered' }
            }
          }
        })
        const onRetry =
          vi.fn<(event: { attempt: number; maxAttempts: number; retryDelayMs: number }) => void>()
        const retry = new ModelStepRetry({
          maxAttempts: 2,
          retryDelayMs: 0,
          stepStallTimeoutMs: 1_000,
          onRetry
        })

        const pending = collect(retry.stream(providerOf(stream), request))
        await vi.advanceTimersByTimeAsync(999)
        expect(stream).toHaveBeenCalledTimes(1)
        expect(onRetry).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1)
        const chunks = await pending
        expect(chunks).toEqual([{ type: 'text-delta', id: 'a', delta: 'recovered' }])
        expect(stream).toHaveBeenCalledTimes(2)
        expect(onRetry).toHaveBeenCalledTimes(1)
        expect(onRetry).toHaveBeenCalledWith({ attempt: 2, maxAttempts: 2, retryDelayMs: 0 })
        expect(attemptSignals[0]?.aborted).toBe(true)
        expect(attemptSignals[0]?.reason).toBeInstanceOf(ProviderError)
        expect(attemptSignals[0]?.reason).toMatchObject({ kind: 'transport' })
        expect(attemptSignals[1]?.aborted).toBe(false)
        expect(returnCalled).toBe(mode === 'hang-first-chunk')
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('user receives partial output when the stream stalls mid-response, then it aborts as transport without retrying', async () => {
    vi.useFakeTimers()
    try {
      let returnCalled = false
      const stream = vi.fn<ChatProvider['stream']>(async () => ({
        [Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
          let emitted = false
          return {
            next: () => {
              if (!emitted) {
                emitted = true
                return Promise.resolve({
                  value: { type: 'text-delta' as const, id: 'a', delta: 'partial' },
                  done: false
                })
              }
              return new Promise<IteratorResult<ProviderStreamPart>>(() => {})
            },
            return: async () => {
              returnCalled = true
              return { value: undefined, done: true }
            }
          }
        }
      }))
      const onRetry =
        vi.fn<(event: { attempt: number; maxAttempts: number; retryDelayMs: number }) => void>()
      const received: ProviderStreamPart[] = []
      const retry = new ModelStepRetry({
        maxAttempts: 3,
        retryDelayMs: 0,
        stepStallTimeoutMs: 1_000,
        onRetry
      })

      const rejected = collect(retry.stream(providerOf(stream), request), received).catch(
        (error) => error
      )
      await vi.advanceTimersByTimeAsync(999)
      expect(received).toEqual([{ type: 'text-delta', id: 'a', delta: 'partial' }])

      await vi.advanceTimersByTimeAsync(1)
      const error = await rejected
      expect(error).toBeInstanceOf(ProviderError)
      expect(error).toMatchObject({ kind: 'transport' })
      expect(received).toEqual([{ type: 'text-delta', id: 'a', delta: 'partial' }])
      expect(stream).toHaveBeenCalledTimes(1)
      expect(onRetry).not.toHaveBeenCalled()
      expect(returnCalled).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user streams chunks faster than the stall timeout when output continues, then the timer resets and finishes', async () => {
    vi.useFakeTimers()
    try {
      const gates = [
        deferred<IteratorResult<ProviderStreamPart>>(),
        deferred<IteratorResult<ProviderStreamPart>>(),
        deferred<IteratorResult<ProviderStreamPart>>(),
        deferred<IteratorResult<ProviderStreamPart>>()
      ]
      const attemptSignals: AbortSignal[] = []
      const stream = vi.fn<ChatProvider['stream']>(async (input) => {
        if (input.signal) attemptSignals.push(input.signal)
        let index = 0
        return {
          [Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
            return {
              next: () => {
                const gate = gates[index]
                index += 1
                return gate
                  ? gate.promise
                  : Promise.resolve({ value: undefined, done: true } as const)
              }
            }
          }
        }
      })
      const onRetry =
        vi.fn<(event: { attempt: number; maxAttempts: number; retryDelayMs: number }) => void>()
      const retry = new ModelStepRetry({
        maxAttempts: 2,
        retryDelayMs: 0,
        stepStallTimeoutMs: 1_000,
        onRetry
      })

      const pending = collect(retry.stream(providerOf(stream), request))
      await vi.advanceTimersByTimeAsync(700)
      gates[0].resolve({
        value: { type: 'text-delta', id: 'a', delta: 'one-' },
        done: false
      })
      await vi.advanceTimersByTimeAsync(700)
      gates[1].resolve({
        value: { type: 'text-delta', id: 'a', delta: 'two-' },
        done: false
      })
      await vi.advanceTimersByTimeAsync(700)
      gates[2].resolve({
        value: { type: 'text-delta', id: 'a', delta: 'three' },
        done: false
      })
      await vi.advanceTimersByTimeAsync(700)
      gates[3].resolve({ value: undefined, done: true })

      const chunks = await pending
      expect(chunks).toEqual([
        { type: 'text-delta', id: 'a', delta: 'one-' },
        { type: 'text-delta', id: 'a', delta: 'two-' },
        { type: 'text-delta', id: 'a', delta: 'three' }
      ])
      expect(stream).toHaveBeenCalledTimes(1)
      expect(attemptSignals[0]?.aborted).toBe(false)
      expect(onRetry).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user cancels a stalled request when the stall watchdog is active, then it aborts immediately without retrying', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const attemptSignals: AbortSignal[] = []
      let returnCalled = false
      const stream = vi.fn<ChatProvider['stream']>(async (input) => {
        if (input.signal) attemptSignals.push(input.signal)
        return {
          [Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
            return {
              next: () => new Promise<IteratorResult<ProviderStreamPart>>(() => {}),
              return: async () => {
                returnCalled = true
                return { value: undefined, done: true }
              }
            }
          }
        }
      })
      const onRetry =
        vi.fn<(event: { attempt: number; maxAttempts: number; retryDelayMs: number }) => void>()
      const retry = new ModelStepRetry({
        maxAttempts: 3,
        retryDelayMs: 0,
        stepStallTimeoutMs: 5_000,
        onRetry
      })

      const rejected = consume(
        retry.stream(providerOf(stream), { ...request, signal: controller.signal })
      ).catch((error) => error)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(stream).toHaveBeenCalledTimes(1)
      expect(attemptSignals[0]?.aborted).toBe(false)

      const cancelReason = new Error('user cancelled')
      controller.abort(cancelReason)
      expect(await rejected).toBe(cancelReason)
      expect(attemptSignals[0]?.aborted).toBe(true)
      expect(stream).toHaveBeenCalledTimes(1)
      expect(onRetry).not.toHaveBeenCalled()
      expect(returnCalled).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
