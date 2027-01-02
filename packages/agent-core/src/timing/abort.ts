const NEVER_ABORTED_SIGNAL = new AbortController().signal

interface LinkedAbortSignal {
  readonly controller: AbortController
  readonly dispose: () => void
}

function resolveAbortSignal(signal?: AbortSignal): AbortSignal {
  return signal ?? NEVER_ABORTED_SIGNAL
}

function linkAbortSignal(parent: AbortSignal): LinkedAbortSignal {
  const controller = new AbortController()
  if (parent === NEVER_ABORTED_SIGNAL) {
    return { controller, dispose: () => {} }
  }
  const onParentAbort = (): void => {
    controller.abort(parent.reason)
  }
  if (parent.aborted) {
    onParentAbort()
    return { controller, dispose: () => {} }
  }
  parent.addEventListener('abort', onParentAbort, { once: true })
  return {
    controller,
    dispose: () => {
      parent.removeEventListener('abort', onParentAbort)
    }
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal === NEVER_ABORTED_SIGNAL) return promise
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

function waitWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (!(delayMs > 0)) return Promise.resolve()
  if (signal === NEVER_ABORTED_SIGNAL) {
    return new Promise((resolve) => {
      setTimeout(resolve, delayMs)
    })
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function resolveNonNegativeFinite(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback
}

function resolvePositiveFinite(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined
}

export type { LinkedAbortSignal }
export {
  linkAbortSignal,
  raceWithAbort,
  resolveAbortSignal,
  resolveNonNegativeFinite,
  resolvePositiveFinite,
  waitWithAbort
}
