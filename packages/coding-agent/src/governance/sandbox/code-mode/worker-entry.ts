import { isMainThread, MessagePort, parentPort, workerData } from 'node:worker_threads'
import type { JsonValue } from '@mico/ai-providers'
import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
  QuickJSRuntime
} from 'quickjs-emscripten'

import {
  createRejectedPromiseHandle,
  extractJsonValue,
  installSdkBindings,
  marshalJsonStringToQuickJs,
  marshalJsonToQuickJs
} from './bridge-bindings'
import { createConsoleCaptureBuffer, createWakeupLatch } from './execution-controls'
import {
  JOBS_PER_POLL,
  type CodeModeErrorKind,
  type CodeModeExecutionResult,
  type CodeModeUnifiedRpcRequest,
  type FatalHostError,
  type NormalizedCodeModeLimits,
  type PristineIntrinsics,
  type SettledOutcome
} from './types'
import {
  capturePristineIntrinsics,
  disposePristineIntrinsics,
  extractErrorMessage,
  getRuntimeMemoryUsedBytes,
  installDeterministicPrelude,
  installPrototypeLockdownPrelude,
  isMemoryLimitMessage,
  loadQuickJsModule,
  safeDispose,
  yieldToEventLoop
} from './vm-runtime'
import {
  describeInterruptReason,
  HostToWorkerMessageSchema,
  INTERRUPT_CONSOLE_LIMIT,
  INTERRUPT_MEMORY_LIMIT,
  INTERRUPT_NONE,
  readWorkerInterrupt,
  setWorkerPausedInRpc,
  signalWorkerInterrupt,
  type CodeModeConsoleLineEntry,
  type CodeModeWorkerData,
  type CodeModeWorkerManifest,
  type HostToWorkerMessage,
  type PoolHostToWorkerMessage,
  type PoolWorkerToHostMessage,
  type WorkerToHostMessage
} from './worker-protocol'

const CONSOLE_BATCH_MAX_BYTES = 4 * 1024
const CONSOLE_BATCH_MAX_LINES = 64

type PendingRpcSettlement =
  | {
      readonly ok: true
      readonly callId: number
      readonly kind: 'value'
      readonly value: JsonValue
    }
  | {
      readonly ok: true
      readonly callId: number
      readonly kind: 'json'
      readonly valueJson: string
    }
  | { readonly ok: false; readonly callId: number; readonly error: string }

function extractWorkerInitData(): CodeModeWorkerData | undefined {
  if (workerData === null || workerData === undefined) return undefined
  if (Object.prototype.toString.call(workerData) !== '[object Object]') return undefined
  const controlBuffer = Object.getOwnPropertyDescriptor(workerData, 'controlBuffer')?.value
  const rpcPort = Object.getOwnPropertyDescriptor(workerData, 'rpcPort')?.value
  if (!(controlBuffer instanceof SharedArrayBuffer)) return undefined
  if (!(rpcPort instanceof MessagePort)) return undefined
  return { controlBuffer, rpcPort }
}

function isPooledWorkerInitData(): boolean {
  if (workerData === null || workerData === undefined) return false
  if (Object.prototype.toString.call(workerData) !== '[object Object]') return false
  return Object.getOwnPropertyDescriptor(workerData, 'pooled')?.value === true
}

function parsePoolHostMessage(raw: PoolHostToWorkerMessage): PoolHostToWorkerMessage | undefined {
  if (raw === null || raw === undefined) return undefined
  if (Object.prototype.toString.call(raw) !== '[object Object]') return undefined
  const msgType = Object.getOwnPropertyDescriptor(raw, 'type')?.value
  if (msgType === 'shutdown') return { type: 'shutdown' }
  if (msgType !== 'lease') return undefined
  const leaseId = Object.getOwnPropertyDescriptor(raw, 'leaseId')?.value
  const controlBuffer = Object.getOwnPropertyDescriptor(raw, 'controlBuffer')?.value
  const rpcPort = Object.getOwnPropertyDescriptor(raw, 'rpcPort')?.value
  if (Object.prototype.toString.call(leaseId) !== '[object String]') return undefined
  if (!(controlBuffer instanceof SharedArrayBuffer)) return undefined
  if (!(rpcPort instanceof MessagePort)) return undefined
  return { type: 'lease', leaseId: String(leaseId), controlBuffer, rpcPort }
}

