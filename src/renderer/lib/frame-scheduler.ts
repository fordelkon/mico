type FrameBatcherOptions = {
  readonly hiddenIntervalMs?: number
}

type FrameBatcher = {
  readonly schedule: () => void
  readonly flush: () => void
  readonly cancel: () => void
  readonly isPending: () => boolean
}

const DEFAULT_HIDDEN_INTERVAL_MS = 50

/**
 * Coalesces high-frequency notifications onto `requestAnimationFrame` while the
 * document is visible, switching automatically to a bounded timer when hidden
 * (where Chromium throttles or pauses rAF) so background streams never stall.
 */
function createFrameBatcher(onFlush: () => void, options?: FrameBatcherOptions): FrameBatcher {
  const hiddenIntervalMs = options?.hiddenIntervalMs ?? DEFAULT_HIDDEN_INTERVAL_MS
  let frameId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null
  let listeningVisibility = false

  const detachVisibilityListener = (): void => {
    if (!listeningVisibility) return
    listeningVisibility = false
    globalThis.document?.removeEventListener?.('visibilitychange', handleVisibilityChange)
  }

  const cancel = (): void => {
    detachVisibilityListener()
    if (frameId !== null) {
      globalThis.cancelAnimationFrame?.(frameId)
      frameId = null
    }
    if (timerId !== null) {
      globalThis.clearTimeout(timerId)
      timerId = null
    }
  }

  const runFlush = (): void => {
    cancel()
    onFlush()
  }

  function handleVisibilityChange(): void {
    if (frameId !== null && globalThis.document?.visibilityState === 'hidden') {
      globalThis.cancelAnimationFrame?.(frameId)
      frameId = null
      detachVisibilityListener()
      timerId = globalThis.setTimeout(runFlush, hiddenIntervalMs)
    }
  }

  const schedule = (): void => {
    if (frameId !== null || timerId !== null) return

    if (globalThis.document?.visibilityState === 'hidden') {
      timerId = globalThis.setTimeout(runFlush, hiddenIntervalMs)
      return
    }

    const scheduleFrame = globalThis.requestAnimationFrame
    if (!scheduleFrame) {
      onFlush()
      return
    }

    if (globalThis.document?.addEventListener && !listeningVisibility) {
      listeningVisibility = true
      globalThis.document.addEventListener('visibilitychange', handleVisibilityChange)
    }

    frameId = scheduleFrame(() => {
      frameId = null
      detachVisibilityListener()
      onFlush()
    })
  }

  const flush = (): void => {
    cancel()
    onFlush()
  }

  const isPending = (): boolean => frameId !== null || timerId !== null

  return { schedule, flush, cancel, isPending }
}

export { createFrameBatcher, type FrameBatcher, type FrameBatcherOptions }
