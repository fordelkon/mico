import { sliceUtf8Prefix } from './limits'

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

type ConsoleCaptureOptions = {
  readonly maxConsoleBytes: number
  readonly maxFatalConsoleBytes: number
  readonly onFatalCeiling: (ceilingBytes: number) => void
}

interface ConsoleCaptureBuffer {
  appendLine(line: string): void
  getOutput(): string
  isTruncated(): boolean
}

function isConsoleCaptureOptions(
  value: number | ConsoleCaptureOptions
): value is ConsoleCaptureOptions {
  return Object.prototype.toString.call(value) === '[object Object]'
}

function createConsoleCaptureBuffer(options: ConsoleCaptureOptions): ConsoleCaptureBuffer
function createConsoleCaptureBuffer(
  maxConsoleBytes: number,
  maxFatalConsoleBytes: number,
  onFatalCeiling: (ceilingBytes: number) => void
): ConsoleCaptureBuffer
function createConsoleCaptureBuffer(
  maxConsoleBytesOrOptions: number | ConsoleCaptureOptions,
  maxFatalConsoleBytesArg?: number,
  onFatalCeilingArg?: (ceilingBytes: number) => void
): ConsoleCaptureBuffer {
  const maxConsoleBytes = isConsoleCaptureOptions(maxConsoleBytesOrOptions)
    ? maxConsoleBytesOrOptions.maxConsoleBytes
    : maxConsoleBytesOrOptions
  const maxFatalConsoleBytes = isConsoleCaptureOptions(maxConsoleBytesOrOptions)
    ? maxConsoleBytesOrOptions.maxFatalConsoleBytes
    : (maxFatalConsoleBytesArg ?? maxConsoleBytes)
  const onFatalCeiling = isConsoleCaptureOptions(maxConsoleBytesOrOptions)
    ? maxConsoleBytesOrOptions.onFatalCeiling
    : (onFatalCeilingArg ?? (() => undefined))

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
  type ConsoleCaptureBuffer,
  type ConsoleCaptureOptions,
  createConsoleCaptureBuffer,
  createWakeupLatch,
  type WakeupLatch
}
