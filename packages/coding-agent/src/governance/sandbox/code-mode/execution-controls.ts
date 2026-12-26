import { sliceUtf8Prefix } from './vm-runtime'

interface WakeupLatch {
  notify(): void
  wait(): Promise<void>
}

function createWakeupLatch(): WakeupLatch {
  let requested = false
  let pendingResolve: (() => void) | undefined

  return {
    notify(): void {
      if (pendingResolve !== undefined) {
        const resolve = pendingResolve
        pendingResolve = undefined
        requested = false
        resolve()
      } else {
        requested = true
      }
    },
    wait(): Promise<void> {
      if (requested) {
        requested = false
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => {
        pendingResolve = resolve
      })
    }
  }
}

interface PausableBudgetTimer {
  start(): void
  pause(): void
  isExhausted(): boolean
  isTimedOut(): boolean
  dispose(): void
}

type PausableBudgetTimerOptions = {
  readonly timeoutMs: number
  readonly canStart: () => boolean
  readonly onTimeout: () => void
}

/**
 * Pausable execution wall-clock timer: ticks while QuickJS runs bytecode/microtasks
 * and pauses while QuickJS is idle awaiting host RPCs.
 */
function createPausableBudgetTimer(options: PausableBudgetTimerOptions): PausableBudgetTimer {
  let remainingBudgetMs = options.timeoutMs
  let timerRunningSince: number | undefined
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  let disposed = false

  const getRemainingBudgetMs = (): number => {
    if (timerRunningSince === undefined) return remainingBudgetMs
    return remainingBudgetMs - Math.max(0, Date.now() - timerRunningSince)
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
    if (disposed || timedOut || !options.canStart()) return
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
    if (getRemainingBudgetMs() <= 0) {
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
    dispose
  }
}

interface ConsoleCaptureBuffer {
  appendLine(line: string): void
  getOutput(): string
  isTruncated(): boolean
}

function createConsoleCaptureBuffer(
  maxConsoleBytes: number,
  maxFatalConsoleBytes: number,
  onFatalCeiling: (ceilingBytes: number) => void
): ConsoleCaptureBuffer {
  let consoleBytes = 0
  let totalConsoleBytes = 0
  let consoleTruncated = false
  const consoleChunks: string[] = []

  return {
    appendLine(line: string): void {
      const entry = consoleChunks.length > 0 ? `\n${line}` : line
      const entryBytes = Buffer.byteLength(entry, 'utf8')
      totalConsoleBytes += entryBytes
      if (totalConsoleBytes > maxFatalConsoleBytes) {
        consoleTruncated = true
        onFatalCeiling(maxFatalConsoleBytes)
        return
      }
      if (consoleTruncated) return
      if (consoleBytes + entryBytes <= maxConsoleBytes) {
        consoleChunks.push(entry)
        consoleBytes += entryBytes
        return
      }
      const remaining = maxConsoleBytes - consoleBytes
      if (remaining > 0) {
        consoleChunks.push(sliceUtf8Prefix(entry, remaining))
        consoleBytes = maxConsoleBytes
      }
      consoleTruncated = true
    },
    getOutput: () => consoleChunks.join(''),
    isTruncated: () => consoleTruncated
  }
}

export {
  createConsoleCaptureBuffer,
  createPausableBudgetTimer,
  createWakeupLatch,
  type ConsoleCaptureBuffer,
  type PausableBudgetTimer,
  type PausableBudgetTimerOptions,
  type WakeupLatch
}
