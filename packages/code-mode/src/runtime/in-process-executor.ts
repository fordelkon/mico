import { createWakeupLatch } from '../contracts/controls'
import {
  type CodeModeExecutionLimits,
  type CodeModeExecutionResult,
  type CodeModeHostBridge,
  type CodeModeSandboxExecutor,
  extractErrorMessage,
  makeExecutionErrorResult,
  resolveNormalizedLimits
} from '../contracts/limits'
import {
  type CodeModeSdkBindingManifest,
  type CodeModeWorkerManifest,
  EMPTY_SDK_MANIFEST
} from '../contracts/manifest'
import { computeCodeModeRuntimeFingerprint } from '../contracts/preludes'
import { createPausableBudgetTimer } from '../timing/pausable-clock'

import { runQuickJsRealm } from './realm-runner'

const IN_PROCESS_INTERRUPT_ABORT = 1
const IN_PROCESS_INTERRUPT_TIMEOUT = 2

type InProcessQuickJsExecutorOptions = {
  readonly manifest?: CodeModeSdkBindingManifest | CodeModeWorkerManifest
}

/**
 * In-process QuickJS-WASM sandbox executor backed by `runQuickJsRealm`.
 * Intended for unit tests and deterministic replay verification without spawning worker threads.
 */
class InProcessQuickJsExecutor implements CodeModeSandboxExecutor {
  readonly runtimeKind = 'quickjs-wasm-in-process'
  readonly #manifest: CodeModeSdkBindingManifest | CodeModeWorkerManifest

  constructor(options: InProcessQuickJsExecutorOptions = {}) {
    this.#manifest = options.manifest ?? EMPTY_SDK_MANIFEST
  }

  async execute(
    code: string,
    hostBridge: CodeModeHostBridge,
    limits: CodeModeExecutionLimits,
    signal: AbortSignal
  ): Promise<CodeModeExecutionResult> {
    const startedAt = Date.now()
    const normalized = resolveNormalizedLimits(limits)
    const fingerprint = computeCodeModeRuntimeFingerprint(limits, this.runtimeKind)

    if (signal.aborted) {
      return makeExecutionErrorResult({
        error: 'Code execution aborted.',
        errorKind: 'aborted',
        durationMs: Date.now() - startedAt,
        fingerprint
      })
    }

    const wakeup = createWakeupLatch()
    const execAbortController = new AbortController()
    let aborted = false
    let disposed = false
    let fatalError = false
    let pausedForRpc = false

    const budgetTimer = createPausableBudgetTimer({
      timeoutMs: normalized.timeoutMs,
      canStart: () => !disposed && !aborted && !fatalError,
      onTimeout: () => {
        execAbortController.abort()
        wakeup.notify()
      }
    })

    const onCallerAbort = (): void => {
      aborted = true
      execAbortController.abort()
      wakeup.notify()
    }
    signal.addEventListener('abort', onCallerAbort, { once: true })

    try {
      return await runQuickJsRealm({
        code,
        manifest: limits.sdkManifest ?? this.#manifest,
        limits: normalized,
        fingerprint,
        startedAt,
        wakeup,
        filename: 'code-program.js',
        onRealmReady: () => {
          budgetTimer.start()
        },
        onMemoryLimitExceeded: () => {
          fatalError = true
          budgetTimer.pause()
        },
        onFatalHostError: () => {
          fatalError = true
          budgetTimer.pause()
          execAbortController.abort()
        },
        readExternalInterrupt: () => {
          if (signal.aborted || aborted) {
            aborted = true
            return IN_PROCESS_INTERRUPT_ABORT
          }
          if (budgetTimer.isExhausted()) {
            return IN_PROCESS_INTERRUPT_TIMEOUT
          }
          return 0
        },
        describeExternalInterrupt: (codeNum) => {
          if (codeNum === IN_PROCESS_INTERRUPT_ABORT) {
            return { error: 'Code execution aborted.', errorKind: 'aborted' }
          }
          if (codeNum === IN_PROCESS_INTERRUPT_TIMEOUT) {
            return {
              error: `Code execution timed out after ${normalized.timeoutMs}ms.`,
              errorKind: 'timeout'
            }
          }
          return undefined
        },
        onBeforeIdleWait: (activeRpcCount) => {
          if (normalized.pauseTimeoutDuringRpc && activeRpcCount > 0) {
            pausedForRpc = true
            budgetTimer.pause()
          }
        },
        onAfterIdleWait: () => {
          if (pausedForRpc) {
            pausedForRpc = false
            budgetTimer.start()
          }
        },
        dispatchRpc: (_rpcId, request, settle) => {
          void hostBridge.invoke(request, execAbortController.signal).then(
            (value) => settle({ ok: true, kind: 'value', value }),
            (error) =>
              settle({
                ok: false,
                error: extractErrorMessage(error, 'Host RPC call failed.')
              })
          )
        }
      })
    } finally {
      disposed = true
      budgetTimer.dispose()
      signal.removeEventListener('abort', onCallerAbort)
      execAbortController.abort()
    }
  }
}

export { InProcessQuickJsExecutor, type InProcessQuickJsExecutorOptions }
