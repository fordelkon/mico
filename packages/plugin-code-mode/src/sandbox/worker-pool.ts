import { randomUUID } from 'node:crypto'
import { MessageChannel, type Worker } from 'node:worker_threads'

import {
  type CodeModeExecutionLimits,
  type CodeModeExecutionResult,
  type CodeModeHostBridge,
  type CodeModeSandboxExecutor,
  type CodeModeSdkBindingManifest,
  type CodeModeUnifiedRpcRequest,
  WORKER_RUNTIME_KIND
} from './types'
import { computeCodeModeRuntimeFingerprint, resolveNormalizedLimits } from './vm-runtime'
import {
  type CodeModeWorkerConsoleEvent,
  DEFAULT_TERMINATE_GRACE_MS,
  EMPTY_SDK_MANIFEST,
  executeWorkerLease,
  resolveValidatedWorkerManifest,
  resolveWorkerEntry,
  spawnPooledCodeModeWorker
} from './worker-host'
import {
  type CodeModeWorkerManifest,
  createWorkerControlBuffer,
  INTERRUPT_APPROVAL_PAUSE,
  INTERRUPT_NONE,
  type PoolHostToWorkerMessage,
  type PoolWorkerToHostMessage,
  PoolWorkerToHostMessageSchema
} from './worker-protocol'

// Capture native timers at module evaluation time so background pool idle-grace cleanup
// never pollutes Vitest `vi.useFakeTimers()` timer assertions (`expect(vi.getTimerCount()).toBe(0)`).
const nativeSetTimeout = globalThis.setTimeout
const nativeClearTimeout = globalThis.clearTimeout

const DEFAULT_POOL_MAX_WORKERS = 2
const DEFAULT_POOL_MIN_IDLE_WORKERS = 1
const DEFAULT_POOL_IDLE_GRACE_MS = 30_000
const DEFAULT_MAX_RUNS_PER_WORKER = 64

type QuickJsWorkerPoolOptions = {
  /** Maximum concurrent warm/active worker threads (default: 2). */
  readonly maxWorkers?: number
  /** Pre-warmed idle workers maintained after first admission or fault replenishment (default: 1). */
  readonly minIdleWorkers?: number
  /** Idle TTL in ms before retiring idle workers (default: 30_000; 0 disables timer retirement). */
  readonly idleGraceMs?: number
  /** Hard recycle limit per worker to bound Emscripten WASM linear-memory growth (default: 64). */
  readonly maxRunsPerWorker?: number
  /** Grace window in ms after atomic interrupt before hard `worker.terminate()` (default: 250). */
  readonly terminateGraceMs?: number
  readonly workerUrl?: URL | string
  readonly manifest?: CodeModeSdkBindingManifest | CodeModeWorkerManifest
  readonly onConsole?: (event: CodeModeWorkerConsoleEvent) => void
  readonly eagerWarmup?: boolean
}

type QuickJsWorkerPoolStats = {
  readonly idleWorkers: number
  readonly activeLeases: number
  readonly totalWorkers: number
  readonly warmHits: number
  readonly coldSpawns: number
  readonly hardTerminations: number
}

type QuickJsWorkerPoolRunContext = {
  readonly manifest?: CodeModeSdkBindingManifest | CodeModeWorkerManifest
  readonly onConsole?: (event: CodeModeWorkerConsoleEvent) => void
}

interface PooledWorkerSlot {
  readonly id: number
  readonly worker: Worker
  runs: number
  exited: boolean
  errored: boolean
  lastError: Error | undefined
  exitCode: number | undefined
  faultHooks:
    | {
        readonly onError: (error: Error) => void
        readonly onExit: (exitCode: number) => void
      }
    | undefined
  leaseSettledWaiter:
    | {
        readonly leaseId: string
        readonly resolve: (clean: boolean) => void
      }
    | undefined
  earlyLeaseSettled:
    | {
        readonly leaseId: string
        readonly clean: boolean
      }
    | undefined
}

interface QueuedWaiter {
  readonly resolve: (slot: PooledWorkerSlot) => void
  readonly reject: (error: Error) => void
  cleanupAbort?: () => void
}

async function terminateWorkerQuietly(worker: Worker): Promise<void> {
  try {
    await worker.terminate()
  } catch {
    // Worker already exited.
  }
}

