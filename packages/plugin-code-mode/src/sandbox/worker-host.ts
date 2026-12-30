import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MessageChannel, type MessagePort, Worker } from 'node:worker_threads'
import { createPausableBudgetTimer } from '@mico/coding-agent/primitives'

import { createConsoleCaptureBuffer } from './execution-controls'
import { isPreValidatedWorkerManifest, projectValidatedWorkerManifest } from './sdk-catalog-cache'
import {
  type CodeModeErrorKind,
  type CodeModeExecutionLimits,
  type CodeModeExecutionResult,
  type CodeModeHostBridge,
  type CodeModeSandboxExecutor,
  type CodeModeSdkBindingManifest,
  type CodeModeUnifiedRpcRequest,
  type NormalizedCodeModeLimits,
  WORKER_RUNTIME_KIND
} from './types'
import { computeCodeModeRuntimeFingerprint, resolveNormalizedLimits } from './vm-runtime'
import {
  type CodeModeWorkerManifest,
  createWorkerControlBuffer,
  describeInterruptReason,
  type HostToWorkerMessage,
  INTERRUPT_ABORT,
  INTERRUPT_APPROVAL_PAUSE,
  INTERRUPT_CONSOLE_LIMIT,
  INTERRUPT_NONE,
  INTERRUPT_TIMEOUT,
  type PooledCodeModeWorkerData,
  readWorkerInterrupt,
  signalWorkerInterrupt,
  type WorkerInterruptReason,
  type WorkerToHostMessage,
  WorkerToHostMessageSchema
} from './worker-protocol'

const DEFAULT_TERMINATE_GRACE_MS = 250

const EMPTY_SDK_MANIFEST: CodeModeSdkBindingManifest = {
  version: 1,
  tools: [],
  mcpServers: [],
  agents: [],
  store: [],
  discovery: []
}

type CodeModeWorkerConsoleEvent = {
  readonly stream: 'stdout' | 'stderr'
  readonly line: string
}

type WorkerQuickJsCodeExecutorOptions = {
  readonly manifest?: CodeModeSdkBindingManifest
  readonly workerUrl?: URL | string
  readonly terminateGraceMs?: number
  readonly onConsole?: (event: CodeModeWorkerConsoleEvent) => void
}

type ResolvedWorkerEntry =
  { readonly kind: 'js'; readonly url: URL } | { readonly kind: 'ts'; readonly url: URL }

let cachedDefaultWorkerEntry: ResolvedWorkerEntry | undefined

function resolveWorkerEntry(explicitUrl?: URL | string): ResolvedWorkerEntry {
  if (explicitUrl !== undefined) {
    const url = explicitUrl instanceof URL ? explicitUrl : new URL(explicitUrl, import.meta.url)
    return { kind: url.pathname.endsWith('.ts') ? 'ts' : 'js', url }
  }
  if (cachedDefaultWorkerEntry !== undefined) {
    return cachedDefaultWorkerEntry
  }

  const jsCandidates = [
    new URL('./code-mode-worker.js', import.meta.url),
    new URL('../code-mode-worker.js', import.meta.url),
    new URL('./worker-entry.js', import.meta.url)
  ]
  for (const candidate of jsCandidates) {
    if (existsSync(fileURLToPath(candidate))) {
      cachedDefaultWorkerEntry = { kind: 'js', url: candidate }
      return cachedDefaultWorkerEntry
    }
  }

  const tsCandidate = new URL('./worker-entry.ts', import.meta.url)
  if (existsSync(fileURLToPath(tsCandidate))) {
    cachedDefaultWorkerEntry = { kind: 'ts', url: tsCandidate }
    return cachedDefaultWorkerEntry
  }

  throw new Error(`Unable to locate Code Mode worker entrypoint relative to ${import.meta.url}.`)
}

