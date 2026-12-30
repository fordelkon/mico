import { createPausableBudgetTimer } from '@mico/coding-agent/primitives'
import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
  QuickJSRuntime
} from 'quickjs-emscripten'

import {
  createRejectedPromiseHandle,
  extractJsonValue,
  installHostBindings,
  marshalJsonToQuickJs
} from './bridge-bindings'
import { createConsoleCaptureBuffer, createWakeupLatch } from './execution-controls'
import {
  type CodeModeDeterministicConfig,
  type CodeModeErrorKind,
  type CodeModeExecutionLimits,
  type CodeModeExecutionResult,
  type CodeModeHostBridge,
  type CodeModeRpcRequest,
  type CodeModeSandboxExecutor,
  DEFAULT_CODE_MODE_MAX_CONSOLE_BYTES,
  DEFAULT_CODE_MODE_MAX_RPC_CALLS,
  DEFAULT_CODE_MODE_MEMORY_BYTES,
  DEFAULT_CODE_MODE_STACK_BYTES,
  DEFAULT_CODE_MODE_TIMEOUT_MS,
  type FatalHostError,
  JOBS_PER_POLL,
  MAX_CODE_MODE_TIMEOUT_MS,
  type PristineIntrinsics,
  RUNTIME_KIND,
  type SettledOutcome
} from './types'
import {
  capturePristineIntrinsics,
  computeCodeModeRuntimeFingerprint,
  disposePristineIntrinsics,
  extractErrorMessage,
  getRuntimeMemoryUsedBytes,
  installDeterministicPrelude,
  installPrototypeLockdownPrelude,
  isMemoryLimitMessage,
  loadQuickJsModule,
  resolveNormalizedLimits,
  safeDispose,
  yieldToEventLoop
} from './vm-runtime'

/**
 * Embedded QuickJS-WASM Code-Mode runtime.
 *
 * Each invocation creates a brand-new `QuickJSRuntime` + `QuickJSContext` with strict
 * memory, stack, CPU interrupt, bounded microtask polling, prototype lockdown,
 * RPC-count, uncatchable console-output caps, optional deterministic PRNG/clock mode,
 * and pausable wall-clock execution timers during host bridge RPCs.
 */
class QuickJsWasmCodeExecutor implements CodeModeSandboxExecutor {
  readonly runtimeKind = RUNTIME_KIND