/**
 * Reusable off-main-thread QuickJS-WASM worker pool keeping the compiled QuickJS
 * Emscripten WebAssembly module resident across `RunCode` calls and `cm_log` approval
 * replay epochs while enforcing strict per-run realm isolation:
 *
 * - Every execution receives a brand-new `QuickJSRuntime` + `QuickJSContext`, a fresh
 *   `MessageChannel` RPC port, and a fresh zeroed `SharedArrayBuffer(8)` interrupt latch.
 * - Idle workers are `.unref()`ed so CLI and Vitest processes exit cleanly without hanging.
 * - Workers recycle ONLY on verified clean realm teardown (normal completion, clean JS
 *   exception, RPC call cap, or clean `INTERRUPT_APPROVAL_PAUSE` exit within `terminateGraceMs`).
 * - Any timeout, caller abort, memory-limit breach, fatal console ceiling, crash, or hung
 *   grace timer triggers immediate `worker.terminate()` and background pool replenishment.
 */
class QuickJsWarmWorkerPool implements CodeModeSandboxExecutor<CodeModeUnifiedRpcRequest> {
  readonly runtimeKind = WORKER_RUNTIME_KIND

  readonly #maxWorkers: number
  readonly #minIdleWorkers: number
  readonly #idleGraceMs: number
  readonly #maxRunsPerWorker: number
  readonly #terminateGraceMs: number
  readonly #workerUrl?: URL | string
  readonly #defaultManifest: CodeModeSdkBindingManifest | CodeModeWorkerManifest
  readonly #defaultOnConsole?: (event: CodeModeWorkerConsoleEvent) => void

  readonly #allWorkers = new Set<PooledWorkerSlot>()
  readonly #idleWorkers: PooledWorkerSlot[] = []
  readonly #spawning = new Set<Promise<PooledWorkerSlot>>()
  readonly #waitQueue: QueuedWaiter[] = []
  readonly #activeExecutionPromises = new Set<Promise<CodeModeExecutionResult>>()

  #nextSlotId = 1
  #activeLeases = 0
  #warmHits = 0
  #coldSpawns = 0
  #hardTerminations = 0
  #admissionClosed = false
  #disposed = false
  #idleTimer: ReturnType<typeof nativeSetTimeout> | undefined