function postToHost(rpcPort: MessagePort, message: WorkerToHostMessage): void {
  rpcPort.postMessage(message)
}

function postPoolToHost(port: MessagePort, message: PoolWorkerToHostMessage): void {
  port.postMessage(message)
}

async function runQuickJsInWorker(
  rpcPort: MessagePort,
  ctrl: Int32Array,
  code: string,
  manifest: CodeModeWorkerManifest,
  limits: NormalizedCodeModeLimits,
  fingerprint: string,
  rpcInbox: PendingRpcSettlement[],
  wakeup: ReturnType<typeof createWakeupLatch>
): Promise<CodeModeExecutionResult> {
  const startedAt = Date.now()
  const {
    maxMemoryBytes,
    maxStackBytes,
    maxRpcCalls,
    maxConsoleBytes,
    maxFatalConsoleBytes,
    deterministic
  } = limits

  const wasm = await loadQuickJsModule()

  let runtime: QuickJSRuntime | undefined
  let context: QuickJSContext | undefined
  let intrinsics: PristineIntrinsics | undefined
  const pendingRpcs = new Map<number, QuickJSDeferredPromise>()

  let disposed = false
  let memoryLimitExceeded = false
  let fatalHostError: FatalHostError | undefined
  let rpcCalls = 0
  let nextCallId = 1
  let activeRpcCount = 0
  let rpcLimitHit = false
  let settledOutcome: SettledOutcome | undefined
  let virtualClockMs = deterministic !== undefined ? deterministic.baseEpochMs : undefined

  const pendingConsoleEntries: CodeModeConsoleLineEntry[] = []
  let pendingConsoleBytes = 0

  const flushConsoleBatch = (): void => {
    if (pendingConsoleEntries.length === 0) return
    const entries = pendingConsoleEntries.splice(0)
    pendingConsoleBytes = 0
    if (entries.length === 1) {
      postToHost(rpcPort, {
        type: 'console',
        stream: entries[0].stream,
        line: entries[0].line
      })
    } else {
      postToHost(rpcPort, { type: 'console_batch', entries })
    }
  }

  const enqueueConsoleLine = (stream: 'stdout' | 'stderr', line: string): void => {
    pendingConsoleEntries.push({ stream, line })
    pendingConsoleBytes += Buffer.byteLength(line, 'utf8')
    if (
      pendingConsoleBytes >= CONSOLE_BATCH_MAX_BYTES ||
      pendingConsoleEntries.length >= CONSOLE_BATCH_MAX_LINES
    ) {
      flushConsoleBatch()
    }
  }

  const triggerFatalHostError = (error: string, errorKind: CodeModeErrorKind): void => {
    if (fatalHostError === undefined) {
      fatalHostError = { error, errorKind }
      wakeup.notify()
    }
  }

  const consoleBuffer = createConsoleCaptureBuffer(
    maxConsoleBytes,
    maxFatalConsoleBytes,
    (ceilingBytes) => {
      signalWorkerInterrupt(ctrl, INTERRUPT_CONSOLE_LIMIT)
      triggerFatalHostError(
        `Console output exceeded fatal ceiling (${ceilingBytes} bytes).`,
        'runtime'
      )
    }
  )

  const makeErrorResult = (
    error: string,
    errorKind: CodeModeErrorKind
  ): CodeModeExecutionResult => {
    flushConsoleBatch()
    return {
      ok: false,
      error,
      errorKind,
      consoleOutput: consoleBuffer.getOutput(),
      consoleTruncated: consoleBuffer.isTruncated(),
      rpcCalls,
      durationMs: Date.now() - startedAt,
      fingerprint
    }
  }

  const checkTerminalInterruption = (): CodeModeExecutionResult | undefined => {
    const interrupt = readWorkerInterrupt(ctrl)
    if (interrupt !== INTERRUPT_NONE) {
      const described = describeInterruptReason(interrupt, limits)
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
    const interrupt = readWorkerInterrupt(ctrl)
    if (interrupt !== INTERRUPT_NONE) {
      return describeInterruptReason(interrupt, limits)?.errorKind ?? 'aborted'
    }
    if (fatalHostError !== undefined) return fatalHostError.errorKind
    if (memoryLimitExceeded) return 'memory_limit'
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
        signalWorkerInterrupt(ctrl, INTERRUPT_MEMORY_LIMIT)
        return true
      }
      return false
    }

    // Lock-free atomic read lets the main thread break synchronous busy loops without IPC.
    vmRuntime.setInterruptHandler(() => {
      if (readWorkerInterrupt(ctrl) !== INTERRUPT_NONE) return true
      if (fatalHostError !== undefined) return true
      if (checkMemoryLimitExceeded()) return true
      return false
    })

    const dispatchRpc = (request: CodeModeUnifiedRpcRequest): QuickJSHandle => {
      flushConsoleBatch()
      if (rpcCalls >= maxRpcCalls) {
        rpcLimitHit = true
        return createRejectedPromiseHandle(
          vm,
          `RPC call limit exceeded (maximum ${maxRpcCalls} host calls per invocation).`
        )
      }
      rpcCalls += 1
      activeRpcCount += 1
      const callId = nextCallId
      nextCallId += 1
      const deferred = vm.newPromise()
      pendingRpcs.set(callId, deferred)
      postToHost(rpcPort, { type: 'rpc_call', callId, request })
      return deferred.handle
    }

    installSdkBindings(vm, vmIntrinsics, manifest, {
      isFatal: () => fatalHostError !== undefined || readWorkerInterrupt(ctrl) !== INTERRUPT_NONE,
      onConsoleLine: (stream, line) => {
        // Once console output is already truncated at maxConsoleBytes, keep accounting toward
        // maxFatalConsoleBytes locally without flooding the host IPC channel in the dead zone.
        const alreadyTruncated = consoleBuffer.isTruncated()
        consoleBuffer.appendLine(line)
        if (
          !alreadyTruncated &&
          fatalHostError === undefined &&
          readWorkerInterrupt(ctrl) === INTERRUPT_NONE
        ) {
          enqueueConsoleLine(stream, line)
        }
      },
      dispatchRpc
    })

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

    const wrappedSource = `(async () => {\n"use strict";\n${code}\n})()`
    const evalResult = vm.evalCode(wrappedSource, 'code-mode.js', { type: 'global' })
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

    const flushRpcInbox = (): void => {
      while (rpcInbox.length > 0 && !disposed) {
        const next = rpcInbox.shift()
        if (next === undefined) break
        const deferred = pendingRpcs.get(next.callId)
        if (deferred === undefined) continue
        pendingRpcs.delete(next.callId)
        activeRpcCount = Math.max(0, activeRpcCount - 1)
        if (!deferred.alive) continue
        if (virtualClockMs !== undefined) {
          virtualClockMs += 1
        }
        if (next.ok) {
          const marshaled =
            next.kind === 'json'
              ? marshalJsonStringToQuickJs(vm, vmIntrinsics, next.valueJson)
              : marshalJsonToQuickJs(vm, vmIntrinsics, next.value)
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
            const errHandle = vm.newError(next.error)
            deferred.reject(errHandle)
            errHandle.dispose()
          } catch {
            triggerFatalHostError(next.error, 'runtime')
          }
        }
        // Drain the promise chain of one recorded result before delivering its successor.
        if (deterministic !== undefined) return
      }
    }

    const drainMicrotasks = async (): Promise<string | null> => {
      while (
        !disposed &&
        readWorkerInterrupt(ctrl) === INTERRUPT_NONE &&
        fatalHostError === undefined &&
        !memoryLimitExceeded &&
        runtime !== undefined
      ) {
        if (deterministic === undefined || !runtime.hasPendingJob()) flushRpcInbox()
        if (readWorkerInterrupt(ctrl) !== INTERRUPT_NONE || checkMemoryLimitExceeded()) {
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
          readWorkerInterrupt(ctrl) !== INTERRUPT_NONE ||
          fatalHostError !== undefined ||
          memoryLimitExceeded
        ) {
          return null
        }
        if (jobResult.value === 0 || !runtime.hasPendingJob()) {
          return null
        }
        await yieldToEventLoop()
      }
      return null
    }

    const isStalled = (): boolean =>
      settledOutcome === undefined &&
      activeRpcCount === 0 &&
      pendingRpcs.size === 0 &&
      rpcInbox.length === 0 &&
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
      if (rpcInbox.length > 0) continue

      if (isStalled()) {
        return makeErrorResult(
          'Script stalled with unresolved Promise and no pending RPCs.',
          'runtime'
        )
      }

      flushConsoleBatch()
      if (activeRpcCount > 0) {
        setWorkerPausedInRpc(ctrl, true)
      }
      try {
        await wakeup.wait()
      } finally {
        setWorkerPausedInRpc(ctrl, false)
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
      flushConsoleBatch()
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
    setWorkerPausedInRpc(ctrl, false)
    disposed = true
    for (const deferred of pendingRpcs.values()) {
      if (deferred.alive) deferred.dispose()
    }
    pendingRpcs.clear()
    disposePristineIntrinsics(intrinsics)
    if (context !== undefined && context.alive) context.dispose()
    if (runtime !== undefined && runtime.alive) runtime.dispose()
  }
}