  async execute(
    code: string,
    hostBridge: CodeModeHostBridge,
    limits: CodeModeExecutionLimits,
    signal: AbortSignal
  ): Promise<CodeModeExecutionResult> {
    const startedAt = Date.now()
    const normalized = resolveNormalizedLimits(limits)
    const {
      timeoutMs,
      maxMemoryBytes,
      maxStackBytes,
      maxRpcCalls,
      maxConsoleBytes,
      maxFatalConsoleBytes,
      pauseTimeoutDuringRpc,
      deterministic
    } = normalized
    const fingerprint = computeCodeModeRuntimeFingerprint(limits, this.runtimeKind)

    if (signal.aborted) {
      return {
        ok: false,
        error: 'Code execution aborted.',
        errorKind: 'aborted',
        consoleOutput: '',
        consoleTruncated: false,
        rpcCalls: 0,
        durationMs: Date.now() - startedAt,
        fingerprint
      }
    }

    const wasm = await loadQuickJsModule()

    let runtime: QuickJSRuntime | undefined
    let context: QuickJSContext | undefined
    let intrinsics: PristineIntrinsics | undefined
    const pendingDeferreds = new Set<QuickJSDeferredPromise>()
    const deliveries: (() => void)[] = []
    const execAbortController = new AbortController()

    let disposed = false
    let aborted = false
    let memoryLimitExceeded = false
    let fatalHostError: FatalHostError | undefined
    let rpcCalls = 0
    let activeRpcCount = 0
    let rpcLimitHit = false
    let settledOutcome: SettledOutcome | undefined
    let virtualClockMs = deterministic !== undefined ? deterministic.baseEpochMs : undefined

    const wakeup = createWakeupLatch()
    const budgetTimer = createPausableBudgetTimer({
      timeoutMs,
      canStart: () => !disposed && !aborted && fatalHostError === undefined,
      onTimeout: () => {
        execAbortController.abort()
        wakeup.notify()
      }
    })

    const triggerFatalHostError = (error: string, errorKind: CodeModeErrorKind): void => {
      if (fatalHostError === undefined) {
        fatalHostError = { error, errorKind }
        execAbortController.abort()
        wakeup.notify()
      }
    }

    const consoleBuffer = createConsoleCaptureBuffer(
      maxConsoleBytes,
      maxFatalConsoleBytes,
      (ceilingBytes) => {
        triggerFatalHostError(
          `Console output exceeded fatal ceiling (${ceilingBytes} bytes).`,
          'runtime'
        )
      }
    )

    const onCallerAbort = (): void => {
      aborted = true
      execAbortController.abort()
      wakeup.notify()
    }
    signal.addEventListener('abort', onCallerAbort, { once: true })

    const makeErrorResult = (
      error: string,
      errorKind: CodeModeErrorKind
    ): CodeModeExecutionResult => ({
      ok: false,
      error,
      errorKind,
      consoleOutput: consoleBuffer.getOutput(),
      consoleTruncated: consoleBuffer.isTruncated(),
      rpcCalls,
      durationMs: Date.now() - startedAt,
      fingerprint
    })

    const checkTerminalInterruption = (): CodeModeExecutionResult | undefined => {
      if (aborted || signal.aborted) {
        aborted = true
        return makeErrorResult('Code execution aborted.', 'aborted')
      }
      if (fatalHostError !== undefined) {
        return makeErrorResult(fatalHostError.error, fatalHostError.errorKind)
      }
      if (memoryLimitExceeded) {
        return makeErrorResult(
          `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
          'memory_limit'
        )
      }
      if (budgetTimer.isExhausted()) {
        return makeErrorResult(`Code execution timed out after ${timeoutMs}ms.`, 'timeout')
      }
      return undefined
    }

    const classifyRuntimeError = (message: string): CodeModeErrorKind => {
      if (aborted) return 'aborted'
      if (fatalHostError !== undefined) return fatalHostError.errorKind
      if (memoryLimitExceeded) return 'memory_limit'
      if (budgetTimer.isTimedOut()) return 'timeout'
      if (isMemoryLimitMessage(message)) return 'memory_limit'
      if (rpcLimitHit && message.includes('RPC call limit exceeded')) return 'rpc_limit'
      return 'runtime'
    }

    try {
      runtime = wasm.newRuntime()
      runtime.setMemoryLimit(maxMemoryBytes)
      runtime.setMaxStackSize(maxStackBytes)

      context = runtime.newContext()
      const vm = context
      const vmRuntime = runtime
      const vmIntrinsics = capturePristineIntrinsics(vm)
      intrinsics = vmIntrinsics

      const checkMemoryLimitExceeded = (): boolean => {
        if (memoryLimitExceeded) return true
        if (getRuntimeMemoryUsedBytes(vmRuntime, vm) > maxMemoryBytes) {
          memoryLimitExceeded = true
          return true
        }
        return false
      }

      vmRuntime.setInterruptHandler(() => {
        if (signal.aborted || aborted) {
          aborted = true
          return true
        }
        if (fatalHostError !== undefined) return true
        if (budgetTimer.isExhausted()) return true
        if (checkMemoryLimitExceeded()) return true
        return false
      })

      const dispatchRpc = (request: CodeModeRpcRequest): QuickJSHandle => {
        if (rpcCalls >= maxRpcCalls) {
          rpcLimitHit = true
          return createRejectedPromiseHandle(
            vm,
            `RPC call limit exceeded (maximum ${maxRpcCalls} host calls per invocation).`
          )
        }
        rpcCalls += 1
        activeRpcCount += 1
        const deferred = vm.newPromise()
        pendingDeferreds.add(deferred)

        const deliver = (settle: () => void): void => {
          if (disposed || !deferred.alive) return
          const apply = (): void => {
            if (virtualClockMs !== undefined) virtualClockMs += 1
            settle()
            activeRpcCount -= 1
            pendingDeferreds.delete(deferred)
          }
          if (deterministic === undefined) apply()
          else deliveries.push(apply)
          wakeup.notify()
        }

        void hostBridge.invoke(request, execAbortController.signal).then(
          (response) =>
            deliver(() => {
              const marshaled = marshalJsonToQuickJs(vm, vmIntrinsics, response)
              try {
                if (marshaled.ok) {
                  deferred.resolve(marshaled.handle)
                  marshaled.handle.dispose()
                } else {
                  const errHandle = vm.newError(marshaled.error)
                  deferred.reject(errHandle)
                  errHandle.dispose()
                }
              } catch {
                triggerFatalHostError(
                  'QuickJS memory limit exceeded while delivering host RPC response.',
                  'memory_limit'
                )
              }
            }),
          (err) =>
            deliver(() => {
              const message = err instanceof Error ? err.message : 'Host RPC call failed.'
              try {
                const errHandle = vm.newError(message)
                deferred.reject(errHandle)
                errHandle.dispose()
              } catch {
                triggerFatalHostError(message, 'runtime')
              }
            })
        )

        return deferred.handle
      }

      installHostBindings(vm, vmIntrinsics, {
        isFatal: () => fatalHostError !== undefined,
        onConsoleLine: (line) => consoleBuffer.appendLine(line),
        dispatchRpc
      })

      budgetTimer.start()

      // Deterministic PRNG/clock prelude runs before prototype lockdown so replaced
      // `Math.random` and `Date` intrinsics are also frozen by lockdown.
      if (deterministic !== undefined) {
        const detError = installDeterministicPrelude(
          vm,
          deterministic.seed,
          () => virtualClockMs ?? deterministic.baseEpochMs
        )
        if (detError !== null) {
          return makeErrorResult(detError, 'runtime')
        }
      }

      const lockdownError = installPrototypeLockdownPrelude(vm)
      if (lockdownError !== null) {
        return makeErrorResult(lockdownError, 'runtime')
      }

      // Wrap script in a strict async IIFE so top-level `await` and `return` work cleanly.
      const wrappedSource = `(async () => {\n"use strict";\n${code}\n})()`
      const evalResult = vm.evalCode(wrappedSource, 'code-program.js', { type: 'global' })
      if (evalResult.error) {
        const msg = extractErrorMessage(vm, evalResult.error)
        evalResult.error.dispose()
        const interrupted = checkTerminalInterruption()
        if (interrupted !== undefined) return interrupted
        return makeErrorResult(msg, classifyRuntimeError(msg))
      }

      const postEvalInterrupted = checkTerminalInterruption()
      if (postEvalInterrupted !== undefined) {
        safeDispose(evalResult.value)
        return postEvalInterrupted
      }

      if (checkMemoryLimitExceeded()) {
        safeDispose(evalResult.value)
        return makeErrorResult(
          `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
          'memory_limit'
        )
      }

      const promiseHandle = evalResult.value
      const onResolve = vm.newFunction('__codeModeResolve', (valHandle) => {
        const extracted = extractJsonValue(vm, vmIntrinsics, valHandle)
        if (extracted.ok) {
          settledOutcome = { ok: true, value: extracted.value }
        } else {
          settledOutcome = { ok: false, error: extracted.error, errorKind: 'runtime' }
        }
        wakeup.notify()
      })
      const onReject = vm.newFunction('__codeModeReject', (errHandle) => {
        const message = extractErrorMessage(vm, errHandle)
        settledOutcome = {
          ok: false,
          error: message,
          errorKind: classifyRuntimeError(message)
        }
        wakeup.notify()
      })

      const thenResult = vm.callFunction(
        vmIntrinsics.promiseThenFn,
        promiseHandle,
        onResolve,
        onReject
      )
      onResolve.dispose()
      onReject.dispose()
      promiseHandle.dispose()

      if (thenResult.error) {
        const msg = extractErrorMessage(vm, thenResult.error)
        thenResult.error.dispose()
        const interrupted = checkTerminalInterruption()
        if (interrupted !== undefined) return interrupted
        return makeErrorResult(msg, classifyRuntimeError(msg))
      }
      thenResult.value.dispose()

      const drainMicrotasks = async (): Promise<string | null> => {
        while (
          !disposed &&
          !budgetTimer.isTimedOut() &&
          !aborted &&
          fatalHostError === undefined &&
          !memoryLimitExceeded &&
          runtime !== undefined
        ) {
          if (signal.aborted) {
            aborted = true
            return null
          }
          if (budgetTimer.isExhausted() || checkMemoryLimitExceeded()) {
            return null
          }
          const jobResult = runtime.executePendingJobs(JOBS_PER_POLL)
          if (jobResult.error) {
            const msg = extractErrorMessage(vm, jobResult.error)
            jobResult.error.dispose()
            return msg
          }
          if (
            settledOutcome !== undefined ||
            aborted ||
            budgetTimer.isTimedOut() ||
            fatalHostError !== undefined ||
            memoryLimitExceeded
          ) {
            return null
          }
          if (jobResult.value === 0 || !runtime.hasPendingJob()) {
            return null
          }
          // Yield to the host event loop between bounded microtask chunks so microtask
          // infinite loops (`while (true) await null`) cannot starve timers or aborts.
          await yieldToEventLoop()
        }
        return null
      }

      const isStalled = (): boolean =>
        settledOutcome === undefined &&
        activeRpcCount === 0 &&
        pendingDeferreds.size === 0 &&
        runtime !== undefined &&
        !runtime.hasPendingJob()

      while (settledOutcome === undefined) {
        const interrupted = checkTerminalInterruption()
        if (interrupted !== undefined) return interrupted

        // A replayed result must run its promise chain before the next one advances the clock.
        if (deliveries.length > 0 && !runtime.hasPendingJob()) deliveries.shift()?.()
        const jobError = await drainMicrotasks()
        if (jobError !== null) {
          const postJobInterrupted = checkTerminalInterruption()
          if (postJobInterrupted !== undefined) return postJobInterrupted
          return makeErrorResult(jobError, classifyRuntimeError(jobError))
        }

        const afterDrainInterrupted = checkTerminalInterruption()
        if (afterDrainInterrupted !== undefined) return afterDrainInterrupted
        if (checkMemoryLimitExceeded()) {
          return makeErrorResult(
            `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
            'memory_limit'
          )
        }
        if (settledOutcome !== undefined) break
        if (deliveries.length > 0) continue

        if (isStalled()) {
          return makeErrorResult(
            'Script stalled with unresolved Promise and no pending RPCs.',
            'runtime'
          )
        }

        // Pause the execution wall-clock timer strictly while QuickJS is idle awaiting
        // in-flight host RPCs so human approval or slow I/O never burns execution budget.
        const pausedForRpc = pauseTimeoutDuringRpc && activeRpcCount > 0
        if (pausedForRpc) {
          budgetTimer.pause()
        }
        await wakeup.wait()
        if (pausedForRpc) {
          budgetTimer.start()
        }
      }

      const finalInterrupted = checkTerminalInterruption()
      if (finalInterrupted !== undefined) return finalInterrupted

      if (settledOutcome.ok) {
        if (checkMemoryLimitExceeded()) {
          return makeErrorResult(
            `Code execution exceeded memory limit (${maxMemoryBytes} bytes).`,
            'memory_limit'
          )
        }
        const successResult: CodeModeExecutionResult = {
          ok: true,
          consoleOutput: consoleBuffer.getOutput(),
          consoleTruncated: consoleBuffer.isTruncated(),
          rpcCalls,
          durationMs: Date.now() - startedAt,
          fingerprint
        }
        if (settledOutcome.value !== undefined) {
          return { ...successResult, value: settledOutcome.value }
        }
        return successResult
      }

      return makeErrorResult(settledOutcome.error, settledOutcome.errorKind)
    } finally {
      budgetTimer.dispose()
      signal.removeEventListener('abort', onCallerAbort)
      disposed = true
      execAbortController.abort()
      for (const deferred of pendingDeferreds) {
        if (deferred.alive) deferred.dispose()
      }
      pendingDeferreds.clear()
      disposePristineIntrinsics(intrinsics)
      if (context !== undefined && context.alive) context.dispose()
      if (runtime !== undefined && runtime.alive) runtime.dispose()
    }
  }
}

export {
  type CodeModeDeterministicConfig,
  type CodeModeErrorKind,
  type CodeModeExecutionLimits,
  type CodeModeExecutionResult,
  type CodeModeHostBridge,
  type CodeModeRpcRequest,
  type CodeModeSandboxExecutor,
  computeCodeModeRuntimeFingerprint,
  DEFAULT_CODE_MODE_MAX_CONSOLE_BYTES,
  DEFAULT_CODE_MODE_MAX_RPC_CALLS,
  DEFAULT_CODE_MODE_MEMORY_BYTES,
  DEFAULT_CODE_MODE_STACK_BYTES,
  DEFAULT_CODE_MODE_TIMEOUT_MS,
  JOBS_PER_POLL,
  MAX_CODE_MODE_TIMEOUT_MS,
  QuickJsWasmCodeExecutor
}
