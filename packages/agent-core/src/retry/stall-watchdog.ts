import type { ChatProvider, ChatProviderStreamInput, ProviderStreamPart } from '@mico/ai-providers'
import { ProviderError } from '@mico/ai-providers'
import { linkAbortSignal, raceWithAbort } from '../timing/abort'

interface StreamAttemptOptions {
  readonly signal: AbortSignal
  readonly stepStallTimeoutMs?: number
  readonly onChunkObserved?: () => void
}

/**
 * Streams one provider attempt with abort cleanup and an optional per-attempt idle watchdog.
 * Stalls abort the attempt controller and always throw `ProviderError('transport')`.
 */
async function* streamProviderAttempt(
  provider: ChatProvider,
  request: ChatProviderStreamInput,
  options: StreamAttemptOptions
): AsyncIterable<ProviderStreamPart> {
  const { signal, stepStallTimeoutMs, onChunkObserved } = options
  if (stepStallTimeoutMs === undefined) {
    const stream = await provider.stream(request)
    if (signal.aborted) {
      await stream[Symbol.asyncIterator]().return?.()
      signal.throwIfAborted()
    }
    for await (const chunk of stream) {
      signal.throwIfAborted()
      onChunkObserved?.()
      yield chunk
    }
    return
  }

  const linked = linkAbortSignal(signal)
  const attemptController = linked.controller
  let stalled = false
  let stallError: ProviderError | undefined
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
      if (signal.aborted) return
      stalled = true
      stallError = new ProviderError('transport')
      attemptController.abort(stallError)
    }, stepStallTimeoutMs)
  }

  try {
    signal.throwIfAborted()
    armStallTimer()
    streamPromise = provider.stream({
      ...request,
      signal: attemptController.signal
    })
    stream = await raceWithAbort(streamPromise, attemptController.signal)
    signal.throwIfAborted()
    if (stalled) throw stallError ?? new ProviderError('transport')
    iterator = stream[Symbol.asyncIterator]()
    for (;;) {
      signal.throwIfAborted()
      if (stalled) throw stallError ?? new ProviderError('transport')
      const result = await raceWithAbort(iterator.next(), attemptController.signal)
      signal.throwIfAborted()
      if (stalled) throw stallError ?? new ProviderError('transport')
      if (result.done) {
        streamDone = true
        break
      }
      clearStallTimer()
      onChunkObserved?.()
      yield result.value
      signal.throwIfAborted()
      armStallTimer()
    }
  } catch (error) {
    signal.throwIfAborted()
    if (stalled) throw stallError ?? new ProviderError('transport')
    throw error
  } finally {
    clearStallTimer()
    linked.dispose()
    const activeIterator = iterator
    const resolvedStream = stream
    const pendingStream = streamPromise
    if (activeIterator !== undefined && !streamDone) {
      void Promise.resolve()
        .then(() => activeIterator.return?.())
        .catch(() => undefined)
    } else if (resolvedStream !== undefined && !streamDone) {
      void Promise.resolve()
        .then(() => resolvedStream[Symbol.asyncIterator]().return?.())
        .catch(() => undefined)
    } else if (
      attemptController.signal.aborted &&
      resolvedStream === undefined &&
      pendingStream !== undefined
    ) {
      void pendingStream
        .then((lateStream) => lateStream[Symbol.asyncIterator]().return?.())
        .catch(() => undefined)
    }
  }
}

export type { StreamAttemptOptions }
export { streamProviderAttempt }
