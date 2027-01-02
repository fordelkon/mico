import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MessageChannel, Worker } from 'node:worker_threads'

import { createConsoleCaptureBuffer } from '../contracts/controls'
import { CodeModeApprovalPauseError } from '../contracts/errors'
import {
  type CodeModeErrorKind,
  type CodeModeExecutionResult,
  type CodeModeHostBridge,
  extractErrorMessage,
  makeExecutionErrorResult,
  type NormalizedCodeModeLimits
} from '../contracts/limits'
import {
  type CodeModeSdkBindingManifest,
  type CodeModeWorkerManifest,
  projectValidatedWorkerManifest
} from '../contracts/manifest'
import { createPausableBudgetTimer } from '../timing/pausable-clock'

import {
  createWorkerControlBuffer,
  describeInterruptReason,
  type HostToWorkerPortMessage,
  INTERRUPT_ABORT,
  INTERRUPT_APPROVAL_PAUSE,
  INTERRUPT_CONSOLE_LIMIT,
  INTERRUPT_NONE,
  INTERRUPT_TIMEOUT,
  type LeaseStartMessage,
  type PooledWorkerInitData,
  readWorkerInterrupt,
  signalWorkerInterrupt,
  type WorkerInterruptReason,
  type WorkerToHostMessage,
  WorkerToHostMessageSchema
} from './protocol'

const DEFAULT_TERMINATE_GRACE_MS = 250

type CodeModeWorkerConsoleEvent = {
  readonly stream: 'stdout' | 'stderr'
  readonly line: string
}

type ResolvedWorkerEntry =
  { readonly kind: 'js'; readonly url: URL } | { readonly kind: 'ts'; readonly url: URL }

type WorkerLeaseExecutionOutcome = {
  readonly result: CodeModeExecutionResult
  readonly receivedWorkerResult: boolean
  readonly latchedInterrupt: number
}

type ExecuteWorkerLeaseInput = {
  readonly leaseId: string
  readonly worker: Worker
  readonly code: string
  readonly hostBridge: CodeModeHostBridge
  readonly manifest: CodeModeSdkBindingManifest | CodeModeWorkerManifest
  readonly normalized: NormalizedCodeModeLimits
  readonly fingerprint: string
  readonly startedAt: number
  readonly terminateGraceMs: number
  readonly signal: AbortSignal
  readonly onConsole?: (event: CodeModeWorkerConsoleEvent) => void
  readonly onHardTerminateFallback: () => void
  readonly registerWorkerFaultHooks: (hooks: {
    readonly onError: (error: Error) => void
    readonly onExit: (exitCode: number) => void
  }) => () => void
}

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
    new URL('./entry.js', import.meta.url)
  ]
  for (const candidate of jsCandidates) {
    if (existsSync(fileURLToPath(candidate))) {
      cachedDefaultWorkerEntry = { kind: 'js', url: candidate }
      return cachedDefaultWorkerEntry
    }
  }

  const tsCandidate = new URL('./entry.ts', import.meta.url)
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

function spawnCodeModeWorker(workerId: number, workerUrl?: URL | string): Worker {
  const entry = resolveWorkerEntry(workerUrl)
  const workerData: PooledWorkerInitData = { mode: 'pool', workerId }
  if (entry.kind === 'ts') {
    return new Worker(buildTypeScriptWorkerBootstrap(entry.url), {
      eval: true,
      workerData
    })
  }
  return new Worker(entry.url, { workerData })
}

async function terminateWorkerQuietly(worker: Worker): Promise<void> {
  try {
    await worker.terminate()
  } catch {
    // Worker already exited.
  }
}