  constructor(options: QuickJsWorkerPoolOptions = {}) {
    this.#maxWorkers = Math.max(1, Math.trunc(options.maxWorkers ?? DEFAULT_POOL_MAX_WORKERS))
    this.#minIdleWorkers = Math.max(
      0,
      Math.min(
        this.#maxWorkers,
        Math.trunc(options.minIdleWorkers ?? DEFAULT_POOL_MIN_IDLE_WORKERS)
      )
    )
    this.#idleGraceMs = Math.max(0, Math.trunc(options.idleGraceMs ?? DEFAULT_POOL_IDLE_GRACE_MS))
    this.#maxRunsPerWorker = Math.max(
      1,
      Math.trunc(options.maxRunsPerWorker ?? DEFAULT_MAX_RUNS_PER_WORKER)
    )
    this.#terminateGraceMs = Math.max(
      25,
      Math.trunc(options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS)
    )
    this.#workerUrl = options.workerUrl
    this.#defaultManifest = options.manifest ?? EMPTY_SDK_MANIFEST
    this.#defaultOnConsole = options.onConsole

    if (options.eagerWarmup === true) {
      this.warmup()
    }
  }

  stats(): QuickJsWorkerPoolStats {
    return {
      idleWorkers: this.#idleWorkers.length,
      activeLeases: this.#activeLeases,
      totalWorkers: this.#allWorkers.size + this.#spawning.size,
      warmHits: this.#warmHits,
      coldSpawns: this.#coldSpawns,
      hardTerminations: this.#hardTerminations
    }
  }

  /**
   * Returns a lightweight per-invocation executor view bound to call-specific `manifest`
   * and `onConsole` observers while sharing this warm worker pool.
   */
  withRunContext(
    context: QuickJsWorkerPoolRunContext
  ): CodeModeSandboxExecutor<CodeModeUnifiedRpcRequest> {
    return {
      runtimeKind: this.runtimeKind,
      execute: (code, hostBridge, limits, signal) =>
        this.#executeWithContext(code, hostBridge, limits, signal, context)
    }
  }

  warmup(): void {
    if (this.#admissionClosed || this.#disposed) return
    const target = Math.min(this.#maxWorkers, Math.max(1, this.#minIdleWorkers))
    while (this.#allWorkers.size + this.#spawning.size < target) {
      this.#replenishInBackground()
    }
  }

  beginShutdown(): void {
    this.#admissionClosed = true
    this.#clearIdleTimer()
    this.#rejectQueuedWaiters(new Error('Code Mode worker pool is shutting down.'))
  }

  async drain(timeoutMs = 5_000): Promise<void> {
    this.beginShutdown()
    await this.#terminateIdleWorkers()

    if (this.#activeExecutionPromises.size > 0) {
      let timer: ReturnType<typeof nativeSetTimeout> | undefined
      try {
        await Promise.race([
          Promise.allSettled(this.#activeExecutionPromises),
          new Promise<void>((resolve) => {
            timer = nativeSetTimeout(resolve, Math.max(1, timeoutMs))
            timer.unref()
          })
        ])
      } finally {
        if (timer !== undefined) nativeClearTimeout(timer)
      }
    }

    await this.dispose()
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    this.#admissionClosed = true
    this.#clearIdleTimer()
    this.#rejectQueuedWaiters(new Error('Code Mode worker pool has been disposed.'))

    const idle = this.#idleWorkers.splice(0)
    const active = [...this.#allWorkers]
    this.#allWorkers.clear()

    const pendingSpawns = [...this.#spawning]
    const terminations: Promise<void>[] = []
    const seen = new Set<Worker>()
    for (const slot of [...idle, ...active]) {
      if (seen.has(slot.worker)) continue
      seen.add(slot.worker)
      slot.exited = true
      terminations.push(terminateWorkerQuietly(slot.worker))
    }
    for (const pending of pendingSpawns) {
      terminations.push(
        pending.then((slot) => terminateWorkerQuietly(slot.worker)).catch(() => undefined)
      )
    }
    await Promise.allSettled(terminations)
  }

  async execute(
    code: string,
    hostBridge: CodeModeHostBridge<CodeModeUnifiedRpcRequest>,
    limits: CodeModeExecutionLimits,
    signal: AbortSignal
  ): Promise<CodeModeExecutionResult> {
    return this.#executeWithContext(code, hostBridge, limits, signal)
  }

  #executeWithContext(
    code: string,
    hostBridge: CodeModeHostBridge<CodeModeUnifiedRpcRequest>,
    limits: CodeModeExecutionLimits,
    signal: AbortSignal,
    context?: QuickJsWorkerPoolRunContext
  ): Promise<CodeModeExecutionResult> {
    const runPromise = this.#runLease(code, hostBridge, limits, signal, context)
    this.#activeExecutionPromises.add(runPromise)
    const removeActive = (): void => {
      this.#activeExecutionPromises.delete(runPromise)
    }
    runPromise.then(removeActive, removeActive)
    return runPromise
  }

  async #runLease(
    code: string,
    hostBridge: CodeModeHostBridge<CodeModeUnifiedRpcRequest>,
    limits: CodeModeExecutionLimits,
    signal: AbortSignal,
    context?: QuickJsWorkerPoolRunContext
  ): Promise<CodeModeExecutionResult> {
    const startedAt = Date.now()
    const normalized = resolveNormalizedLimits(limits)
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

    if (this.#disposed || this.#admissionClosed) {
      return {
        ok: false,
        error: 'Code Mode worker pool is closed.',
        errorKind: 'aborted',
        consoleOutput: '',
        consoleTruncated: false,
        rpcCalls: 0,
        durationMs: Date.now() - startedAt,
        fingerprint
      }
    }

    const manifestCandidate = limits.sdkManifest ?? context?.manifest ?? this.#defaultManifest
    const validatedManifest = resolveValidatedWorkerManifest(manifestCandidate)
    if (validatedManifest === null) {
      return {
        ok: false,
        error: 'Invalid Code Mode worker binding manifest.',
        errorKind: 'runtime',
        consoleOutput: '',
        consoleTruncated: false,
        rpcCalls: 0,
        durationMs: Date.now() - startedAt,
        fingerprint
      }
    }

    this.#clearIdleTimer()

    let slot: PooledWorkerSlot
    try {
      slot = await this.#acquireWorker(signal)
    } catch (error) {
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
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Failed to initialize QuickJS worker.',
        errorKind: 'runtime',
        consoleOutput: '',
        consoleTruncated: false,
        rpcCalls: 0,
        durationMs: Date.now() - startedAt,
        fingerprint
      }
    }

    this.#activeLeases += 1
    slot.worker.ref()
    slot.earlyLeaseSettled = undefined
    slot.leaseSettledWaiter = undefined

    const leaseId = randomUUID()
    const { buffer: controlBuffer, view: ctrl } = createWorkerControlBuffer()
    const { port1: hostPort, port2: workerPort } = new MessageChannel()
    const onConsole = context?.onConsole ?? this.#defaultOnConsole

    let hardTerminated = false

    try {
      const leaseMessage: PoolHostToWorkerMessage = {
        type: 'lease',
        leaseId,
        controlBuffer,
        rpcPort: workerPort
      }
      slot.worker.postMessage(leaseMessage, [workerPort])

      const outcome = await executeWorkerLease({
        code,
        hostBridge,
        manifest: validatedManifest,
        normalized,
        fingerprint,
        startedAt,
        terminateGraceMs: this.#terminateGraceMs,
        signal,
        hostPort,
        ctrl,
        onConsole,
        onHardTerminateFallback: () => {
          hardTerminated = true
          if (!slot.exited) {
            void slot.worker.terminate().catch(() => undefined)
          }
        },
        registerWorkerFaultHooks: (hooks) => {
          if (slot.errored) {
            hooks.onError(slot.lastError ?? new Error('QuickJS worker failed unexpectedly.'))
            return () => {}
          }
          if (slot.exited) {
            hooks.onExit(slot.exitCode ?? 1)
            return () => {}
          }
          slot.faultHooks = hooks
          return () => {
            if (slot.faultHooks === hooks) {
              slot.faultHooks = undefined
            }
          }
        }
      })

      const { result, receivedWorkerResult, latchedInterrupt } = outcome
      const cleanInterrupt =
        latchedInterrupt === INTERRUPT_NONE || latchedInterrupt === INTERRUPT_APPROVAL_PAUSE
      const cleanErrorKind =
        result.errorKind !== 'timeout' &&
        result.errorKind !== 'memory_limit' &&
        (result.errorKind !== 'aborted' || latchedInterrupt === INTERRUPT_APPROVAL_PAUSE)

      const eligibleForReuse =
        !hardTerminated &&
        receivedWorkerResult &&
        cleanInterrupt &&
        cleanErrorKind &&
        !slot.exited &&
        !slot.errored &&
        !this.#disposed &&
        !this.#admissionClosed

      if (eligibleForReuse) {
        const settledClean = await this.#awaitLeaseSettled(slot, leaseId)
        if (
          settledClean &&
          !slot.exited &&
          !slot.errored &&
          !this.#disposed &&
          !this.#admissionClosed
        ) {
          slot.runs += 1
          if (slot.runs < this.#maxRunsPerWorker) {
            this.#releaseHealthyWorker(slot)
            return result
          }
          // Max runs reached: rotate worker cleanly without counting as a fault termination.
          await this.#retireSlot(slot, false)
          return result
        }
      }

      await this.#retireSlot(slot, !eligibleForReuse || hardTerminated)
      return result
    } catch (error) {
      await this.#retireSlot(slot, true)
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'QuickJS worker execution failed.',
        errorKind: 'runtime',
        consoleOutput: '',
        consoleTruncated: false,
        rpcCalls: 0,
        durationMs: Date.now() - startedAt,
        fingerprint
      }
    } finally {
      this.#activeLeases = Math.max(0, this.#activeLeases - 1)
      if (this.#activeLeases === 0 && this.#idleWorkers.length > 0) {
        this.#scheduleIdleRetirement()
      }
    }
  }

  async #acquireWorker(signal: AbortSignal): Promise<PooledWorkerSlot> {
    while (this.#idleWorkers.length > 0) {
      const candidate = this.#idleWorkers.pop()
      if (candidate !== undefined && !candidate.exited && !candidate.errored) {
        this.#warmHits += 1
        return candidate
      }
      if (candidate !== undefined) {
        this.#allWorkers.delete(candidate)
      }
    }

    if (this.#allWorkers.size + this.#spawning.size < this.#maxWorkers) {
      return this.#spawnWorkerSlot()
    }

    return new Promise<PooledWorkerSlot>((resolve, reject) => {
      const waiter: QueuedWaiter = { resolve, reject }
      const onAbort = (): void => {
        const idx = this.#waitQueue.indexOf(waiter)
        if (idx !== -1) this.#waitQueue.splice(idx, 1)
        reject(new Error('Code execution aborted.'))
      }
      waiter.cleanupAbort = () => {
        signal.removeEventListener('abort', onAbort)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) {
        waiter.cleanupAbort()
        reject(new Error('Code execution aborted.'))
        return
      }
      this.#waitQueue.push(waiter)
    })
  }

  #spawnWorkerSlot(): Promise<PooledWorkerSlot> {
    const entry = resolveWorkerEntry(this.#workerUrl)
    this.#coldSpawns += 1
    const slotId = this.#nextSlotId
    this.#nextSlotId += 1

    const spawnPromise = new Promise<PooledWorkerSlot>((resolve, reject) => {
      let readySettled = false
      const worker = spawnPooledCodeModeWorker(entry)
      worker.unref()

      const slot: PooledWorkerSlot = {
        id: slotId,
        worker,
        runs: 0,
        exited: false,
        errored: false,
        lastError: undefined,
        exitCode: undefined,
        faultHooks: undefined,
        leaseSettledWaiter: undefined,
        earlyLeaseSettled: undefined
      }

      worker.on('message', (raw: PoolWorkerToHostMessage) => {
        const parsed = PoolWorkerToHostMessageSchema.safeParse(raw)
        if (!parsed.success) return
        const msg = parsed.data
        if (msg.type === 'worker_ready') {
          if (readySettled) return
          readySettled = true
          if (this.#disposed) {
            void terminateWorkerQuietly(worker)
            reject(new Error('Code Mode worker pool has been disposed.'))
            return
          }
          this.#allWorkers.add(slot)
          resolve(slot)
          return
        }
        // msg.type === 'lease_settled'
        if (
          slot.leaseSettledWaiter !== undefined &&
          slot.leaseSettledWaiter.leaseId === msg.leaseId
        ) {
          const waiter = slot.leaseSettledWaiter
          slot.leaseSettledWaiter = undefined
          waiter.resolve(msg.clean)
        } else {
          slot.earlyLeaseSettled = { leaseId: msg.leaseId, clean: msg.clean }
        }
      })

      worker.on('error', (err) => {
        const normalizedErr =
          err instanceof Error ? err : new Error('QuickJS worker failed unexpectedly.')
        slot.errored = true
        slot.lastError = normalizedErr
        this.#allWorkers.delete(slot)
        this.#removeIdleSlot(slot)
        if (!readySettled) {
          readySettled = true
          reject(normalizedErr)
          return
        }
        slot.faultHooks?.onError(normalizedErr)
        if (slot.leaseSettledWaiter !== undefined) {
          const waiter = slot.leaseSettledWaiter
          slot.leaseSettledWaiter = undefined
          waiter.resolve(false)
        }
      })

      worker.on('exit', (exitCode) => {
        slot.exited = true
        slot.exitCode = exitCode
        this.#allWorkers.delete(slot)
        this.#removeIdleSlot(slot)
        if (!readySettled) {
          readySettled = true
          reject(new Error(`QuickJS worker exited during startup (code ${exitCode}).`))
          return
        }
        slot.faultHooks?.onExit(exitCode)
        if (slot.leaseSettledWaiter !== undefined) {
          const waiter = slot.leaseSettledWaiter
          slot.leaseSettledWaiter = undefined
          waiter.resolve(false)
        }
      })
    })

    this.#spawning.add(spawnPromise)
    const removeSpawning = (): void => {
      this.#spawning.delete(spawnPromise)
    }
    spawnPromise.then(removeSpawning, removeSpawning)
    return spawnPromise
  }

  #awaitLeaseSettled(slot: PooledWorkerSlot, leaseId: string): Promise<boolean> {
    if (slot.earlyLeaseSettled !== undefined && slot.earlyLeaseSettled.leaseId === leaseId) {
      const clean = slot.earlyLeaseSettled.clean
      slot.earlyLeaseSettled = undefined
      return Promise.resolve(clean)
    }
    if (slot.exited || slot.errored) {
      return Promise.resolve(false)
    }
    return new Promise<boolean>((resolve) => {
      const timer = nativeSetTimeout(() => {
        if (slot.leaseSettledWaiter?.leaseId === leaseId) {
          slot.leaseSettledWaiter = undefined
        }
        resolve(false)
      }, this.#terminateGraceMs)
      timer.unref()

      slot.leaseSettledWaiter = {
        leaseId,
        resolve: (clean) => {
          nativeClearTimeout(timer)
          resolve(clean)
        }
      }
    })
  }

  #releaseHealthyWorker(slot: PooledWorkerSlot): void {
    while (this.#waitQueue.length > 0) {
      const next = this.#waitQueue.shift()
      if (next === undefined) break
      next.cleanupAbort?.()
      next.resolve(slot)
      return
    }
    slot.worker.unref()
    this.#idleWorkers.push(slot)
  }

  async #retireSlot(slot: PooledWorkerSlot, isFaultTermination: boolean): Promise<void> {
    if (isFaultTermination && !this.#disposed && !this.#admissionClosed) {
      this.#hardTerminations += 1
    }
    this.#allWorkers.delete(slot)
    this.#removeIdleSlot(slot)
    slot.exited = true
    await terminateWorkerQuietly(slot.worker)

    if (this.#disposed || this.#admissionClosed) return

    if (this.#waitQueue.length > 0) {
      const waiter = this.#waitQueue.shift()
      if (waiter !== undefined) {
        waiter.cleanupAbort?.()
        this.#spawnWorkerSlot().then(waiter.resolve, waiter.reject)
        return
      }
    }

    if (this.#allWorkers.size + this.#spawning.size < this.#minIdleWorkers) {
      this.#replenishInBackground()
    }
  }

  #replenishInBackground(): void {
    if (this.#disposed || this.#admissionClosed) return
    if (this.#allWorkers.size + this.#spawning.size >= this.#maxWorkers) return
    void this.#spawnWorkerSlot()
      .then((slot) => {
        if (this.#disposed || this.#admissionClosed || slot.exited || slot.errored) {
          this.#allWorkers.delete(slot)
          return terminateWorkerQuietly(slot.worker)
        }
        this.#releaseHealthyWorker(slot)
        if (this.#activeLeases === 0 && this.#idleWorkers.length > 0) {
          this.#scheduleIdleRetirement()
        }
        return undefined
      })
      .catch(() => {
        // Background warm-up failures surface on explicit demand if persistent.
      })
  }

  #removeIdleSlot(slot: PooledWorkerSlot): void {
    const index = this.#idleWorkers.indexOf(slot)
    if (index !== -1) {
      this.#idleWorkers.splice(index, 1)
    }
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      nativeClearTimeout(this.#idleTimer)
      this.#idleTimer = undefined
    }
  }

  #scheduleIdleRetirement(): void {
    this.#clearIdleTimer()
    if (this.#idleGraceMs <= 0 || this.#disposed || this.#admissionClosed) return
    if (this.#activeLeases > 0 || this.#idleWorkers.length === 0) return
    this.#idleTimer = nativeSetTimeout(() => {
      this.#idleTimer = undefined
      if (this.#activeLeases > 0) return
      void this.#terminateIdleWorkers()
    }, this.#idleGraceMs)
    this.#idleTimer.unref()
  }

  async #terminateIdleWorkers(): Promise<void> {
    const idle = this.#idleWorkers.splice(0)
    for (const slot of idle) {
      this.#allWorkers.delete(slot)
      slot.exited = true
    }
    await Promise.allSettled(idle.map((slot) => terminateWorkerQuietly(slot.worker)))
  }

  #rejectQueuedWaiters(error: Error): void {
    const waiters = this.#waitQueue.splice(0)
    for (const waiter of waiters) {
      waiter.cleanupAbort?.()
      waiter.reject(error)
    }
  }
}