function buildTypeScriptWorkerBootstrap(entryUrl: URL): string {
  return [
    "import { existsSync } from 'node:fs';",
    "import { registerHooks } from 'node:module';",
    "import { fileURLToPath } from 'node:url';",
    'registerHooks({',
    '  resolve(specifier, context, nextResolve) {',
    '    try { return nextResolve(specifier, context); } catch (err) {',
    "      if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {",
    "        for (const suffix of ['.ts', '/index.ts']) {",
    '          const candidate = new URL(specifier + suffix, context.parentURL);',
    '          if (existsSync(fileURLToPath(candidate))) {',
    '            return { url: candidate.href, shortCircuit: true };',
    '          }',
    '        }',
    '      }',
    '      throw err;',
    '    }',
    '  }',
    '});',
    `await import(${JSON.stringify(entryUrl.href)});`
  ].join('\n')
}

function spawnCodeModeWorker(
  entry: ResolvedWorkerEntry,
  controlBuffer: SharedArrayBuffer,
  workerPort: MessagePort
): Worker {
  const workerData = { controlBuffer, rpcPort: workerPort }
  const transferList = [workerPort]
  if (entry.kind === 'ts') {
    return new Worker(buildTypeScriptWorkerBootstrap(entry.url), {
      eval: true,
      workerData,
      transferList
    })
  }
  return new Worker(entry.url, { workerData, transferList })
}

function spawnPooledCodeModeWorker(entry: ResolvedWorkerEntry): Worker {
  const workerData: PooledCodeModeWorkerData = { pooled: true }
  if (entry.kind === 'ts') {
    return new Worker(buildTypeScriptWorkerBootstrap(entry.url), {
      eval: true,
      workerData
    })
  }
  return new Worker(entry.url, { workerData })
}

function resolveValidatedWorkerManifest(
  candidate: CodeModeSdkBindingManifest | CodeModeWorkerManifest
): CodeModeWorkerManifest | null {
  if (isPreValidatedWorkerManifest(candidate)) {
    return candidate
  }
  return projectValidatedWorkerManifest(candidate)
}

type WorkerLeaseExecutionOutcome = {
  readonly result: CodeModeExecutionResult
  readonly receivedWorkerResult: boolean
  readonly latchedInterrupt: number
}

interface ExecuteWorkerLeaseInput {
  readonly code: string
  readonly hostBridge: CodeModeHostBridge<CodeModeUnifiedRpcRequest>
  readonly manifest: CodeModeWorkerManifest
  readonly normalized: NormalizedCodeModeLimits
  readonly fingerprint: string
  readonly startedAt: number
  readonly terminateGraceMs: number
  readonly signal: AbortSignal
  readonly hostPort: MessagePort
  readonly ctrl: Int32Array
  readonly onConsole?: (event: CodeModeWorkerConsoleEvent) => void
  readonly onHardTerminateFallback: () => void
  readonly registerWorkerFaultHooks: (hooks: {
    readonly onError: (error: Error) => void
    readonly onExit: (exitCode: number) => void
  }) => () => void
}

