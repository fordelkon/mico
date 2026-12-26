import {
  createPausableBudgetTimer,
  type PausableBudgetTimer,
  type PausableBudgetTimerOptions
} from '../../policy/pausable-clock'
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
