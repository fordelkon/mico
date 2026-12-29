import * as React from 'react'

const CLOCK_TICK_INTERVAL_MS = 1_000

const listeners = new Set<() => void>()
let currentNow = Date.now()
let intervalId: ReturnType<typeof setInterval> | null = null
let listeningVisibility = false

function isDocumentHidden(): boolean {
  return globalThis.document?.visibilityState === 'hidden'
}

function emitClockTick(): void {
  currentNow = Date.now()
  for (const listener of Array.from(listeners)) {
    if (listeners.has(listener)) {
      listener()
    }
  }
}

function stopClockTimer(): void {
  if (intervalId !== null) {
    globalThis.clearInterval(intervalId)
    intervalId = null
  }
}

function startClockTimerIfNeeded(): void {
  if (intervalId !== null || listeners.size === 0 || isDocumentHidden()) return
  intervalId = globalThis.setInterval(emitClockTick, CLOCK_TICK_INTERVAL_MS)
}

function handleVisibilityChange(): void {
  if (listeners.size === 0) {
    stopClockTimer()
    return
  }
  if (isDocumentHidden()) {
    stopClockTimer()
    return
  }
  emitClockTick()
  startClockTimerIfNeeded()
}

function attachVisibilityIfNeeded(): void {
  if (listeningVisibility || !globalThis.document?.addEventListener) return
  listeningVisibility = true
  globalThis.document.addEventListener('visibilitychange', handleVisibilityChange)
}

function detachVisibilityIfUnused(): void {
  if (!listeningVisibility || listeners.size > 0) return
  listeningVisibility = false
  globalThis.document?.removeEventListener?.('visibilitychange', handleVisibilityChange)
}

function subscribeNoop(): () => void {
  return () => undefined
}

function subscribeClockTick(listener: () => void): () => void {
  listeners.add(listener)
  attachVisibilityIfNeeded()
  startClockTimerIfNeeded()

  let active = true
  return () => {
    if (!active) return
    active = false
    listeners.delete(listener)
    if (listeners.size === 0) {
      stopClockTimer()
      detachVisibilityIfUnused()
    }
  }
}

function getClockNow(): number {
  if (listeners.size === 0) {
    const now = Date.now()
    if (Math.abs(now - currentNow) >= 250) {
      currentNow = now
    }
  }
  return currentNow
}

/**
 * Subscribes active duration badges to a single reference-counted 1Hz clock
 * that pauses automatically while the window is hidden.
 */
function useSharedClockNow(enabled = true): number {
  const subscribe = enabled ? subscribeClockTick : subscribeNoop
  return React.useSyncExternalStore(subscribe, getClockNow, getClockNow)
}

/** Test-only seam to reset shared clock state across Vitest cases. */
function resetClockStoreForTests(): void {
  stopClockTimer()
  listeners.clear()
  if (listeningVisibility) {
    listeningVisibility = false
    globalThis.document?.removeEventListener?.('visibilitychange', handleVisibilityChange)
  }
  currentNow = Date.now()
}

export { getClockNow, resetClockStoreForTests, subscribeClockTick, useSharedClockNow }
