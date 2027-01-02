import type { JsonValue } from '@mico/ai-providers'
import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
  QuickJSRuntime
} from 'quickjs-emscripten'

import { createConsoleCaptureBuffer, type WakeupLatch } from '../contracts/controls'
import {
  type CodeModeDeterministicConfig,
  type CodeModeErrorKind,
  type CodeModeExecutionResult,
  isMemoryLimitMessage,
  JOBS_PER_POLL,
  makeExecutionErrorResult,
  type NormalizedCodeModeLimits,
  yieldToEventLoop
} from '../contracts/limits'
import type { CodeModeSdkBindingManifest, CodeModeWorkerManifest } from '../contracts/manifest'
import type { CodeModeUnifiedRpcRequest } from '../contracts/rpc'

import {
  createRejectedPromise,
  extractJsonFromQuickJs,
  marshalJsonStringToQuickJs,
  marshalJsonToQuickJs
} from './marshal'
import {
  capturePristineIntrinsics,
  disposePristineIntrinsics,
  extractQuickJsErrorMessage,
  type FatalHostError,
  getRuntimeMemoryUsedBytes,
  installDeterministicPrelude,
  installPrototypeLockdownPrelude,
  loadQuickJsModule,
  type PristineIntrinsics,
  safeDispose
} from './quickjs'
import { installSdkBindings } from './sdk-bindings'

type RealmRpcSettlement =
  | { readonly ok: true; readonly kind: 'value'; readonly value: JsonValue }
  | { readonly ok: true; readonly kind: 'json'; readonly valueJson: string }
  | { readonly ok: false; readonly error: string }

type QueuedRpcSettlement = {
  readonly rpcId: number
  readonly settlement: RealmRpcSettlement
}

type SettledOutcome =
  | { readonly ok: true; readonly value?: JsonValue }
  | { readonly ok: false; readonly error: string; readonly errorKind: CodeModeErrorKind }

type QuickJsRealmRunOptions = {
  readonly code: string
  readonly manifest: CodeModeSdkBindingManifest | CodeModeWorkerManifest
  readonly limits: NormalizedCodeModeLimits
  readonly deterministic?: CodeModeDeterministicConfig
  readonly fingerprint: string
  readonly startedAt: number
  readonly wakeup: WakeupLatch
  readonly dispatchRpc: (
    rpcId: number,
    request: CodeModeUnifiedRpcRequest,
    settle: (settlement: RealmRpcSettlement) => void
  ) => void
  readonly readExternalInterrupt?: () => number
  readonly describeExternalInterrupt?: (
    code: number
  ) => { readonly errorKind: CodeModeErrorKind; readonly error: string } | undefined
  readonly onRealmReady?: () => void
  readonly onMemoryLimitExceeded?: () => void
  readonly onFatalConsoleLimit?: (ceilingBytes: number) => void
  readonly onFatalHostError?: () => void
  readonly onConsoleLine?: (
    stream: 'stdout' | 'stderr',
    line: string,
    truncatedAfter: boolean
  ) => void
  readonly onBeforeRpcDispatch?: () => void
  readonly onBeforeIdleWait?: (activeRpcCount: number) => void
  readonly onAfterIdleWait?: (activeRpcCount: number) => void
  readonly onBeforeResult?: () => void
  readonly filename?: string
}

/**
 * Executes a single isolated QuickJS-WASM realm with fresh runtime/context,
 * pristine intrinsic capture, guarded manifest SDK bindings, optional deterministic
 * PRNG/clock prelude, prototype lockdown, bounded microtask draining, explicit memory
 * accounting, and deterministic teardown.
 */