function attachLeaseSession(
  rpcPort: MessagePort,
  controlBuffer: SharedArrayBuffer,
  onLeaseFinished?: (clean: boolean) => void
): void {
  const ctrl = new Int32Array(controlBuffer)
  const rpcInbox: PendingRpcSettlement[] = []
  const wakeup = createWakeupLatch()
  let started = false
  let finished = false

  const detachAndSettle = (clean: boolean): void => {
    if (finished) return
    finished = true
    if (onLeaseFinished !== undefined) {
      rpcPort.removeAllListeners('message')
      rpcPort.removeAllListeners('close')
      rpcPort.unref()
      onLeaseFinished(clean)
    }
  }

  if (onLeaseFinished !== undefined) {
    rpcPort.on('close', () => {
      if (!started) {
        detachAndSettle(true)
      }
    })
  }

  rpcPort.on('message', (raw: HostToWorkerMessage) => {
    const parsed = HostToWorkerMessageSchema.safeParse(raw)
    if (!parsed.success) return
    const msg = parsed.data
    if (msg.type === 'interrupt') {
      // The host already latched the reason in shared memory. Wake an idle RPC wait.
      wakeup.notify()
      if (!started && onLeaseFinished !== undefined) {
        started = true
        detachAndSettle(true)
      }
      return
    }
    if (msg.type === 'rpc_resolve') {
      rpcInbox.push({ ok: true, callId: msg.callId, kind: 'value', value: msg.value })
      wakeup.notify()
      return
    }
    if (msg.type === 'rpc_resolve_json') {
      rpcInbox.push({ ok: true, callId: msg.callId, kind: 'json', valueJson: msg.valueJson })
      wakeup.notify()
      return
    }
    if (msg.type === 'rpc_reject') {
      rpcInbox.push({ ok: false, callId: msg.callId, error: msg.error })
      wakeup.notify()
      return
    }
    if (started) return
    started = true
    // The result travels on a separate port from the Worker's exit notification.
    // Keep this port alive until the host consumes the result and closes its end.
    void runQuickJsInWorker(
      rpcPort,
      ctrl,
      msg.code,
      msg.manifest,
      msg.limits,
      msg.fingerprint,
      rpcInbox,
      wakeup
    )
      .then((result) => {
        postToHost(rpcPort, { type: 'result', runId: msg.runId, result })
        detachAndSettle(true)
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : 'QuickJS worker execution crashed.'
        postToHost(rpcPort, {
          type: 'result',
          runId: msg.runId,
          result: {
            ok: false,
            error: message,
            errorKind: 'runtime',
            consoleOutput: '',
            consoleTruncated: false,
            rpcCalls: 0,
            durationMs: 0,
            fingerprint: msg.fingerprint
          }
        })
        detachAndSettle(false)
      })
  })

  postToHost(rpcPort, { type: 'ready' })
}

async function startPooledCodeModeWorker(port: MessagePort): Promise<void> {
  await loadQuickJsModule()
  port.on('message', (raw: PoolHostToWorkerMessage) => {
    const msg = parsePoolHostMessage(raw)
    if (msg === undefined) return
    if (msg.type === 'shutdown') {
      port.removeAllListeners('message')
      port.close()
      return
    }
    attachLeaseSession(msg.rpcPort, msg.controlBuffer, (clean) => {
      postPoolToHost(port, { type: 'lease_settled', leaseId: msg.leaseId, clean })
    })
  })
  postPoolToHost(port, { type: 'worker_ready' })
}

function startCodeModeWorker(): void {
  const initData = extractWorkerInitData()
  if (initData !== undefined) {
    attachLeaseSession(initData.rpcPort, initData.controlBuffer)
    return
  }
  if (isPooledWorkerInitData() && parentPort !== null) {
    void startPooledCodeModeWorker(parentPort)
  }
}

if (!isMainThread) {
  startCodeModeWorker()
}