async function executeWorkerLease(
  input: ExecuteWorkerLeaseInput
): Promise<WorkerLeaseExecutionOutcome> {
  const {
    code,
    hostBridge,
    manifest,
    normalized,
    fingerprint,
    startedAt,
    terminateGraceMs,
    signal,
    hostPort,
    ctrl,
    onConsole,
    onHardTerminateFallback,
    registerWorkerFaultHooks
  } = input

  const runId = randomUUID()
  const execAbortController = new AbortController()

  let settled = false
  let portClosed = false
  let receivedWorkerResult = false
  let activeRpcCount = 0
  let rpcCalls = 0
  let terminateFallbackTimer: ReturnType<typeof setTimeout> | undefined

  const hostConsoleBuffer = createConsoleCaptureBuffer(
    normalized.maxConsoleBytes,
    normalized.maxFatalConsoleBytes,
    () => {
      interruptWorker(INTERRUPT_CONSOLE_LIMIT)
    }
  )

  let resolveRun!: (result: CodeModeExecutionResult) => void
  const runPromise = new Promise<CodeModeExecutionResult>((resolve) => {
    resolveRun = resolve
  })

  const buildInterruptedResult = (
    reason: number,
    fallbackError: string,
    fallbackKind: CodeModeErrorKind
  ): CodeModeExecutionResult => {
    const described = describeInterruptReason(reason, normalized)
    return {
      ok: false,
      error: described?.error ?? fallbackError,
      errorKind: described?.errorKind ?? fallbackKind,
      consoleOutput: hostConsoleBuffer.getOutput(),
      consoleTruncated: hostConsoleBuffer.isTruncated(),
      rpcCalls,
      durationMs: Date.now() - startedAt,
      fingerprint
    }
  }

  const settle = (result: CodeModeExecutionResult): void => {
    if (settled) return
    settled = true
    if (terminateFallbackTimer !== undefined) {
      clearTimeout(terminateFallbackTimer)
      terminateFallbackTimer = undefined
    }
    resolveRun(result)
  }

  const postToWorker = (message: HostToWorkerMessage): void => {
    if (settled || portClosed) return
    try {
      hostPort.postMessage(message)
    } catch {
      // Port may already be closed during teardown.
    }
  }

  const interruptWorker = (reason: WorkerInterruptReason): void => {
    if (settled || terminateFallbackTimer !== undefined) return
    const latched = signalWorkerInterrupt(ctrl, reason)
    // QuickJS polls the atomic flag while computing. A worker waiting for an RPC
    // needs a message to wake up even if the tool never settles.
    postToWorker({ type: 'interrupt' })
    terminateFallbackTimer = setTimeout(() => {
      terminateFallbackTimer = undefined
      if (settled) return
      onHardTerminateFallback()
      settle(buildInterruptedResult(latched, 'Code execution interrupted.', 'aborted'))
    }, terminateGraceMs)
    terminateFallbackTimer.unref()
    execAbortController.abort()
  }

  const budgetTimer = createPausableBudgetTimer({
    timeoutMs: normalized.timeoutMs,
    canStart: () => !settled && !signal.aborted && readWorkerInterrupt(ctrl) === INTERRUPT_NONE,
    onTimeout: () => {
      interruptWorker(INTERRUPT_TIMEOUT)
    }
  })

  const onCallerAbort = (): void => {
    const isApprovalPause =
      signal.reason instanceof Error && signal.reason.name === 'CodeModeApprovalPauseError'
    interruptWorker(isApprovalPause ? INTERRUPT_APPROVAL_PAUSE : INTERRUPT_ABORT)
  }
  signal.addEventListener('abort', onCallerAbort, { once: true })

  const unregisterFaultHooks = registerWorkerFaultHooks({
    onError: (error) => {
      portClosed = true
      const latched = readWorkerInterrupt(ctrl)
      if (latched !== INTERRUPT_NONE) {
        settle(buildInterruptedResult(latched, 'Code execution interrupted.', 'aborted'))
        return
      }
      settle({
        ok: false,
        error: error.message || 'QuickJS worker failed unexpectedly.',
        errorKind: 'runtime',
        consoleOutput: hostConsoleBuffer.getOutput(),
        consoleTruncated: hostConsoleBuffer.isTruncated(),
        rpcCalls,
        durationMs: Date.now() - startedAt,
        fingerprint
      })
    },
    onExit: (exitCode) => {
      portClosed = true
      if (settled) return
      const latched = readWorkerInterrupt(ctrl)
      if (latched !== INTERRUPT_NONE) {
        settle(buildInterruptedResult(latched, 'Code execution interrupted.', 'aborted'))
        return
      }
      settle({
        ok: false,
        error: `QuickJS worker exited unexpectedly (code ${exitCode}).`,
        errorKind: 'runtime',
        consoleOutput: hostConsoleBuffer.getOutput(),
        consoleTruncated: hostConsoleBuffer.isTruncated(),
        rpcCalls,
        durationMs: Date.now() - startedAt,
        fingerprint
      })
    }
  })

  try {
    hostPort.on('message', (raw: WorkerToHostMessage) => {
      if (settled) return
      const parsed = WorkerToHostMessageSchema.safeParse(raw)
      if (!parsed.success) return
      const msg = parsed.data
      const latched = readWorkerInterrupt(ctrl)
      if (latched !== INTERRUPT_NONE && msg.type !== 'result') {
        if (msg.type === 'ready') {
          receivedWorkerResult = true
          settle(buildInterruptedResult(latched, 'Code execution interrupted.', 'aborted'))
        }
        return
      }

      if (msg.type === 'ready') {
        budgetTimer.start()
        postToWorker({
          type: 'run',
          runId,
          code,
          manifest,
          limits: normalized,
          fingerprint
        })
        return
      }

      if (msg.type === 'console') {
        hostConsoleBuffer.appendLine(msg.line)
        onConsole?.({ stream: msg.stream, line: msg.line })
        return
      }

      if (msg.type === 'console_batch') {
        for (const entry of msg.entries) {
          hostConsoleBuffer.appendLine(entry.line)
          onConsole?.({ stream: entry.stream, line: entry.line })
        }
        return
      }

      if (msg.type === 'result') {
        if (msg.runId !== runId) return
        receivedWorkerResult = true
        if (latched !== INTERRUPT_NONE) {
          settle({
            ...buildInterruptedResult(latched, 'Code execution interrupted.', 'aborted'),
            consoleOutput: msg.result.consoleOutput,
            consoleTruncated: msg.result.consoleTruncated
          })
          return
        }
        settle({ ...msg.result, durationMs: Date.now() - startedAt })
        return
      }

      // msg.type === 'rpc_call'
      rpcCalls += 1
      activeRpcCount += 1
      if (normalized.pauseTimeoutDuringRpc && activeRpcCount === 1) {
        budgetTimer.pause()
      }

      void hostBridge
        .invoke(msg.request, execAbortController.signal)
        .then(
          (value) => {
            if (!settled && readWorkerInterrupt(ctrl) === INTERRUPT_NONE) {
              const valueJson = JSON.stringify(value) ?? 'null'
              postToWorker({ type: 'rpc_resolve_json', callId: msg.callId, valueJson })
            }
          },
          (error) => {
            if (error instanceof Error && error.name === 'CodeModeApprovalPauseError') {
              interruptWorker(INTERRUPT_APPROVAL_PAUSE)
              return
            }
            if (execAbortController.signal.aborted) {
              interruptWorker(signal.aborted ? INTERRUPT_ABORT : INTERRUPT_APPROVAL_PAUSE)
              return
            }
            const message = error instanceof Error ? error.message : 'Host RPC call failed.'
            postToWorker({ type: 'rpc_reject', callId: msg.callId, error: message })
          }
        )
        .finally(() => {
          activeRpcCount = Math.max(0, activeRpcCount - 1)
          if (
            normalized.pauseTimeoutDuringRpc &&
            activeRpcCount === 0 &&
            !settled &&
            readWorkerInterrupt(ctrl) === INTERRUPT_NONE
          ) {
            budgetTimer.start()
          }
        })
    })

    if (signal.aborted) {
      interruptWorker(INTERRUPT_ABORT)
    }

    const result = await runPromise
    return {
      result,
      receivedWorkerResult,
      latchedInterrupt: readWorkerInterrupt(ctrl)
    }
  } finally {
    unregisterFaultHooks()
    budgetTimer.dispose()
    if (terminateFallbackTimer !== undefined) {
      clearTimeout(terminateFallbackTimer)
      terminateFallbackTimer = undefined
    }
    signal.removeEventListener('abort', onCallerAbort)
    execAbortController.abort()
    portClosed = true
    hostPort.removeAllListeners('message')
    hostPort.close()
  }
}

