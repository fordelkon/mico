import { createHash } from 'node:crypto'
import type { JsonObject, JsonValue } from '@mico/ai-providers'

import {
  type CodeModeDeterministicConfig,
  type CodeModeErrorKind,
  type CodeModeExecutionLimits,
  type CodeModeHostBridge,
  type CodeModeRpcRequest,
  type CodeModeSandboxExecutor,
  computeCodeModeRuntimeFingerprint
} from './code-mode-executor'

const DEFAULT_MAX_REPLAY_EPOCHS = 8
const DEFAULT_DETERMINISTIC_SEED = 0x51a7f3c9
const DEFAULT_DETERMINISTIC_EPOCH_MS = 1_700_000_000_000

type CodeModeReplayPhase =
  | 'idle'
  | 'running'
  | 'paused_approval'
  | 'replaying'
  | 'completed'
  | 'denied'
  | 'failed'
  | 'interrupted'

type CodeModeReplayErrorKind = CodeModeErrorKind | 'denied' | 'divergence'

type CodeModeReplayTaint = {
  privateRead: boolean
  untrustedIngested: boolean
}

type CodeModeReplayTaintInput = {
  readonly privateRead?: boolean
  readonly untrustedIngested?: boolean
}

type CodeModeReplayEntry = {
  readonly seq: number
  readonly requestDigest: string
  readonly request: CodeModeRpcRequest
  readonly value: JsonValue
  readonly isError: boolean
}

type CodeModePendingApprovalStep = {
  readonly seq: number
  readonly requestDigest: string
  readonly request: CodeModeRpcRequest
  readonly reason?: string
}

/**
 * Durable/in-memory `cm_log` state aligned with `models/CodeModeApprovalReplay.tla`.
 *
 * Invariants preserved across epochs and crash recovery:
 * - `LogNeverShrinks`: `entries` is strictly append-only (1-indexed contiguous `seq`).
 * - `NoSilentTaintDowngrade`: `taint` latches monotonically `false -> true`.
 * - `CrashLeavesNoOrphanPending`: `pendingStep` is set iff `phase === 'paused_approval'`.
 */
type CodeModeReplayLog = {
  phase: CodeModeReplayPhase
  epoch: number
  readonly maxEpochs: number
  readonly fingerprint: string
  readonly deterministic: CodeModeDeterministicConfig
  readonly entries: CodeModeReplayEntry[]
  pendingStep?: CodeModePendingApprovalStep
  readonly approvedSteps: Map<number, string>
  readonly deniedSteps: Map<number, string>
  readonly taint: CodeModeReplayTaint
}

type NormalizedApprovalCheck = {
  readonly needsApproval: boolean
  readonly reason?: string
}

type CodeModeApprovalCheckResult = boolean | NormalizedApprovalCheck

interface CodeModeReplayBridge extends CodeModeHostBridge {
  /**
   * Optional pre-execution approval predicate. Returning `true` or `{ needsApproval: true, reason }`
   * pauses and tears down the ephemeral QuickJS VM BEFORE invoking `invoke()`, upholding
   * `NoSideEffectBeforeApproval`.
   */
  needsApproval?: (
    request: CodeModeRpcRequest,
    context: { readonly seq: number; readonly requestDigest: string }
  ) => CodeModeApprovalCheckResult | Promise<CodeModeApprovalCheckResult>
  /**
   * Optional taint classifier applied when a live RPC commits so monotonic taint
   * latches durably into `cm_log`.
   */
  classifyTaint?: (request: CodeModeRpcRequest) => CodeModeReplayTaintInput | undefined
}

type CodeModeReplayOptions = {
  readonly limits?: CodeModeExecutionLimits
  readonly signal: AbortSignal
  readonly replayLog?: CodeModeReplayLog
  readonly maxEpochs?: number
  readonly deterministic?: CodeModeDeterministicConfig
  readonly initialTaint?: CodeModeReplayTaintInput
  readonly requestStepApproval?: (
    step: CodeModePendingApprovalStep,
    signal: AbortSignal
  ) => Promise<boolean>
}

type CodeModeReplayResult = {
  readonly ok: boolean
  readonly phase: CodeModeReplayPhase
  readonly value?: JsonValue
  readonly error?: string
  readonly errorKind?: CodeModeReplayErrorKind
  readonly consoleOutput: string
  readonly consoleTruncated: boolean
  readonly rpcCalls: number
  readonly liveRpcCalls: number
  readonly replayedRpcCalls: number
  readonly epochsRun: number
  readonly durationMs: number
  readonly log: CodeModeReplayLog
}

