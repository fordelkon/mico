interface PausableBudgetTimer {
  start(): void
  pause(): void
  isExhausted(): boolean
  isTimedOut(): boolean
  isRunning(): boolean
  getRemainingMs(): number
  dispose(): void
}

type PausableBudgetTimerOptions = {
  readonly timeoutMs: number
  readonly canStart?: () => boolean
  readonly onTimeout: () => void
}

/**
 * Shared pausable wall-clock budget timer for turn execution, subagent budgets,
 * and Code Mode runtimes: ticks while active work runs and pauses during approval
 * waits or host RPCs so human latency never burns execution budget.
 */
function createPausableBudgetTimer(options: PausableBudgetTimerOptions): PausableBudgetTimer {
  let remainingBudgetMs = options.timeoutMs
  let timerRunningSince: number | undefined
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  let disposed = false

  const getRemainingMs = (): number => {
    if (timedOut) return 0
    if (timerRunningSince === undefined) return Math.max(0, remainingBudgetMs)
    return Math.max(0, remainingBudgetMs - Math.max(0, Date.now() - timerRunningSince))
  }

  const pause = (): void => {
    if (timerRunningSince === undefined) return
    const elapsed = Math.max(0, Date.now() - timerRunningSince)
    remainingBudgetMs = Math.max(0, remainingBudgetMs - elapsed)
    timerRunningSince = undefined
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
      timeoutTimer = undefined
    }
  }

  const start = (): void => {
    if (disposed || timedOut || (options.canStart !== undefined && !options.canStart())) return
    if (timerRunningSince !== undefined) return
    if (remainingBudgetMs <= 0) {
      timedOut = true
      options.onTimeout()
      return
    }
    timerRunningSince = Date.now()
    timeoutTimer = setTimeout(() => {
      remainingBudgetMs = 0
      timerRunningSince = undefined
      timeoutTimer = undefined
      timedOut = true
      options.onTimeout()
    }, remainingBudgetMs)
  }

  const isExhausted = (): boolean => {
    if (timedOut) return true
    if (timerRunningSince === undefined) return false
    if (getRemainingMs() <= 0) {
      remainingBudgetMs = 0
      timedOut = true
      return true
    }
    return false
  }

  const dispose = (): void => {
    disposed = true
    pause()
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
      timeoutTimer = undefined
    }
  }

  return {
    start,
    pause,
    isExhausted,
    isTimedOut: () => timedOut,
    isRunning: () => timerRunningSince !== undefined,
    getRemainingMs,
    dispose
  }
}

export { createPausableBudgetTimer, type PausableBudgetTimer, type PausableBudgetTimerOptions }