let sharedFallbackPool: QuickJsWarmWorkerPool | undefined

/**
 * Process-shared lazy warm worker pool fallback used when a `RunCode` tool instance
 * (e.g. inside a child subagent dispatcher or standalone registry) is created without
 * an explicit host-owned `executor`. All idle workers stay `.unref()`ed and auto-retire
 * after `DEFAULT_POOL_IDLE_GRACE_MS`.
 */
function getSharedQuickJsWarmWorkerPool(): QuickJsWarmWorkerPool {
  if (sharedFallbackPool === undefined) {
    sharedFallbackPool = new QuickJsWarmWorkerPool()
  }
  return sharedFallbackPool
}

async function disposeSharedQuickJsWarmWorkerPool(): Promise<void> {
  const existing = sharedFallbackPool
  sharedFallbackPool = undefined
  if (existing !== undefined) {
    await existing.dispose()
  }
}

export {
  DEFAULT_MAX_RUNS_PER_WORKER,
  DEFAULT_POOL_IDLE_GRACE_MS,
  DEFAULT_POOL_MAX_WORKERS,
  DEFAULT_POOL_MIN_IDLE_WORKERS,
  disposeSharedQuickJsWarmWorkerPool,
  getSharedQuickJsWarmWorkerPool,
  QuickJsWarmWorkerPool,
  type QuickJsWorkerPoolOptions,
  type QuickJsWorkerPoolRunContext,
  type QuickJsWorkerPoolStats
}