async function runQuickJsRealm(options: QuickJsRealmRunOptions): Promise<CodeModeExecutionResult> {
  const {
    code,
    manifest,
    limits,
    fingerprint,
    startedAt,
    wakeup,
    dispatchRpc,
    readExternalInterrupt,
    describeExternalInterrupt,
    onRealmReady,
    onMemoryLimitExceeded,
    onFatalConsoleLimit,
    onFatalHostError,
    onConsoleLine,
    onBeforeRpcDispatch,
    onBeforeIdleWait,
    onAfterIdleWait,
    onBeforeResult,
    filename = 'code-mode.js'
  } = options
  const deterministic = options.deterministic ?? limits.deterministic
  const { maxMemoryBytes, maxStackBytes, maxRpcCalls, maxConsoleBytes, maxFatalConsoleBytes } =
    limits

  const readInterrupt = (): number => readExternalInterrupt?.() ?? 0

  const pendingRpcs = new Map<number, QuickJSDeferredPromise>()
  const settlementQueue: QueuedRpcSettlement[] = []

  let runtime: QuickJSRuntime | undefined
  let context: QuickJSContext | undefined
  let intrinsics: PristineIntrinsics | undefined

  let disposed = false
  let memoryLimitExceeded = false
  let fatalHostError: FatalHostError | undefined
  let rpcCalls = 0
  let nextRpcId = 1
  let activeRpcCount = 0
  let rpcLimitHit = false
  let settledOutcome: SettledOutcome | undefined
  let virtualClockMs = deterministic !== undefined ? deterministic.baseEpochMs : undefined

  const triggerFatalHostError = (error: string, errorKind: CodeModeErrorKind): void => {
    if (fatalHostError === undefined) {
      fatalHostError = { error, errorKind }
      onFatalHostError?.()
      wakeup.notify()
    }
  }

  const consoleBuffer = createConsoleCaptureBuffer({
    maxConsoleBytes,
    maxFatalConsoleBytes,
    onFatalCeiling: (ceilingBytes) => {
      onFatalConsoleLimit?.(ceilingBytes)
      triggerFatalHostError(
        `Console output exceeded fatal ceiling (${ceilingBytes} bytes).`,
        'runtime'
      )
    }
  })

  const makeErrorResult = (
    error: string,
    errorKind: CodeModeErrorKind
  ): CodeModeExecutionResult => {
    onBeforeResult?.()
    return makeExecutionErrorResult({
      error,
      errorKind,
      consoleOutput: consoleBuffer.getOutput(),
      consoleTruncated: consoleBuffer.isTruncated(),
      rpcCalls,
      durationMs: Date.now() - startedAt,
      fingerprint
    })
  }

  const checkTerminalInterruption = (): CodeModeExecutionResult | undefined => {
    const interrupt = readInterrupt()
    if (interrupt !== 0) {
      const described = describeExternalInterrupt?.(interrupt)
      if (described !== undefined) {
        return makeErrorResult(described.error, described.errorKind)
      }
      return makeErrorResult('Code execution interrupted.', 'aborted')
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
    return undefined
  }

  const classifyRuntimeError = (message: string): CodeModeErrorKind => {
    const interrupt = readInterrupt()
    if (interrupt !== 0) {
      return describeExternalInterrupt?.(interrupt)?.errorKind ?? 'aborted'
    }
    if (fatalHostError !== undefined) return fatalHostError.errorKind
    if (memoryLimitExceeded) return 'memory_limit'
    if (isMemoryLimitMessage(message)) return 'memory_limit'
    if (rpcLimitHit && message.includes('RPC call limit exceeded')) return 'rpc_limit'
    return 'runtime'
  }

  const preStartInterrupted = checkTerminalInterruption()
  if (preStartInterrupted !== undefined) {
    return preStartInterrupted
  }

  const wasm = await loadQuickJsModule()

  try {
    const postLoadInterrupted = checkTerminalInterruption()
    if (postLoadInterrupted !== undefined) {
      return postLoadInterrupted
    }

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
        onMemoryLimitExceeded?.()
        return true
      }
      return false
    }

    // Lock-free interrupt check breaks synchronous busy loops without host IPC.
    vmRuntime.setInterruptHandler(() => {
      if (readInterrupt() !== 0) return true
      if (fatalHostError !== undefined) return true
      if (checkMemoryLimitExceeded()) return true
      return false
    })

    const handleBindingRpc = (request: CodeModeUnifiedRpcRequest): QuickJSHandle => {
      onBeforeRpcDispatch?.()
      if (rpcCalls >= maxRpcCalls) {
        rpcLimitHit = true
        return createRejectedPromise(
          vm,
          `RPC call limit exceeded (maximum ${maxRpcCalls} host calls per invocation).`
        )
      }
      rpcCalls += 1
      activeRpcCount += 1
      const rpcId = nextRpcId
      nextRpcId += 1
      const deferred = vm.newPromise()
      pendingRpcs.set(rpcId, deferred)

      let settled = false
      const settle = (settlement: RealmRpcSettlement): void => {
        if (disposed || settled) return
        settled = true
        settlementQueue.push({ rpcId, settlement })
        wakeup.notify()
      }

      dispatchRpc(rpcId, request, settle)
      return deferred.handle
    }

    installSdkBindings(vm, vmIntrinsics, manifest, {
      isFatal: () => fatalHostError !== undefined || readInterrupt() !== 0,
      onConsoleLine: (stream, line) => {
        consoleBuffer.appendLine(line)
        if (fatalHostError === undefined && readInterrupt() === 0) {
          onConsoleLine?.(stream, line, consoleBuffer.isTruncated())
        }
      },
      dispatchRpc: handleBindingRpc
    })

    onRealmReady?.()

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
    const evalResult = vm.evalCode(wrappedSource, filename, { type: 'global' })
    if (evalResult.error) {
      const msg = extractQuickJsErrorMessage(vm, evalResult.error)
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
      const extracted = extractJsonFromQuickJs(vm, vmIntrinsics, valHandle)
      if (extracted.ok) {
        settledOutcome = { ok: true, value: extracted.value }
      } else {
        settledOutcome = { ok: false, error: extracted.error, errorKind: 'runtime' }
      }
      wakeup.notify()
    })
    const onReject = vm.newFunction('__codeModeReject', (errHandle) => {
      const message = extractQuickJsErrorMessage(vm, errHandle)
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
      const msg = extractQuickJsErrorMessage(vm, thenResult.error)
      thenResult.error.dispose()
      const interrupted = checkTerminalInterruption()
      if (interrupted !== undefined) return interrupted
      return makeErrorResult(msg, classifyRuntimeError(msg))
    }
    thenResult.value.dispose()

    const flushSettlementQueue = (): void => {
      while (settlementQueue.length > 0 && !disposed) {
        const next = settlementQueue.shift()
        if (next === undefined) break
        const deferred = pendingRpcs.get(next.rpcId)
        if (deferred === undefined) continue
        pendingRpcs.delete(next.rpcId)
        activeRpcCount = Math.max(0, activeRpcCount - 1)
        if (!deferred.alive) continue
        if (virtualClockMs !== undefined) {
          virtualClockMs += 1
        }
        if (next.settlement.ok) {
          const marshaled =
            next.settlement.kind === 'json'
              ? marshalJsonStringToQuickJs(vm, vmIntrinsics, next.settlement.valueJson)
              : marshalJsonToQuickJs(vm, vmIntrinsics, next.settlement.value)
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
        } else {
          try {
            const errHandle = vm.newError(next.settlement.error)
            deferred.reject(errHandle)
            errHandle.dispose()
          } catch {
            triggerFatalHostError(next.settlement.error, 'runtime')
          }
        }
        // Drain the promise chain of one recorded result before delivering its successor.
        if (deterministic !== undefined) return
      }
    }

    const drainMicrotasks = async (): Promise<string | null> => {
      while (
        !disposed &&
        readInterrupt() === 0 &&
        fatalHostError === undefined &&
        !memoryLimitExceeded &&
        runtime !== undefined
      ) {
        if (deterministic === undefined || !runtime.hasPendingJob()) {
          flushSettlementQueue()
        }
        if (readInterrupt() !== 0 || checkMemoryLimitExceeded()) {
          return null
        }
        const jobResult = runtime.executePendingJobs(JOBS_PER_POLL)
        if (jobResult.error) {
          const msg = extractQuickJsErrorMessage(vm, jobResult.error)
          jobResult.error.dispose()
          return msg
        }
        if (
          settledOutcome !== undefined ||
          readInterrupt() !== 0 ||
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
      pendingRpcs.size === 0 &&
      settlementQueue.length === 0 &&
      runtime !== undefined &&
      !runtime.hasPendingJob()

    while (settledOutcome === undefined) {
      const interrupted = checkTerminalInterruption()
      if (interrupted !== undefined) return interrupted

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
      if (settlementQueue.length > 0) continue

      if (isStalled()) {
        return makeErrorResult(
          'Script stalled with unresolved Promise and no pending RPCs.',
          'runtime'
        )
      }

      const waitRpcCount = activeRpcCount
      onBeforeIdleWait?.(waitRpcCount)
      try {
        await wakeup.wait()
      } finally {
        onAfterIdleWait?.(waitRpcCount)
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
      onBeforeResult?.()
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
    disposed = true
    for (const deferred of pendingRpcs.values()) {
      if (deferred.alive) deferred.dispose()
    }
    pendingRpcs.clear()
    settlementQueue.length = 0
    disposePristineIntrinsics(intrinsics)
    if (context !== undefined && context.alive) context.dispose()
    if (runtime !== undefined && runtime.alive) runtime.dispose()
  }
}

export { loadQuickJsModule, type QuickJsRealmRunOptions, type RealmRpcSettlement, runQuickJsRealm }
