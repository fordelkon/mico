import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { ApprovalGrantRequest, PermissionSessionRule } from '@mico/protocol'

import { CodeModeApprovalPauseError, CodeModeReplayDivergenceError } from '../contracts/errors'
import {
  type CodeModeDeterministicConfig,
  type CodeModeErrorKind,
  type CodeModeExecutionLimits,
  type CodeModeHostBridge,
  type CodeModeSandboxExecutor,
  isJsonString,
  resolveNormalizedLimits
} from '../contracts/limits'
import { computeCodeModeRuntimeFingerprint } from '../contracts/preludes'
import { type CodeModeUnifiedRpcRequest, formatRpcRequestLabel } from '../contracts/rpc'
import type { CodeModeReplayTaint, CodeModeStorePort } from '../ports/store'
import {
  applyTaint,
  type CodeModeApprovedStepRecord,
  type CodeModePendingApprovalStep,
  type CodeModeReplayEntry,
  type CodeModeReplayLog,
  type CodeModeReplayPhase,
  type CodeModeReplayTaintInput,
  computeRpcRequestDigest,
  createCodeModeReplayLog,
  defaultTaintForRequest,
  normalizeReplayOrder
} from './log'
import {
  createWorkingStoreOverlay,
  executeTransactionalStoreOp,
  type WorkingStoreOverlay
} from './store-transaction'

type NormalizedApprovalCheck = {
  readonly needsApproval: boolean
  readonly reason?: string
}

type CodeModeApprovalCheckResult = boolean | NormalizedApprovalCheck

type CodeModeStepApprovalDecision =
  | {
      readonly approved: true
      readonly modifiedInput?: JsonObject
      readonly sessionRule?: PermissionSessionRule
      readonly grant?: ApprovalGrantRequest
    }
  | {
      readonly approved: false
      readonly feedback?: string
    }

type CodeModeStepApprovalOutcome = boolean | CodeModeStepApprovalDecision

type CodeModeReplayInvokeContext = {
  readonly seq: number
  readonly requestDigest: string
  readonly preApproved?: CodeModeApprovedStepRecord
}

interface CodeModeReplayBridge extends CodeModeHostBridge {
  invoke(
    request: CodeModeUnifiedRpcRequest,
    signal: AbortSignal,
    context?: CodeModeReplayInvokeContext
  ): Promise<JsonValue>
  /**
   * Optional pre-execution approval predicate. Returning `true` or `{ needsApproval: true, reason }`
   * pauses and tears down the ephemeral QuickJS VM BEFORE invoking `invoke()`, upholding
   * `NoSideEffectBeforeApproval`.
   */
  needsApproval?: (
    request: CodeModeUnifiedRpcRequest,
    context: {
      readonly seq: number
      readonly requestDigest: string
      readonly taint: CodeModeReplayTaint
    }
  ) => CodeModeApprovalCheckResult | Promise<CodeModeApprovalCheckResult>
  /**
   * Optional taint classifier applied when a live RPC commits so monotonic taint
   * latches durably into `cm_log`.
   */
  classifyTaint?: (request: CodeModeUnifiedRpcRequest) => CodeModeReplayTaintInput | undefined
}

type CodeModeReplayLifecycleHooks = {
  readonly onEpochStart?: (epoch: number, phase: CodeModeReplayPhase) => void
  readonly onApprovalPaused?: (step: CodeModePendingApprovalStep, epoch: number) => void
  readonly onRpcReplayed?: (entry: CodeModeReplayEntry, epoch: number) => void
}

type CodeModeReplayOptions = {
  readonly limits?: CodeModeExecutionLimits
  readonly signal: AbortSignal
  readonly replayLog?: CodeModeReplayLog
  readonly maxEpochs?: number
  readonly deterministic?: CodeModeDeterministicConfig
  readonly initialTaint?: CodeModeReplayTaintInput
  readonly store?: CodeModeStorePort
  readonly hooks?: CodeModeReplayLifecycleHooks
  readonly requestStepApproval?: (
    step: CodeModePendingApprovalStep,
    signal: AbortSignal
  ) => Promise<CodeModeStepApprovalOutcome>
}