async function executeWorkerLease(
  input: ExecuteWorkerLeaseInput
): Promise<WorkerLeaseExecutionOutcome> {
  const {
    leaseId,
    worker,
    code,
    hostBridge,
    manifest,
    normalized,
    fingerprint,
    startedAt,
    signal,
    onConsole,
    onHardTerminateFallback,
    registerWorkerFaultHooks
  } = input
  const terminateGraceMs = Math.max(25, Math.trunc(input.terminateGraceMs))

  const validatedManifest = projectValidatedWorkerManifest(manifest)
  if (validatedManifest === null) {
    return {
      result: makeExecutionErrorResult({
        error: 'Invalid Code Mode worker binding manifest.',
        errorKind: 'runtime',
        durationMs: Date.now() - startedAt,
        fingerprint
      }),
      receivedWorkerResult: false,
      latchedInterrupt: INTERRUPT_NONE
    }
  }

  const { buffer: controlBuffer, view: ctrl } = createWorkerControlBuffer()
  const { port1: hostPort, port2: workerPort } = new MessageChannel()
  const execAbortController = new AbortController()

  let settled = false
  let portClosed = false
  let workerPortTransferred = false
  let receivedWorkerResult = false
  let activeRpcCount = 0
  let rpcCalls = 0
  let terminateFallbackTimer: ReturnType<typeof setTimeout> | undefined

  const hostConsoleBuffer = createConsoleCaptureBuffer({
    maxConsoleBytes: normalized.maxConsoleBytes,
    maxFatalConsoleBytes: normalized.maxFatalConsoleBytes,
    onFatalCeiling: () => {
      interruptWorker(INTERRUPT_CONSOLE_LIMIT)
    }
  })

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
    return makeExecutionErrorResult({
      error: described?.error ?? fallbackError,
      errorKind: described?.errorKind ?? fallbackKind,
      consoleOutput: hostConsoleBuffer.getOutput(),
      consoleTruncated: hostConsoleBuffer.isTruncated(),
      rpcCalls,
      durationMs: Date.now() - startedAt,
      fingerprint
    })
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

  const postToWorker = (message: HostToWorkerPortMessage): void => {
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
    const isApprovalPause = signal.reason instanceof CodeModeApprovalPauseError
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
      settle(
        makeExecutionErrorResult({
          error: error.message || 'QuickJS worker failed unexpectedly.',
          errorKind: 'runtime',
          consoleOutput: hostConsoleBuffer.getOutput(),
          consoleTruncated: hostConsoleBuffer.isTruncated(),
          rpcCalls,
          durationMs: Date.now() - startedAt,
          fingerprint
        })
      )
    },
    onExit: (exitCode) => {
      portClosed = true
      if (settled) return
      const latched = readWorkerInterrupt(ctrl)
      if (latched !== INTERRUPT_NONE) {
        settle(buildInterruptedResult(latched, 'Code execution interrupted.', 'aborted'))
        return
      }
      settle(
        makeExecutionErrorResult({
          error: `QuickJS worker exited unexpectedly (code ${exitCode}).`,
          errorKind: 'runtime',
          consoleOutput: hostConsoleBuffer.getOutput(),
          consoleTruncated: hostConsoleBuffer.isTruncated(),
          rpcCalls,
          durationMs: Date.now() - startedAt,
          fingerprint
        })
      )
    }
  })

  try {
    hostPort.on('message', (raw: WorkerToHostMessage) => {
      if (settled) return
      const parsed = WorkerToHostMessageSchema.safeParse(raw)
      if (!parsed.success) return
      const msg = parsed.data
      const latched = readWorkerInterrupt(ctrl)
      if (latched !== INTERRUPT_NONE && msg.type !== 'result' && msg.type !== 'fatal') {
        return
      }

      if (msg.type === 'console') {
        for (const entry of msg.entries) {
          hostConsoleBuffer.appendLine(entry.line)
          if (readWorkerInterrupt(ctrl) !== INTERRUPT_NONE) break
          onConsole?.({ stream: entry.stream, line: entry.line })
        }
        return
      }

      if (msg.type === 'fatal') {
        if (msg.leaseId !== leaseId) return
        if (latched !== INTERRUPT_NONE) {
          settle(buildInterruptedResult(latched, 'Code execution interrupted.', 'aborted'))
          return
        }
        settle(
          makeExecutionErrorResult({
            error: msg.error,
            errorKind: 'runtime',
            consoleOutput: hostConsoleBuffer.getOutput(),
            consoleTruncated: hostConsoleBuffer.isTruncated(),
            rpcCalls,
            durationMs: Date.now() - startedAt,
            fingerprint
          })
        )
        return
      }

      if (msg.type === 'result') {
        if (msg.leaseId !== leaseId) return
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

      if (msg.type !== 'rpc_call') return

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
            if (error instanceof CodeModeApprovalPauseError) {
              interruptWorker(INTERRUPT_APPROVAL_PAUSE)
              return
            }
            if (execAbortController.signal.aborted) {
              interruptWorker(signal.aborted ? INTERRUPT_ABORT : INTERRUPT_APPROVAL_PAUSE)
              return
            }
            const message = extractErrorMessage(error, 'Host RPC call failed.')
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
      const isApprovalPause = signal.reason instanceof CodeModeApprovalPauseError
      const latched = signalWorkerInterrupt(
        ctrl,
        isApprovalPause ? INTERRUPT_APPROVAL_PAUSE : INTERRUPT_ABORT
      )
      settle(buildInterruptedResult(latched, 'Code execution aborted.', 'aborted'))
    } else if (!settled) {
      const leaseMessage: LeaseStartMessage =
        normalized.deterministic !== undefined
          ? {
              type: 'lease_start',
              leaseId,
              code,
              manifest: validatedManifest,
              limits: normalized,
              deterministic: normalized.deterministic,
              fingerprint,
              controlBuffer,
              port: workerPort
            }
          : {
              type: 'lease_start',
              leaseId,
              code,
              manifest: validatedManifest,
              limits: normalized,
              fingerprint,
              controlBuffer,
              port: workerPort
            }
      try {
        budgetTimer.start()
        worker.postMessage(leaseMessage, [workerPort])
        workerPortTransferred = true
      } catch (error) {
        settle(
          makeExecutionErrorResult({
            error: extractErrorMessage(error, 'Failed to start QuickJS worker lease.'),
            errorKind: 'runtime',
            consoleOutput: hostConsoleBuffer.getOutput(),
            consoleTruncated: hostConsoleBuffer.isTruncated(),
            rpcCalls,
            durationMs: Date.now() - startedAt,
            fingerprint
          })
        )
      }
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
    if (!workerPortTransferred) {
      workerPort.close()
    }
  }
}

export {
  buildTypeScriptWorkerBootstrap,
  type CodeModeWorkerConsoleEvent,
  DEFAULT_TERMINATE_GRACE_MS,
  type ExecuteWorkerLeaseInput,
  executeWorkerLease,
  type ResolvedWorkerEntry,
  resolveWorkerEntry,
  spawnCodeModeWorker,
  terminateWorkerQuietly,
  type WorkerLeaseExecutionOutcome
}
