interface TurnClockHooks {
  readonly onPause?: (step: number, reason: string) => void
  readonly onResume?: (step: number, reason: string, pausedMs: number) => void
  readonly nowMs?: () => number
}

interface TurnClock {
  readonly startedAtMs: number
  elapsedMs(now?: number): number
  pausedMs(now?: number): number
  pauseTimerFor(step: number): (reason: string) => () => void
}

function defaultNowMs(): number {
  return performance.now()
}

function createTurnClock(hooks: TurnClockHooks = {}): TurnClock {
  const { onPause, onResume, nowMs = defaultNowMs } = hooks
  const startedAtMs = nowMs()
  let activePauseCount = 0
  let pauseStartedAtMs: number | undefined
  let activePauseReason: string | undefined
  let accumulatedPausedMs = 0

  const rawPausedMs = (now: number): number =>
    accumulatedPausedMs + (pauseStartedAtMs !== undefined ? Math.max(0, now - pauseStartedAtMs) : 0)
  const elapsedMs = (now: number = nowMs()): number =>
    Math.max(0, Math.round(now - startedAtMs - rawPausedMs(now)))
  const pausedMs = (now: number = nowMs()): number => Math.max(0, Math.round(rawPausedMs(now)))

  const pauseTimerFor =
    (step: number) =>
    (reason: string): (() => void) => {
      let resumed = false
      activePauseCount += 1
      if (activePauseCount === 1) {
        pauseStartedAtMs = nowMs()
        activePauseReason = reason
        onPause?.(step, reason)
      }
      return () => {
        if (resumed) return
        resumed = true
        if (activePauseCount <= 0) return
        activePauseCount -= 1
        if (activePauseCount === 0) {
          const now = nowMs()
          const intervalMs =
            pauseStartedAtMs !== undefined ? Math.max(0, now - pauseStartedAtMs) : 0
          accumulatedPausedMs += intervalMs
          const resumedReason = activePauseReason ?? reason
          pauseStartedAtMs = undefined
          activePauseReason = undefined
          onResume?.(step, resumedReason, Math.max(0, Math.round(intervalMs)))
        }
      }
    }

  return { startedAtMs, elapsedMs, pausedMs, pauseTimerFor }
}

export type { TurnClock, TurnClockHooks }
export { createTurnClock }