type CodeModeReplayErrorKind = CodeModeErrorKind | 'denied' | 'divergence'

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

type MutableApprovedStepRecord = {
  requestDigest: string
  modifiedInput?: CodeModeApprovedStepRecord['modifiedInput']
  sessionRule?: CodeModeApprovedStepRecord['sessionRule']
  grant?: CodeModeApprovedStepRecord['grant']
}

function normalizeApprovalCheck(result: CodeModeApprovalCheckResult): NormalizedApprovalCheck {
  if (result === true) return { needsApproval: true }
  if (result === false) return { needsApproval: false }
  return result
}

function normalizeStepApprovalOutcome(
  outcome: CodeModeStepApprovalOutcome
): CodeModeStepApprovalDecision {
  if (outcome === true) return { approved: true }
  if (outcome === false) return { approved: false }
  return outcome
}

function applyModifiedInputToRequest(
  request: CodeModeUnifiedRpcRequest,
  approved: CodeModeApprovedStepRecord | undefined
): CodeModeUnifiedRpcRequest {
  if (approved?.modifiedInput === undefined) return request
  if (request.kind === 'tool') {
    return {
      ...request,
      args: approved.modifiedInput
    }
  }
  return request
}

/**
 * Executes a Code-Mode program under the `cm_log` Pause-Teardown-Replay state machine
 * verified by `models/CodeModeApprovalReplay.tla` and `models/CodeModeReplyOrder.tla`:
 *
 * 1. Runs each epoch inside a fresh stateless deterministic QuickJS VM (Worker or embedded).
 * 2. When a live RPC requires approval, immediately aborts and tears down the ephemeral VM
 *    before requesting human consent (holding zero VM memory and zero active timeout timers).
 * 3. On denial, discards any buffered store mutations (`NoDirtyStoreOnPauseOrDeny`), records
 *    the denied step, and terminates without executing the side effect.
 * 4. On approval (including `user_modified` input edits), spins up a fresh VM epoch and replays
 *    committed `cm_log` entries directly without re-executing host side effects, failing closed
 *    immediately on any digest or runtime fingerprint divergence.
 * 5. Buffers `store.set` / `store.delete` mutations per run and commits atomically via
 *    `store.applyBatch(...)` ONLY on successful completion.
 * 6. Preserves monotonic IFC taint (`privateRead`, `untrustedIngested`) across all epochs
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
  applyTaint(log, options.initialTaint)

  const deterministicLimits: CodeModeExecutionLimits = {
    ...options.limits,
    deterministic: log.deterministic,
    pauseTimeoutDuringRpc: options.limits?.pauseTimeoutDuringRpc ?? true
  }
  const expectedFingerprint = computeCodeModeRuntimeFingerprint(
    deterministicLimits,
    executor.runtimeKind
  )
  const { timeoutMs } = resolveNormalizedLimits(deterministicLimits)

  let totalLiveRpcCalls = 0
  let totalReplayedRpcCalls = 0
  let epochsRun = 0
  let lastConsoleOutput = ''
  let lastConsoleTruncated = false
  let lastEpochRpcCalls = 0
  let workingStore: WorkingStoreOverlay | undefined

  const ensureWorkingStore = async (): Promise<WorkingStoreOverlay | undefined> => {
    if (options.store === undefined) return undefined
    if (workingStore === undefined) {
      workingStore = await createWorkingStoreOverlay(options.store, log.storeBuffer)
    }
    return workingStore
  }

  const makeFailure = (
    phase: CodeModeReplayPhase,
    error: string,
    errorKind: CodeModeReplayErrorKind
  ): CodeModeReplayResult => {
    log.pendingStep = undefined
    log.phase = phase
    if (phase === 'denied' || phase === 'failed') {
      // NoDirtyStoreOnPauseOrDeny: discard uncommitted store mutations on terminal failure/denial.
      log.storeBuffer.length = 0
    }
    return {
      ok: false,
      phase,
      error,
      errorKind,
      consoleOutput: lastConsoleOutput,
      consoleTruncated: lastConsoleTruncated,
      rpcCalls: lastEpochRpcCalls,
      liveRpcCalls: totalLiveRpcCalls,
      replayedRpcCalls: totalReplayedRpcCalls,
      epochsRun,
      durationMs: Date.now() - startedAt,
      log
    }
  }

  /**
   * Requests external consent for a paused step (with zero live VM held) and either
   * returns a terminal failure result or advances the log to the next replay epoch.
   */
  const resolveApprovalAndAdvance = async (
    stepToDecide: CodeModePendingApprovalStep
  ): Promise<CodeModeReplayResult | null> => {
    if (log.epoch >= log.maxEpochs) {
      return makeFailure('failed', `Maximum replay epochs (${log.maxEpochs}) exceeded.`, 'runtime')
    }
    options.hooks?.onApprovalPaused?.(stepToDecide, log.epoch)
    const label = formatRpcRequestLabel(stepToDecide.request)
    if (options.requestStepApproval === undefined) {
      log.deniedSteps.set(stepToDecide.seq, stepToDecide.requestDigest)
      return makeFailure(
        'denied',
        `Approval required for step ${stepToDecide.seq} (${label}), but no approval handler is configured.`,
        'denied'
      )
    }
    let rawOutcome: CodeModeStepApprovalOutcome
    try {
      rawOutcome = await options.requestStepApproval(stepToDecide, signal)
    } catch {
      return makeFailure('interrupted', 'Approval request was interrupted.', 'aborted')
    }
    if (signal.aborted) {
      return makeFailure('interrupted', 'Code execution aborted during approval wait.', 'aborted')
    }
    const decision = normalizeStepApprovalOutcome(rawOutcome)
    if (!decision.approved) {
      log.deniedSteps.set(stepToDecide.seq, stepToDecide.requestDigest)
      const feedbackClause = decision.feedback?.trim()
        ? ` User feedback: ${decision.feedback.trim()}`
        : ''
      return makeFailure(
        'denied',
        `Permission denied for step ${stepToDecide.seq} (${label}).${feedbackClause}`,
        'denied'
      )
    }
    // ApproveAndBeginReplay / ApproveWithModification: bind approval record to original digest.
    const record: MutableApprovedStepRecord = {
      requestDigest: stepToDecide.requestDigest
    }
    if (decision.modifiedInput !== undefined) record.modifiedInput = decision.modifiedInput
    if (decision.sessionRule !== undefined) record.sessionRule = decision.sessionRule
    if (decision.grant !== undefined) record.grant = decision.grant

    log.approvedSteps.set(stepToDecide.seq, record)
    log.pendingStep = undefined
    log.epoch += 1
    log.phase = log.entries.length > 0 ? 'replaying' : 'running'
    return null
  }

  if (log.fingerprint !== expectedFingerprint) {
    return makeFailure(
      'failed',
      `Replay runtime fingerprint mismatch (expected ${log.fingerprint}, got ${expectedFingerprint}).`,
      'divergence'
    )
  }

  if (signal.aborted) {
    return makeFailure('interrupted', 'Code execution aborted.', 'aborted')
  }
  if (!normalizeReplayOrder(log.entries)) {
    return makeFailure('failed', 'Replay log has invalid request or delivery order.', 'divergence')
  }

  // Transition initial or crash-recovered phase into the first runnable epoch.
  if (log.phase === 'idle') {
    if (log.epoch >= log.maxEpochs) {
      return makeFailure('failed', `Maximum replay epochs (${log.maxEpochs}) exceeded.`, 'runtime')
    }
    log.epoch += 1
    log.phase = log.entries.length > 0 ? 'replaying' : 'running'
  } else if (log.phase === 'interrupted') {
    if (log.epoch >= log.maxEpochs) {
      return makeFailure(
        'failed',
        `Maximum replay epochs (${log.maxEpochs}) exceeded during crash recovery.`,
        'runtime'
      )
    }
    log.pendingStep = undefined
    log.epoch += 1
    log.phase = log.entries.length > 0 ? 'replaying' : 'running'
  } else if (log.phase === 'paused_approval' && log.pendingStep !== undefined) {
    // Allow resuming directly from a persisted paused_approval state by requesting consent first.
    const approvalFailure = await resolveApprovalAndAdvance(log.pendingStep)
    if (approvalFailure !== null) return approvalFailure
  } else if (log.phase === 'denied' || log.phase === 'failed' || log.phase === 'completed') {
    return makeFailure(
      log.phase,
      `Cannot execute replay log in terminal phase "${log.phase}".`,
      log.phase === 'denied' ? 'denied' : 'runtime'
    )
  }

  for (;;) {
    if (signal.aborted) {
      return makeFailure('interrupted', 'Code execution aborted.', 'aborted')
    }

    epochsRun += 1
    options.hooks?.onEpochStart?.(log.epoch, log.phase)
    const entriesAtEpochStart = log.entries.length
    const epochAbortController = new AbortController()
    const onCallerAbort = (): void => {
      epochAbortController.abort()
    }
    signal.addEventListener('abort', onCallerAbort, { once: true })

    let epochRpcSeq = 0
    let lastDeliverySeq = entriesAtEpochStart
    let nextReplayDelivery = 1
    const waitingDeliveries = new Map<number, () => void>()
    epochAbortController.signal.addEventListener(
      'abort',
      () => {
        for (const wake of waitingDeliveries.values()) wake()
      },
      { once: true }
    )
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
      const pauseError = new CodeModeApprovalPauseError(step.request, step.reason)
      if (pausedStep === undefined) {
        pausedStep = step
        log.pendingStep = step
        log.phase = 'paused_approval'
        epochAbortController.abort(pauseError)
      }
      throw pauseError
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

    // An edited script might never issue the request for the next delivery. The VM's
    // own timeout can pause during RPCs, so bound each out-of-order wait independently.
    const waitForDelivery = async (
      deliverySeq: number,
      seq: number,
      requestDigest: string
    ): Promise<void> => {
      const ready = Promise.withResolvers<void>()
      waitingDeliveries.set(deliverySeq, ready.resolve)
      const timer = setTimeout(ready.resolve, timeoutMs)
      try {
        await ready.promise
      } finally {
        clearTimeout(timer)
        waitingDeliveries.delete(deliverySeq)
      }
      epochAbortController.signal.throwIfAborted()
      if (deliverySeq !== nextReplayDelivery) {
        const missing = log.entries.find((entry) => entry.deliverySeq === nextReplayDelivery)
        triggerDivergence(
          `Replay stalled at RPC #${seq} waiting for delivery #${nextReplayDelivery}.`,
          seq,
          missing?.requestDigest ?? '',
          requestDigest
        )
      }
    }

    const replayBridge: CodeModeHostBridge = {
      async invoke(request: CodeModeUnifiedRpcRequest): Promise<JsonValue> {
        const seq = epochRpcSeq + 1
        epochRpcSeq = seq
        const requestDigest = computeRpcRequestDigest(request)
        const label = formatRpcRequestLabel(request)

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
          if (seq <= entriesAtEpochStart) {
            const logged = log.entries[seq - 1]
            if (logged.requestDigest !== requestDigest) {
              triggerDivergence(
                `Replay divergence at RPC #${seq}: expected ${formatRpcRequestLabel(logged.request)} (${logged.requestDigest.slice(0, 12)}), got ${label} (${requestDigest.slice(0, 12)}).`,
                seq,
                logged.requestDigest,
                requestDigest
              )
            }
            totalReplayedRpcCalls += 1
            options.hooks?.onRpcReplayed?.(logged, log.epoch)
            return { kind: 'replay' as const, entry: logged }
          }

          // Phase 2: Reached first uncommitted step -> resume live execution.
          if (log.phase === 'replaying') {
            // All logged requests have been admitted. A new result cannot overtake
            // the tail of a concurrent replay whose first result arrived last.
            if (nextReplayDelivery <= entriesAtEpochStart) {
              await waitForDelivery(entriesAtEpochStart + 1, seq, requestDigest)
            }
            log.phase = 'running'
          }

          // Verify prior denial / approval bindings for this step index.
          const deniedDigest = log.deniedSteps.get(seq)
          if (deniedDigest !== undefined) {
            deniedStepError = `Permission previously denied for step ${seq} (${label}).`
            epochAbortController.abort()
            throw new Error(deniedStepError)
          }

          const approvedRecord = log.approvedSteps.get(seq)
          if (approvedRecord !== undefined && approvedRecord.requestDigest !== requestDigest) {
            triggerDivergence(
              `Replay approval divergence at RPC #${seq}: approved digest ${approvedRecord.requestDigest.slice(0, 12)} does not match ${label} (${requestDigest.slice(0, 12)}).`,
              seq,
              approvedRecord.requestDigest,
              requestDigest
            )
          }

          const isManagedStoreRequest = options.store !== undefined && request.kind === 'store'

          if (
            !isManagedStoreRequest &&
            approvedRecord === undefined &&
            bridge.needsApproval !== undefined
          ) {
            const check = normalizeApprovalCheck(
              await bridge.needsApproval(request, {
                seq,
                requestDigest,
                taint: { ...log.taint }
              })
            )
            epochAbortController.signal.throwIfAborted()
            if (check.needsApproval) {
              const step: CodeModePendingApprovalStep =
                check.reason !== undefined
                  ? { seq, requestDigest, request, reason: check.reason }
                  : { seq, requestDigest, request }
              triggerPause(step)
            }
          }

          if (options.store !== undefined && request.kind === 'store') {
            const storeOverlay = await ensureWorkingStore()
            epochAbortController.signal.throwIfAborted()
            if (storeOverlay === undefined) {
              throw new Error('Branch store overlay is unavailable.')
            }
            totalLiveRpcCalls += 1
            return {
              kind: 'store' as const,
              request,
              storeOverlay
            }
          }

          // Latch monotonic taint pessimistically before dispatching live host RPC.
          const taintUpdate =
            bridge.classifyTaint !== undefined
              ? bridge.classifyTaint(request)
              : defaultTaintForRequest(request)
          applyTaint(log, taintUpdate)
          totalLiveRpcCalls += 1
          return { kind: 'live' as const, approvedRecord }
        }).catch((cause) => {
          if (epochAbortController.signal.aborted || signal.aborted || seq <= entriesAtEpochStart)
            throw cause
          // A script can catch a preflight rejection and keep issuing RPCs.
          const error = cause instanceof Error ? cause : new Error('Host RPC call failed.')
          return { kind: 'rejected' as const, error }
        })

        if (decision.kind === 'replay') {
          // Wait outside the preflight gate so later requests can supply earlier results.
          const deliverySeq = decision.entry.deliverySeq ?? seq
          epochAbortController.signal.throwIfAborted()
          if (deliverySeq !== nextReplayDelivery) {
            await waitForDelivery(deliverySeq, seq, requestDigest)
          }
          nextReplayDelivery += 1
          waitingDeliveries.get(nextReplayDelivery)?.()
          if (decision.entry.isError) {
            const errMessage = isJsonString(decision.entry.value)
              ? decision.entry.value
              : JSON.stringify(decision.entry.value)
            throw new Error(errMessage)
          }
          return decision.entry.value
        }

        const record = (value: JsonValue, isError: boolean): void => {
          pendingLiveCommits.set(seq, {
            seq,
            deliverySeq: ++lastDeliverySeq,
            requestDigest,
            request,
            value,
            isError
          })
          flushCommittedPrefix()
        }

        // Execute live host RPC using caller signal so earlier in-flight RPCs can finish
        // committing to cm_log cleanly if a later concurrent step triggers approval pause.
        const commit = Promise.withResolvers<void>()
        inFlightLiveCommits.push(commit.promise)

        try {
          if (decision.kind === 'rejected') throw decision.error
          if (decision.kind === 'store') {
            const value = executeTransactionalStoreOp(decision.storeOverlay, decision.request)
            record(value, false)
            return value
          }
          const effectiveRequest = applyModifiedInputToRequest(request, decision.approvedRecord)
          const invokeContext: CodeModeReplayInvokeContext =
            decision.approvedRecord !== undefined
              ? { seq, requestDigest, preApproved: decision.approvedRecord }
              : { seq, requestDigest }
          const value = await bridge.invoke(effectiveRequest, signal, invokeContext)
          record(value, false)
          return value
        } catch (error) {
          if (error instanceof CodeModeApprovalPauseError) {
            // Undo live call counter because the host bridge paused BEFORE executing the side effect.
            if (decision.kind === 'live') totalLiveRpcCalls -= 1
            const step: CodeModePendingApprovalStep =
              error.reason !== undefined
                ? { seq, requestDigest, request, reason: error.reason }
                : { seq, requestDigest, request }
            triggerPause(step)
          }
          if (signal.aborted) {
            throw error
          }
          if (error instanceof CodeModeReplayDivergenceError) {
            triggerDivergence(error.message, error.seq, error.expectedDigest, error.actualDigest)
          }
          record(error instanceof Error ? error.message : 'Host RPC call failed.', true)
          throw error
        } finally {
          commit.resolve()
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
      epochAbortController.abort()
    }

    // Ephemeral VM / Worker for this epoch is now completely torn down and disposed.
    // Wait for any earlier live RPCs dispatched before a pause to finish committing to cm_log.
    if (inFlightLiveCommits.length > 0) {
      await Promise.allSettled(inFlightLiveCommits)
      flushCommittedPrefix()
    }

    lastConsoleOutput = execResult.consoleOutput
    lastConsoleTruncated = execResult.consoleTruncated
    lastEpochRpcCalls = execResult.rpcCalls

    if (divergenceError !== undefined) {
      return makeFailure('failed', divergenceError.message, 'divergence')
    }

    if (deniedStepError !== undefined) {
      return makeFailure('denied', deniedStepError, 'denied')
    }

    if (pausedStep !== undefined) {
      if (signal.aborted) {
        return makeFailure('interrupted', 'Code execution aborted.', 'aborted')
      }
      if (pendingLiveCommits.size > 0 || log.entries.length !== pausedStep.seq - 1) {
        return makeFailure(
          'failed',
          'Replay cannot resume because a concurrent RPC settled outside the committed prefix.',
          'divergence'
        )
      }
      // Ephemeral QuickJS Worker is already terminated; zero VM memory or timeout budget
      // is held while awaiting external human approval consent.
      const approvalFailure = await resolveApprovalAndAdvance(pausedStep)
      if (approvalFailure !== null) return approvalFailure
      continue
    }

    if (signal.aborted) {
      return makeFailure('interrupted', 'Code execution aborted.', 'aborted')
    }

    // Verify full replay prefix was consumed before accepting completion.
    if (execResult.ok && epochRpcSeq < entriesAtEpochStart) {
      return makeFailure(
        'failed',
        `Replay divergence: script completed after ${epochRpcSeq} RPC(s) but cm_log contained ${entriesAtEpochStart} committed entries.`,
        'divergence'
      )
    }

    if (!execResult.ok) {
      const errorKind: CodeModeReplayErrorKind = execResult.errorKind ?? 'runtime'
      const failurePhase: CodeModeReplayPhase = errorKind === 'aborted' ? 'interrupted' : 'failed'
      return makeFailure(
        failurePhase,
        execResult.error ?? 'Code program execution failed.',
        errorKind
      )
    }

    // Commit transactional store buffer atomically ONLY upon clean completion.
    if (options.store !== undefined && log.storeBuffer.length > 0 && !log.storeCommitted) {
      await options.store.applyBatch([...log.storeBuffer])
      log.storeCommitted = true
      log.storeBuffer.length = 0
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
  type CodeModeReplayBridge,
  type CodeModeReplayErrorKind,
  type CodeModeReplayInvokeContext,
  type CodeModeReplayLifecycleHooks,
  type CodeModeReplayOptions,
  type CodeModeReplayResult,
  type CodeModeStepApprovalDecision,
  type CodeModeStepApprovalOutcome,
  executeWithApprovalReplay
}