/**
 * Off-main-thread QuickJS-WASM sandbox executor backed by `node:worker_threads`.
 *
 * Isolation & liveness guarantees:
 * - Each invocation runs inside a fresh Worker thread with a brand-new `QuickJSRuntime` +
 *   `QuickJSContext` and is terminated unconditionally in `finally` (zero leaked threads).
 * - Uses `SharedArrayBuffer(8)` + `Atomics` for lock-free immediate interruption of
 *   synchronous infinite loops, abort signals, console-ceiling violations, and approval pauses.
 * - Falls back to hard `await worker.terminate()` within `terminateGraceMs` (default 250ms)
 *   if a pathological script fails to exit cleanly — zero main-thread freeze.
 */
class WorkerQuickJsCodeExecutor implements CodeModeSandboxExecutor<CodeModeUnifiedRpcRequest> {
  readonly runtimeKind = WORKER_RUNTIME_KIND
  readonly #defaultManifest: CodeModeSdkBindingManifest
  readonly #workerUrl?: URL | string
  readonly #terminateGraceMs: number
  readonly #onConsole?: (event: CodeModeWorkerConsoleEvent) => void

  constructor(options: WorkerQuickJsCodeExecutorOptions = {}) {
    this.#defaultManifest = options.manifest ?? EMPTY_SDK_MANIFEST
    this.#workerUrl = options.workerUrl
    this.#terminateGraceMs = Math.max(
      25,
      Math.trunc(options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS)
    )
    this.#onConsole = options.onConsole
  }

  async execute(
    code: string,
    hostBridge: CodeModeHostBridge<CodeModeUnifiedRpcRequest>,
    limits: CodeModeExecutionLimits,
    signal: AbortSignal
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

    const validatedManifest = resolveValidatedWorkerManifest(
      limits.sdkManifest ?? this.#defaultManifest
    )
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
    const entry = resolveWorkerEntry(this.#workerUrl)
    const { buffer: controlBuffer, view: ctrl } = createWorkerControlBuffer()
    const { port1: hostPort, port2: workerPort } = new MessageChannel()

    let workerExited = false
    let worker: Worker | undefined

    try {
      worker = spawnCodeModeWorker(entry, controlBuffer, workerPort)
      const activeWorker = worker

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
        onConsole: this.#onConsole,
        onHardTerminateFallback: () => {
          if (!workerExited) {
            void activeWorker.terminate().catch(() => undefined)
          }
        },
        registerWorkerFaultHooks: ({ onError, onExit }) => {
          const handleError = (err: Error): void => {
            onError(err instanceof Error ? err : new Error('QuickJS worker failed unexpectedly.'))
          }
          const handleExit = (codeNum: number): void => {
            workerExited = true
            onExit(codeNum)
          }
          activeWorker.on('error', handleError)
          activeWorker.on('exit', handleExit)
          return () => {
            activeWorker.off('error', handleError)
            activeWorker.off('exit', handleExit)
          }
        }
      })

      return outcome.result
    } finally {
      if (worker !== undefined && !workerExited) {
        try {
          await worker.terminate()
        } catch {
          // Worker already exited.
        }
      }
    }
  }
}

export {
  type CodeModeWorkerConsoleEvent,
  DEFAULT_TERMINATE_GRACE_MS,
  EMPTY_SDK_MANIFEST,
  type ExecuteWorkerLeaseInput,
  executeWorkerLease,
  type ResolvedWorkerEntry,
  resolveValidatedWorkerManifest,
  resolveWorkerEntry,
  spawnCodeModeWorker,
  spawnPooledCodeModeWorker,
  type WorkerLeaseExecutionOutcome,
  WorkerQuickJsCodeExecutor,
  type WorkerQuickJsCodeExecutorOptions
}
