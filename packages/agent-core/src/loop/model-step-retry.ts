import type { ChatProvider, ChatProviderStreamInput, ProviderStreamPart } from '@mico/ai-providers'
import { ProviderError } from '@mico/ai-providers'
import type { RetryEvent } from '../contracts'

interface RetryOptions {
  maxAttempts: number
  retryDelayMs: number
  maxDelayMs?: number
  maxRetryAfterMs?: number
  /** Optional per-attempt idle watchdog in ms; aborts stalled TTFT or mid-stream gaps. */
  stepStallTimeoutMs?: number
  onRetry?: (event: RetryEvent) => void
}
const MAX_BACKOFF_MS = 30_000
const MIN_RETRY_AFTER_CEILING_MS = 60_000

function resolveNonNegativeFinite(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback
}

function resolvePositiveFinite(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // Attach a rejection handler so an abandoned upstream operation cannot leak an unhandled rejection.
    void promise.catch(() => undefined)
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

function wait(delayMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (!delayMs) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const aborted = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', aborted)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aborted)
      resolve()
    }, delayMs)
    signal.addEventListener('abort', aborted, { once: true })
  })
}

/** Retries only the current untouched model request, with one shared turn budget. */
class ModelStepRetry {
  private retries = 0
  constructor(private readonly options: RetryOptions) {}

  async *stream(
    provider: ChatProvider,
    request: ChatProviderStreamInput,
    onAttemptStart?: (attempt: number) => void
  ): AsyncIterable<ProviderStreamPart> {
    const { maxAttempts, retryDelayMs, onRetry } = this.options
    const maxDelayMs = resolveNonNegativeFinite(this.options.maxDelayMs, MAX_BACKOFF_MS)
    const maxRetryAfterMs = resolveNonNegativeFinite(
      this.options.maxRetryAfterMs,
      Math.max(MIN_RETRY_AFTER_CEILING_MS, maxDelayMs * 4)
    )
    const stepStallTimeoutMs = resolvePositiveFinite(this.options.stepStallTimeoutMs)
    for (let attempt = 1; ; attempt += 1) {
      request.signal.throwIfAborted()
      onAttemptStart?.(attempt)
      let observed = false
      let stalled = false
      let stallError: ProviderError | undefined
      try {
        if (stepStallTimeoutMs === undefined) {
          const stream = await provider.stream(request)
          request.signal.throwIfAborted()
          for await (const chunk of stream) {
            request.signal.throwIfAborted()
            observed = true
            yield chunk
          }
          return
        }

        const attemptController = new AbortController()
        let stallTimer: ReturnType<typeof setTimeout> | undefined
        let streamPromise: Promise<AsyncIterable<ProviderStreamPart>> | undefined
        let stream: AsyncIterable<ProviderStreamPart> | undefined
        let iterator: AsyncIterator<ProviderStreamPart> | undefined
        let streamDone = false

        const clearStallTimer = (): void => {
          if (stallTimer !== undefined) {
            clearTimeout(stallTimer)
            stallTimer = undefined
          }
        }
        const armStallTimer = (): void => {
          clearStallTimer()
          stallTimer = setTimeout(() => {
            stallTimer = undefined
            if (request.signal.aborted) return
            stalled = true
            stallError = new ProviderError('transport')
            attemptController.abort(stallError)
          }, stepStallTimeoutMs)
        }
        const onParentAbort = (): void => {
          clearStallTimer()
          attemptController.abort(request.signal.reason)
        }
        request.signal.addEventListener('abort', onParentAbort, { once: true })

        try {
          if (request.signal.aborted) {
            attemptController.abort(request.signal.reason)
            request.signal.throwIfAborted()
          }
          armStallTimer()
          streamPromise = provider.stream({ ...request, signal: attemptController.signal })
          stream = await raceWithAbort(streamPromise, attemptController.signal)
          request.signal.throwIfAborted()
          if (stalled) throw stallError ?? new ProviderError('transport')
          iterator = stream[Symbol.asyncIterator]()
          for (;;) {
            request.signal.throwIfAborted()
            if (stalled) throw stallError ?? new ProviderError('transport')
            const result = await raceWithAbort(iterator.next(), attemptController.signal)
            request.signal.throwIfAborted()
            if (stalled) throw stallError ?? new ProviderError('transport')
            if (result.done) {
              streamDone = true
              break
            }
            clearStallTimer()
            observed = true
            yield result.value
            request.signal.throwIfAborted()
            armStallTimer()
          }
          return
        } finally {
          clearStallTimer()
          request.signal.removeEventListener('abort', onParentAbort)
          const activeIterator = iterator
          const pendingStream = streamPromise
          if (activeIterator !== undefined && !streamDone) {
            void Promise.resolve()
              .then(() => activeIterator.return?.())
              .catch(() => undefined)
          } else if (
            attemptController.signal.aborted &&
            stream === undefined &&
            pendingStream !== undefined
          ) {
            void pendingStream
              .then((lateStream) => lateStream[Symbol.asyncIterator]().return?.())
              .catch(() => undefined)
          }
        }
      } catch (error) {
        request.signal.throwIfAborted()
        const normalizedError = stalled ? (stallError ?? new ProviderError('transport')) : error
        if (
          observed ||
          this.retries >= maxAttempts - 1 ||
          !(normalizedError instanceof Error) ||
          !isRetryableProviderError(normalizedError)
        )
          throw normalizedError
        const backoff = Math.min(maxDelayMs, retryDelayMs * 2 ** (attempt - 1))
        const rawProviderDelay =
          normalizedError instanceof ProviderError
            ? normalizedError.retryAt !== undefined
              ? normalizedError.retryAt - Date.now()
              : normalizedError.retryAfterMs
            : undefined
        if (rawProviderDelay === Number.POSITIVE_INFINITY) throw normalizedError
        const providerDelay =
          rawProviderDelay !== undefined && Number.isFinite(rawProviderDelay)
            ? Math.max(0, rawProviderDelay)
            : 0
        if (providerDelay > maxRetryAfterMs) throw normalizedError
        const delay = Math.max(providerDelay, Math.floor(backoff * (0.8 + Math.random() * 0.2)))
        this.retries += 1
        onRetry?.({ attempt: attempt + 1, maxAttempts, retryDelayMs: delay })
        await wait(delay, request.signal)
      }
    }
  }
}

function isRetryableProviderError(error: Error): boolean {
  if (error instanceof ProviderError) {
    return (
      error.kind === 'transport' ||
      error.kind === 'incomplete_stream' ||
      error.kind === 'rate_limit' ||
      (error.kind === 'http' &&
        error.status !== undefined &&
        (error.status === 408 || error.status >= 500))
    )
  }
  return error instanceof TypeError
}

export { ModelStepRetry }