class CodeModeApprovalPauseError extends Error {
  readonly request: CodeModeRpcRequest
  readonly reason?: string

  constructor(request: CodeModeRpcRequest, reason?: string) {
    super(reason ?? `Approval required before executing ${request.namespace}.${request.method}.`)
    this.name = 'CodeModeApprovalPauseError'
    this.request = request
    if (reason !== undefined) this.reason = reason
  }
}

class CodeModeReplayDivergenceError extends Error {
  readonly seq: number
  readonly expectedDigest: string
  readonly actualDigest: string

  constructor(message: string, seq: number, expectedDigest: string, actualDigest: string) {
    super(message)
    this.name = 'CodeModeReplayDivergenceError'
    this.seq = seq
    this.expectedDigest = expectedDigest
    this.actualDigest = actualDigest
  }
}

function isPlainJsonObject(value: JsonValue): value is JsonObject {
  return Object.prototype.toString.call(value) === '[object Object]'
}

function isJsonString(value: JsonValue): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function canonicalizeJsonValue(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeJsonValue).join(',')}]`
  }
  if (isPlainJsonObject(value)) {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalizeJsonValue(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function normalizeRequestAsJson(request: CodeModeRpcRequest): JsonObject {
  if (request.namespace === 'ws') {
    return { namespace: request.namespace, method: request.method, args: request.args }
  }
  if (request.namespace === 'obs') {
    if (request.method === 'search') {
      const normalized: JsonObject = {
        namespace: request.namespace,
        method: request.method,
        query: request.query
      }
      if (request.limit !== undefined) normalized.limit = request.limit
      return normalized
    }
    if (request.method === 'readLines') {
      return {
        namespace: request.namespace,
        method: request.method,
        handle: request.handle,
        start: request.start,
        end: request.end
      }
    }
    return {
      namespace: request.namespace,
      method: request.method,
      handle: request.handle,
      pattern: request.pattern
    }
  }
  if (request.namespace === 'mem' || request.namespace === 'skills') {
    return { namespace: request.namespace, method: request.method, args: request.args }
  }
  if (request.method === 'search') {
    return { namespace: request.namespace, method: request.method, args: request.args }
  }
  return {
    namespace: request.namespace,
    method: request.method,
    serverId: request.serverId,
    tool: request.tool,
    args: request.args
  }
}

/**
 * Computes a collision-resistant canonical SHA-256 digest of a `CodeModeRpcRequest`
 * so `cm_log` replay verifies exact RPC identity and argument equality.
 */
function computeRpcRequestDigest(request: CodeModeRpcRequest): string {
  const canonical = canonicalizeJsonValue(normalizeRequestAsJson(request))
  return createHash('sha256').update(canonical).digest('hex')
}

function defaultTaintForRequest(request: CodeModeRpcRequest): CodeModeReplayTaintInput | undefined {
  if (request.namespace === 'ws' && (request.method === 'read' || request.method === 'grep')) {
    return { privateRead: true }
  }
  if (request.namespace === 'obs' || request.namespace === 'mem') {
    return { privateRead: true }
  }
  if (request.namespace === 'mcp' && request.method === 'call') {
    return { untrustedIngested: true }
  }
  return undefined
}

function latchMonotonicTaint(
  target: CodeModeReplayTaint,
  update: CodeModeReplayTaintInput | undefined
): void {
  if (update === undefined) return
  if (update.privateRead === true) target.privateRead = true
  if (update.untrustedIngested === true) target.untrustedIngested = true
}

function normalizeApprovalCheck(result: CodeModeApprovalCheckResult): NormalizedApprovalCheck {
  if (result === true) return { needsApproval: true }
  if (result === false) return { needsApproval: false }
  return result
}

type CreateReplayLogOptions = {
  readonly limits?: CodeModeExecutionLimits
  readonly runtimeKind?: string
  readonly deterministic?: CodeModeDeterministicConfig
  readonly maxEpochs?: number
  readonly initialTaint?: CodeModeReplayTaintInput
}

function resolveDeterministicConfig(
  limits: CodeModeExecutionLimits | undefined,
  explicit: CodeModeDeterministicConfig | undefined
): CodeModeDeterministicConfig {
  const chosen = explicit ?? limits?.deterministic
  return {
    seed: Math.trunc(chosen?.seed ?? DEFAULT_DETERMINISTIC_SEED) >>> 0,
    baseEpochMs: Math.trunc(chosen?.baseEpochMs ?? DEFAULT_DETERMINISTIC_EPOCH_MS)
  }
}

function createCodeModeReplayLog(options: CreateReplayLogOptions = {}): CodeModeReplayLog {
  const deterministic = resolveDeterministicConfig(options.limits, options.deterministic)
  const effectiveLimits: CodeModeExecutionLimits = {
    ...options.limits,
    deterministic,
    pauseTimeoutDuringRpc: options.limits?.pauseTimeoutDuringRpc ?? true
  }
  const fingerprint = computeCodeModeRuntimeFingerprint(effectiveLimits, options.runtimeKind)
  const maxEpochs = Math.max(1, Math.trunc(options.maxEpochs ?? DEFAULT_MAX_REPLAY_EPOCHS))
  return {
    phase: 'idle',
    epoch: 0,
    maxEpochs,
    fingerprint,
    deterministic,
    entries: [],
    approvedSteps: new Map<number, string>(),
    deniedSteps: new Map<number, string>(),
    taint: {
      privateRead: options.initialTaint?.privateRead === true,
      untrustedIngested: options.initialTaint?.untrustedIngested === true
    }
  }
}

/**
 * Models `CrashRecover` from `CodeModeApprovalReplay.tla`:
 * clears any orphan `pendingStep` and moves active phases to `'interrupted'`
 * without shrinking `cm_log` entries or downgrading monotonic taint.
 */
function recoverCodeModeReplayLog(log: CodeModeReplayLog): CodeModeReplayLog {
  if (log.phase === 'running' || log.phase === 'paused_approval' || log.phase === 'replaying') {
    log.phase = 'interrupted'
    log.pendingStep = undefined
  }
  return log
}

/**
 * Executes a Code-Mode program under the `cm_log` Pause-Teardown-Replay state machine
 * verified by `models/CodeModeApprovalReplay.tla`:
 *
 * 1. Runs each epoch inside a fresh stateless deterministic QuickJS VM.
 * 2. When a live RPC requires approval, immediately aborts and tears down the ephemeral VM
 *    before requesting human consent (holding zero VM memory and zero active timeout timers).
 * 3. On denial, records the denied step and terminates without executing the side effect.
 * 4. On approval, spins up a fresh VM epoch and replays committed `cm_log` entries directly
 *    without re-executing host side effects, failing closed immediately on any digest or
 *    runtime fingerprint divergence.
 * 5. Preserves monotonic IFC taint (`privateRead`, `untrustedIngested`) across all epochs
 *    and crash recovery boundaries.
 */
async function executeWithApprovalReplay(
  code: string,
  executor: CodeModeSandboxExecutor,
  bridge: CodeModeReplayBridge,
  options: CodeModeReplayOptions
): Promise<CodeModeReplayResult> {
  const startedAt = Date.now()
  const { signal } = options

  const log: CodeModeReplayLog =
    options.replayLog ??
    createCodeModeReplayLog({
      limits: options.limits,
      runtimeKind: executor.runtimeKind,
      deterministic: options.deterministic,
      maxEpochs: options.maxEpochs,
      initialTaint: options.initialTaint
    })

  // Monotonic taint merge: incoming initialTaint can only latch false -> true, never downgrade.
  latchMonotonicTaint(log.taint, options.initialTaint)

  const deterministicLimits: CodeModeExecutionLimits = {
    ...options.limits,
    deterministic: log.deterministic,
    pauseTimeoutDuringRpc: options.limits?.pauseTimeoutDuringRpc ?? true
  }
  const expectedFingerprint = computeCodeModeRuntimeFingerprint(
    deterministicLimits,
    executor.runtimeKind
  )

  const makeFailure = (
    phase: CodeModeReplayPhase,
    error: string,
    errorKind: CodeModeReplayErrorKind,
    stats: {
      readonly consoleOutput: string
      readonly consoleTruncated: boolean
      readonly rpcCalls: number
      readonly liveRpcCalls: number
      readonly replayedRpcCalls: number
      readonly epochsRun: number
    }
  ): CodeModeReplayResult => {
    log.pendingStep = undefined
    log.phase = phase
    return {
      ok: false,
      phase,
      error,
      errorKind,
      consoleOutput: stats.consoleOutput,
      consoleTruncated: stats.consoleTruncated,
      rpcCalls: stats.rpcCalls,
      liveRpcCalls: stats.liveRpcCalls,
      replayedRpcCalls: stats.replayedRpcCalls,
      epochsRun: stats.epochsRun,
      durationMs: Date.now() - startedAt,
      log
    }
  }

  let totalLiveRpcCalls = 0
  let totalReplayedRpcCalls = 0
  let epochsRun = 0
  let lastConsoleOutput = ''
  let lastConsoleTruncated = false
  let lastEpochRpcCalls = 0

  if (log.fingerprint !== expectedFingerprint) {
    return makeFailure(
      'failed',
      `Replay runtime fingerprint mismatch (expected ${log.fingerprint}, got ${expectedFingerprint}).`,
      'divergence',
      {
        consoleOutput: '',
        consoleTruncated: false,
        rpcCalls: 0,
        liveRpcCalls: 0,
        replayedRpcCalls: 0,
        epochsRun: 0
      }
    )
  }

  if (signal.aborted) {
    return makeFailure('interrupted', 'Code execution aborted.', 'aborted', {
      consoleOutput: '',
      consoleTruncated: false,
      rpcCalls: 0,
      liveRpcCalls: 0,
      replayedRpcCalls: 0,
      epochsRun: 0
    })
  }

  // Transition initial or crash-recovered phase into the first runnable epoch.
  if (log.phase === 'idle') {
    if (log.epoch >= log.maxEpochs) {
      return makeFailure(
        'failed',
        `Maximum replay epochs (${log.maxEpochs}) exceeded.`,
        'runtime',
        {
          consoleOutput: '',
          consoleTruncated: false,
          rpcCalls: 0,
          liveRpcCalls: 0,
          replayedRpcCalls: 0,
          epochsRun: 0
        }
      )
    }
    log.epoch += 1
    log.phase = log.entries.length > 0 ? 'replaying' : 'running'
  } else if (log.phase === 'interrupted') {
    if (log.epoch >= log.maxEpochs) {
      return makeFailure(
        'failed',
        `Maximum replay epochs (${log.maxEpochs}) exceeded during crash recovery.`,
        'runtime',
        {
          consoleOutput: '',
          consoleTruncated: false,
          rpcCalls: 0,
          liveRpcCalls: 0,
          replayedRpcCalls: 0,
          epochsRun: 0
        }
      )
    }
    log.pendingStep = undefined
    log.epoch += 1
    log.phase = log.entries.length > 0 ? 'replaying' : 'running'
  } else if (log.phase === 'paused_approval' && log.pendingStep !== undefined) {
    // Allow resuming directly from a persisted paused_approval state by requesting consent first.
    const stepToDecide = log.pendingStep
    if (options.requestStepApproval === undefined) {
      log.deniedSteps.set(stepToDecide.seq, stepToDecide.requestDigest)
      return makeFailure(
        'denied',
        `Approval required for step ${stepToDecide.seq} (${stepToDecide.request.namespace}.${stepToDecide.request.method}), but no approval handler is configured.`,
        'denied',
        {
          consoleOutput: '',
          consoleTruncated: false,
          rpcCalls: 0,
          liveRpcCalls: 0,
          replayedRpcCalls: 0,
          epochsRun: 0
        }
      )
    }
    let approved: boolean
    try {
      approved = await options.requestStepApproval(stepToDecide, signal)
    } catch {
      return makeFailure('interrupted', 'Approval request was interrupted.', 'aborted', {
        consoleOutput: '',
        consoleTruncated: false,
        rpcCalls: 0,
        liveRpcCalls: 0,
        replayedRpcCalls: 0,
        epochsRun: 0
      })
    }
    if (signal.aborted) {
      return makeFailure('interrupted', 'Code execution aborted during approval wait.', 'aborted', {
        consoleOutput: '',
        consoleTruncated: false,
        rpcCalls: 0,
        liveRpcCalls: 0,
        replayedRpcCalls: 0,
        epochsRun: 0
      })
    }
    if (!approved) {
      log.deniedSteps.set(stepToDecide.seq, stepToDecide.requestDigest)
      return makeFailure(
        'denied',
        `Permission denied for step ${stepToDecide.seq} (${stepToDecide.request.namespace}.${stepToDecide.request.method}).`,
        'denied',
        {
          consoleOutput: '',
          consoleTruncated: false,
          rpcCalls: 0,
          liveRpcCalls: 0,
          replayedRpcCalls: 0,
          epochsRun: 0
        }
      )
    }
    if (log.epoch >= log.maxEpochs) {
      return makeFailure(
        'failed',
        `Maximum replay epochs (${log.maxEpochs}) exceeded.`,
        'runtime',
        {
          consoleOutput: '',
          consoleTruncated: false,
          rpcCalls: 0,
          liveRpcCalls: 0,
          replayedRpcCalls: 0,
          epochsRun: 0
        }
      )
    }
    log.approvedSteps.set(stepToDecide.seq, stepToDecide.requestDigest)
    log.pendingStep = undefined
    log.epoch += 1
    log.phase = log.entries.length > 0 ? 'replaying' : 'running'
  } else if (log.phase === 'denied' || log.phase === 'failed' || log.phase === 'completed') {
    return makeFailure(
      log.phase,
      `Cannot execute replay log in terminal phase "${log.phase}".`,
      log.phase === 'denied' ? 'denied' : 'runtime',
      {
        consoleOutput: '',
        consoleTruncated: false,
        rpcCalls: 0,
        liveRpcCalls: 0,
        replayedRpcCalls: 0,
        epochsRun: 0
      }
    )
  }

  for (;;) {
    if (signal.aborted) {
      return makeFailure('interrupted', 'Code execution aborted.', 'aborted', {
        consoleOutput: lastConsoleOutput,
        consoleTruncated: lastConsoleTruncated,
        rpcCalls: lastEpochRpcCalls,
        liveRpcCalls: totalLiveRpcCalls,
        replayedRpcCalls: totalReplayedRpcCalls,
        epochsRun
      })
    }

    epochsRun += 1
    const entriesAtEpochStart = log.entries.length
    const epochAbortController = new AbortController()
    const onCallerAbort = (): void => {
      epochAbortController.abort()
    }
    signal.addEventListener('abort', onCallerAbort, { once: true })

    let epochRpcSeq = 0
    let pausedStep: CodeModePendingApprovalStep | undefined
    let deniedStepError: string | undefined
    let divergenceError: CodeModeReplayDivergenceError | undefined

    // Buffer live completions so cm_log commits strictly in contiguous ascending seq order.
    const pendingLiveCommits = new Map<number, CodeModeReplayEntry>()
    const inFlightLiveCommits: Promise<void>[] = []
    let preDispatchGate: Promise<void> = Promise.resolve()

    const flushCommittedPrefix = (): void => {
      while (pendingLiveCommits.has(log.entries.length + 1)) {
        const nextSeq = log.entries.length + 1
        const entry = pendingLiveCommits.get(nextSeq)
        if (entry === undefined) break
        pendingLiveCommits.delete(nextSeq)
        log.entries.push(entry)
      }
    }

    const runSerializedGate = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = preDispatchGate.then(fn, fn)
      preDispatchGate = next.then(
        () => undefined,
        () => undefined
      )
      return next
    }

    const triggerPause = (step: CodeModePendingApprovalStep): never => {
      if (pausedStep === undefined) {
        pausedStep = step
        log.pendingStep = step
        log.phase = 'paused_approval'
        epochAbortController.abort()
      }
      throw new CodeModeApprovalPauseError(step.request, step.reason)
    }

    const triggerDivergence = (
      message: string,
      seq: number,
      expectedDigest: string,
      actualDigest: string
    ): never => {
      const err = new CodeModeReplayDivergenceError(message, seq, expectedDigest, actualDigest)
      if (divergenceError === undefined) {
        divergenceError = err
        log.pendingStep = undefined
        log.phase = 'failed'
        epochAbortController.abort()
      }
      throw err
    }

    const replayBridge: CodeModeHostBridge = {
      async invoke(request: CodeModeRpcRequest): Promise<JsonValue> {
        const seq = epochRpcSeq + 1
        epochRpcSeq = seq
        const requestDigest = computeRpcRequestDigest(request)

        const decision = await runSerializedGate(async () => {
          if (divergenceError !== undefined) {
            throw divergenceError
          }
          if (pausedStep !== undefined) {
            throw new CodeModeApprovalPauseError(request, pausedStep.reason)
          }
          if (deniedStepError !== undefined) {
            throw new Error(deniedStepError)
          }
          if (epochAbortController.signal.aborted || signal.aborted) {
            throw new Error('Code execution aborted.')
          }

          // Phase 1: Deterministic replay from cm_log without re-executing host side effects.
          if (seq <= log.entries.length) {
            const logged = log.entries[seq - 1]
            if (logged.requestDigest !== requestDigest) {
              triggerDivergence(
                `Replay divergence at RPC #${seq}: expected ${logged.request.namespace}.${logged.request.method} (${logged.requestDigest.slice(0, 12)}), got ${request.namespace}.${request.method} (${requestDigest.slice(0, 12)}).`,
                seq,
                logged.requestDigest,
                requestDigest
              )
            }
            totalReplayedRpcCalls += 1
            return { kind: 'replay' as const, entry: logged }
          }

          // Phase 2: Reached first uncommitted step -> resume live execution.
          if (log.phase === 'replaying') {
            log.phase = 'running'
          }

          // Verify prior denial / approval bindings for this step index.
          const deniedDigest = log.deniedSteps.get(seq)
          if (deniedDigest !== undefined) {
            deniedStepError = `Permission previously denied for step ${seq} (${request.namespace}.${request.method}).`
            epochAbortController.abort()
            throw new Error(deniedStepError)
          }

          const approvedDigest = log.approvedSteps.get(seq)
          if (approvedDigest !== undefined && approvedDigest !== requestDigest) {
            triggerDivergence(
              `Replay approval divergence at RPC #${seq}: approved digest ${approvedDigest.slice(0, 12)} does not match ${request.namespace}.${request.method} (${requestDigest.slice(0, 12)}).`,
              seq,
              approvedDigest,
              requestDigest
            )
          }

          if (approvedDigest === undefined && bridge.needsApproval !== undefined) {
            const check = normalizeApprovalCheck(
              await bridge.needsApproval(request, { seq, requestDigest })
            )
            if (check.needsApproval) {
              const step: CodeModePendingApprovalStep =
                check.reason !== undefined
                  ? { seq, requestDigest, request, reason: check.reason }
                  : { seq, requestDigest, request }
              triggerPause(step)
            }
          }

          // Latch monotonic taint pessimistically before dispatching live host RPC.
          const taintUpdate =
            bridge.classifyTaint !== undefined
              ? bridge.classifyTaint(request)
              : defaultTaintForRequest(request)
          latchMonotonicTaint(log.taint, taintUpdate)
          totalLiveRpcCalls += 1
          return { kind: 'live' as const }
        })

        if (decision.kind === 'replay') {
          if (decision.entry.isError) {
            const errMessage = isJsonString(decision.entry.value)
              ? decision.entry.value
              : JSON.stringify(decision.entry.value)
            throw new Error(errMessage)
          }
          return decision.entry.value
        }

        // Execute live host RPC using caller signal so earlier in-flight RPCs can finish
        // committing to cm_log cleanly if a later concurrent step triggers approval pause.
        let settleCommit!: () => void
        const commitPromise = new Promise<void>((resolve) => {
          settleCommit = resolve
        })
        inFlightLiveCommits.push(commitPromise)

        try {
          const value = await bridge.invoke(request, signal)
          pendingLiveCommits.set(seq, {
            seq,
            requestDigest,
            request,
            value,
            isError: false
          })
          flushCommittedPrefix()
          return value
        } catch (error) {
          if (error instanceof CodeModeApprovalPauseError) {
            // Undo live call counter because the host bridge paused BEFORE executing the side effect.
            totalLiveRpcCalls = Math.max(0, totalLiveRpcCalls - 1)
            const step: CodeModePendingApprovalStep =
              error.reason !== undefined
                ? { seq, requestDigest, request, reason: error.reason }
                : { seq, requestDigest, request }
            triggerPause(step)
          }
          if (signal.aborted) {
            throw error
          }
          const message = error instanceof Error ? error.message : 'Host RPC call failed.'
          pendingLiveCommits.set(seq, {
            seq,
            requestDigest,
            request,
            value: message,
            isError: true
          })
          flushCommittedPrefix()
          throw error
        } finally {
          settleCommit()
        }
      }
    }

    let execResult
    try {
      execResult = await executor.execute(
        code,
        replayBridge,
        deterministicLimits,
        epochAbortController.signal
      )
    } finally {
      signal.removeEventListener('abort', onCallerAbort)
    }

    // Ephemeral VM for this epoch is now completely torn down and disposed.
    // Wait for any earlier live RPCs dispatched before a pause to finish committing to cm_log.
    if (inFlightLiveCommits.length > 0) {
      await Promise.allSettled(inFlightLiveCommits)
      flushCommittedPrefix()
    }

    lastConsoleOutput = execResult.consoleOutput
    lastConsoleTruncated = execResult.consoleTruncated
    lastEpochRpcCalls = execResult.rpcCalls

    if (divergenceError !== undefined) {
      return makeFailure('failed', divergenceError.message, 'divergence', {
        consoleOutput: lastConsoleOutput,
        consoleTruncated: lastConsoleTruncated,
        rpcCalls: lastEpochRpcCalls,
        liveRpcCalls: totalLiveRpcCalls,
        replayedRpcCalls: totalReplayedRpcCalls,
        epochsRun
      })
    }

    if (deniedStepError !== undefined) {
      return makeFailure('denied', deniedStepError, 'denied', {
        consoleOutput: lastConsoleOutput,
        consoleTruncated: lastConsoleTruncated,
        rpcCalls: lastEpochRpcCalls,
        liveRpcCalls: totalLiveRpcCalls,
        replayedRpcCalls: totalReplayedRpcCalls,
        epochsRun
      })
    }

    if (pausedStep !== undefined) {
      if (signal.aborted) {
        return makeFailure('interrupted', 'Code execution aborted.', 'aborted', {
          consoleOutput: lastConsoleOutput,
          consoleTruncated: lastConsoleTruncated,
          rpcCalls: lastEpochRpcCalls,
          liveRpcCalls: totalLiveRpcCalls,
          replayedRpcCalls: totalReplayedRpcCalls,
          epochsRun
        })
      }

      if (options.requestStepApproval === undefined) {
        log.deniedSteps.set(pausedStep.seq, pausedStep.requestDigest)
        return makeFailure(
          'denied',
          `Approval required for step ${pausedStep.seq} (${pausedStep.request.namespace}.${pausedStep.request.method}), but no approval handler is configured.`,
          'denied',
          {
            consoleOutput: lastConsoleOutput,
            consoleTruncated: lastConsoleTruncated,
            rpcCalls: lastEpochRpcCalls,
            liveRpcCalls: totalLiveRpcCalls,
            replayedRpcCalls: totalReplayedRpcCalls,
            epochsRun
          }
        )
      }

      // Ephemeral QuickJS VM is already disposed; zero VM memory or timeout budget is held
      // while awaiting external human approval consent.
      let approved: boolean
      try {
        approved = await options.requestStepApproval(pausedStep, signal)
      } catch {
        return makeFailure('interrupted', 'Approval request was interrupted.', 'aborted', {
          consoleOutput: lastConsoleOutput,
          consoleTruncated: lastConsoleTruncated,
          rpcCalls: lastEpochRpcCalls,
          liveRpcCalls: totalLiveRpcCalls,
          replayedRpcCalls: totalReplayedRpcCalls,
          epochsRun
        })
      }

      if (signal.aborted) {
        return makeFailure(
          'interrupted',
          'Code execution aborted during approval wait.',
          'aborted',
          {
            consoleOutput: lastConsoleOutput,
            consoleTruncated: lastConsoleTruncated,
            rpcCalls: lastEpochRpcCalls,
            liveRpcCalls: totalLiveRpcCalls,
            replayedRpcCalls: totalReplayedRpcCalls,
            epochsRun
          }
        )
      }

      if (!approved) {
        log.deniedSteps.set(pausedStep.seq, pausedStep.requestDigest)
        return makeFailure(
          'denied',
          `Permission denied for step ${pausedStep.seq} (${pausedStep.request.namespace}.${pausedStep.request.method}).`,
          'denied',
          {
            consoleOutput: lastConsoleOutput,
            consoleTruncated: lastConsoleTruncated,
            rpcCalls: lastEpochRpcCalls,
            liveRpcCalls: totalLiveRpcCalls,
            replayedRpcCalls: totalReplayedRpcCalls,
            epochsRun
          }
        )
      }

      if (log.epoch >= log.maxEpochs) {
        return makeFailure(
          'failed',
          `Maximum replay epochs (${log.maxEpochs}) exceeded.`,
          'runtime',
          {
            consoleOutput: lastConsoleOutput,
            consoleTruncated: lastConsoleTruncated,
            rpcCalls: lastEpochRpcCalls,
            liveRpcCalls: totalLiveRpcCalls,
            replayedRpcCalls: totalReplayedRpcCalls,
            epochsRun
          }
        )
      }

      // ApproveAndBeginReplay: record approval, clear pendingStep, increment epoch, replay in fresh VM.
      log.approvedSteps.set(pausedStep.seq, pausedStep.requestDigest)
      log.pendingStep = undefined
      log.epoch += 1
      log.phase = log.entries.length > 0 ? 'replaying' : 'running'
      continue
    }

    if (signal.aborted) {
      return makeFailure('interrupted', 'Code execution aborted.', 'aborted', {
        consoleOutput: lastConsoleOutput,
        consoleTruncated: lastConsoleTruncated,
        rpcCalls: lastEpochRpcCalls,
        liveRpcCalls: totalLiveRpcCalls,
        replayedRpcCalls: totalReplayedRpcCalls,
        epochsRun
      })
    }

    // Verify full replay prefix was consumed before accepting completion.
    if (execResult.ok && epochRpcSeq < entriesAtEpochStart) {
      return makeFailure(
        'failed',
        `Replay divergence: script completed after ${epochRpcSeq} RPC(s) but cm_log contained ${entriesAtEpochStart} committed entries.`,
        'divergence',
        {
          consoleOutput: lastConsoleOutput,
          consoleTruncated: lastConsoleTruncated,
          rpcCalls: lastEpochRpcCalls,
          liveRpcCalls: totalLiveRpcCalls,
          replayedRpcCalls: totalReplayedRpcCalls,
          epochsRun
        }
      )
    }

    if (!execResult.ok) {
      const errorKind: CodeModeReplayErrorKind = execResult.errorKind ?? 'runtime'
      const failurePhase: CodeModeReplayPhase = errorKind === 'aborted' ? 'interrupted' : 'failed'
      return makeFailure(
        failurePhase,
        execResult.error ?? 'Code program execution failed.',
        errorKind,
        {
          consoleOutput: lastConsoleOutput,
          consoleTruncated: lastConsoleTruncated,
          rpcCalls: lastEpochRpcCalls,
          liveRpcCalls: totalLiveRpcCalls,
          replayedRpcCalls: totalReplayedRpcCalls,
          epochsRun
        }
      )
    }

    log.pendingStep = undefined
    log.phase = 'completed'
    const successResult: CodeModeReplayResult = {
      ok: true,
      phase: 'completed',
      consoleOutput: execResult.consoleOutput,
      consoleTruncated: execResult.consoleTruncated,
      rpcCalls: execResult.rpcCalls,
      liveRpcCalls: totalLiveRpcCalls,
      replayedRpcCalls: totalReplayedRpcCalls,
      epochsRun,
      durationMs: Date.now() - startedAt,
      log
    }
    if (execResult.value !== undefined) {
      return { ...successResult, value: execResult.value }
    }
    return successResult
  }
}

export {
  type CodeModeApprovalCheckResult,
  CodeModeApprovalPauseError,
  type CodeModePendingApprovalStep,
  type CodeModeReplayBridge,
  CodeModeReplayDivergenceError,
  type CodeModeReplayEntry,
  type CodeModeReplayErrorKind,
  type CodeModeReplayLog,
  type CodeModeReplayOptions,
  type CodeModeReplayPhase,
  type CodeModeReplayResult,
  type CodeModeReplayTaint,
  type CodeModeReplayTaintInput,
  type CreateReplayLogOptions,
  computeRpcRequestDigest,
  createCodeModeReplayLog,
  DEFAULT_DETERMINISTIC_EPOCH_MS,
  DEFAULT_DETERMINISTIC_SEED,
  DEFAULT_MAX_REPLAY_EPOCHS,
  executeWithApprovalReplay,
  recoverCodeModeReplayLog
}
