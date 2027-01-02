import type { ChatProvider, ChatProviderStreamInput, ProviderStreamPart } from '@mico/ai-providers'
import { ProviderError } from '@mico/ai-providers'
import type { RetryEvent } from '../contracts/events'
import {
  resolveAbortSignal,
  resolveNonNegativeFinite,
  resolvePositiveFinite,
  waitWithAbort
} from '../timing/abort'
import { streamProviderAttempt } from './stall-watchdog'

interface RetryOptions {
  maxAttempts: number
  retryDelayMs: number
  maxRetryAfterMs?: number
  /** Optional per-attempt idle watchdog in ms; aborts stalled TTFT or mid-stream gaps. */
  stepStallTimeoutMs?: number
  onRetry?: (event: RetryEvent) => void
}

const MAX_BACKOFF_MS = 30_000
const MIN_RETRY_AFTER_CEILING_MS = 60_000
const DEFAULT_MAX_RETRY_AFTER_MS = Math.max(MIN_RETRY_AFTER_CEILING_MS, MAX_BACKOFF_MS * 4)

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
    const maxRetryAfterMs = resolveNonNegativeFinite(
      this.options.maxRetryAfterMs,
      DEFAULT_MAX_RETRY_AFTER_MS
    )
    const stepStallTimeoutMs = resolvePositiveFinite(this.options.stepStallTimeoutMs)
    const signal = resolveAbortSignal(request.signal)
    const normalizedRequest: ChatProviderStreamInput =
      request.signal === signal ? request : { ...request, signal }
    for (let attempt = 1; ; attempt += 1) {
      signal.throwIfAborted()
      onAttemptStart?.(attempt)
      let observed = false
      try {
        yield* streamProviderAttempt(provider, normalizedRequest, {
          signal,
          stepStallTimeoutMs,
          onChunkObserved: () => {
            observed = true
          }
        })
        return
      } catch (error) {
        signal.throwIfAborted()
        if (
          observed ||
          this.retries >= maxAttempts - 1 ||
          !(error instanceof Error) ||
          !isRetryableProviderError(error)
        ) {
          throw error
        }
        const backoff = Math.min(MAX_BACKOFF_MS, retryDelayMs * 2 ** (attempt - 1))
        const rawProviderDelay =
          error instanceof ProviderError
            ? error.retryAt !== undefined
              ? error.retryAt - Date.now()
              : error.retryAfterMs
            : undefined
        if (rawProviderDelay === Number.POSITIVE_INFINITY) throw error
        const providerDelay =
          rawProviderDelay !== undefined && Number.isFinite(rawProviderDelay)
            ? Math.max(0, rawProviderDelay)
            : 0
        if (providerDelay > maxRetryAfterMs) throw error
        const delay = Math.max(providerDelay, Math.floor(backoff * (0.8 + Math.random() * 0.2)))
        this.retries += 1
        onRetry?.({ attempt: attempt + 1, maxAttempts, retryDelayMs: delay })
        await waitWithAbort(delay, signal)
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

export type { RetryOptions }
export { ModelStepRetry }
