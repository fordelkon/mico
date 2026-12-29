import type { JsonValue } from '@mico/ai-providers'

import type { CodeModeStoreMutation, CodeModeStorePort } from '../../../ports/code-mode'
import {
  type CodeModeApprovalCheckResult,
  CodeModeApprovalPauseError,
  type CodeModeApprovedStepRecord,
  type CodeModePendingApprovalStep,
  type CodeModeReplayBridge,
  CodeModeReplayDivergenceError,
  type CodeModeReplayEntry,
  type CodeModeReplayErrorKind,
  type CodeModeReplayInvokeContext,
  type CodeModeReplayLifecycleHooks,
  type CodeModeReplayLog,
  type CodeModeReplayOptions,
  type CodeModeReplayPhase,
  type CodeModeReplayResult,
  type CodeModeReplayTaint,
  type CodeModeReplayTaintInput,
  type CodeModeStepApprovalDecision,
  type CodeModeStepApprovalOutcome,
  type CreateReplayLogOptions,
  computeRpcRequestDigest,
  createCodeModeReplayLog,
  DEFAULT_DETERMINISTIC_EPOCH_MS,
  DEFAULT_DETERMINISTIC_SEED,
  DEFAULT_MAX_REPLAY_EPOCHS,
  defaultTaintForRequest,
  deleteFromWorkingStore,
  formatRpcRequestLabel,
  isJsonString,
  latchMonotonicTaint,
  normalizeApprovalCheck,
  normalizeReplayOrder,
  normalizeRequestAsJson,
  normalizeStepApprovalOutcome,
  recoverCodeModeReplayLog,
  validateAndStageStoreSet
} from './replay-log'
import {
  isUnifiedCodeModeRpcRequest,
  type CodeModeAnyRpcRequest,
  type CodeModeExecutionLimits,
  type CodeModeHostBridge,
  type CodeModeRpcRequest,
  type CodeModeSandboxExecutor,
  type CodeModeUnifiedRpcRequest
} from './types'
import { computeCodeModeRuntimeFingerprint, resolveNormalizedLimits } from './vm-runtime'

type MutableApprovedStepRecord = {
  requestDigest: string
  modifiedInput?: CodeModeApprovedStepRecord['modifiedInput']
  sessionRule?: CodeModeApprovedStepRecord['sessionRule']
  grant?: CodeModeApprovedStepRecord['grant']
}

function applyModifiedInputToRequest<TReq extends CodeModeAnyRpcRequest>(
  request: TReq,
  approved: CodeModeApprovedStepRecord | undefined
): TReq {
  if (approved?.modifiedInput === undefined) return request
  if (isUnifiedCodeModeRpcRequest(request) && request.kind === 'tool') {
    const rewritten: CodeModeUnifiedRpcRequest = {
      ...request,
      args: approved.modifiedInput
    }
    // SAFETY: `request` is narrowed to the `'tool'` variant of `TReq`, preserving its exact variant type.
    return rewritten as TReq
  }
  return request
}

async function createWorkingStoreOverlay(
  store: CodeModeStorePort,
  existingMutations: readonly CodeModeStoreMutation[]
): Promise<Map<string, JsonValue>> {
  const base = await store.snapshot()
  const working = new Map<string, JsonValue>(Object.entries(base))
  for (const mutation of existingMutations) {
    if (mutation.op === 'set') {
      working.set(mutation.key, mutation.value)
    } else {
      working.delete(mutation.key)
    }
  }
  return working
}

function executeTransactionalStoreOp(
  request: Extract<CodeModeUnifiedRpcRequest, { readonly kind: 'store' }>,
  workingStore: Map<string, JsonValue>,
  storeBuffer: CodeModeStoreMutation[]
): JsonValue {
  if (request.op === 'get') {
    if (request.key === undefined) throw new Error('store.get requires a string key.')
    const value = workingStore.get(request.key)
    return value === undefined ? null : value
  }
  if (request.op === 'keys') {
    const prefix = request.prefix
    const allKeys = [...workingStore.keys()].sort((left, right) => left.localeCompare(right))
    return prefix !== undefined ? allKeys.filter((key) => key.startsWith(prefix)) : allKeys
  }
  if (request.op === 'set') {
    if (request.key === undefined || request.value === undefined) {
      throw new Error('store.set requires both key and JSON value.')
    }
    validateAndStageStoreSet(workingStore, request.key, request.value)
    storeBuffer.push({ op: 'set', key: request.key, value: request.value })
    return null
  }
  if (request.key === undefined) throw new Error('store.delete requires a string key.')
  const existed = deleteFromWorkingStore(workingStore, request.key)
  storeBuffer.push({ op: 'delete', key: request.key })
  return existed
}

/**
 * Executes a Code-Mode program under the `cm_log` Pause-Teardown-Replay state machine
 * verified by `models/CodeModeApprovalReplay.tla`:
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
async function executeWithApprovalReplay<TReq extends CodeModeAnyRpcRequest = CodeModeRpcRequest>(
  code: string,
  executor: CodeModeSandboxExecutor<TReq>,
  bridge: CodeModeReplayBridge<TReq>,
  options: CodeModeReplayOptions<TReq>
): Promise<CodeModeReplayResult<TReq>> {
  const startedAt = Date.now()
  const { signal } = options

  const log: CodeModeReplayLog<TReq> =
    options.replayLog ??
    createCodeModeReplayLog<TReq>({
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
  const { timeoutMs } = resolveNormalizedLimits(deterministicLimits)

  let totalLiveRpcCalls = 0
  let totalReplayedRpcCalls = 0
  let epochsRun = 0
  let lastConsoleOutput = ''
  let lastConsoleTruncated = false
  let lastEpochRpcCalls = 0
  let workingStore: Map<string, JsonValue> | undefined

  const ensureWorkingStore = async (): Promise<Map<string, JsonValue> | undefined> => {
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
  ): CodeModeReplayResult<TReq> => {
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
    stepToDecide: CodeModePendingApprovalStep<TReq>
  ): Promise<CodeModeReplayResult<TReq> | null> => {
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
    let pausedStep: CodeModePendingApprovalStep<TReq> | undefined
    let deniedStepError: string | undefined
    let divergenceError: CodeModeReplayDivergenceError | undefined

    // Buffer live completions so cm_log commits strictly in contiguous ascending seq order.
    const pendingLiveCommits = new Map<number, CodeModeReplayEntry<TReq>>()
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

    const triggerPause = (step: CodeModePendingApprovalStep<TReq>): never => {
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

    const replayBridge: CodeModeHostBridge<TReq> = {
      async invoke(request: TReq): Promise<JsonValue> {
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

          const isManagedStoreRequest =
            options.store !== undefined &&
            isUnifiedCodeModeRpcRequest(request) &&
            request.kind === 'store'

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
              const step: CodeModePendingApprovalStep<TReq> =
                check.reason !== undefined
                  ? { seq, requestDigest, request, reason: check.reason }
                  : { seq, requestDigest, request }
              triggerPause(step)
            }
          }

          if (
            isManagedStoreRequest &&
            isUnifiedCodeModeRpcRequest(request) &&
            request.kind === 'store'
          ) {
            const storeOverlay = await ensureWorkingStore()
            epochAbortController.signal.throwIfAborted()
            totalLiveRpcCalls += 1
            return {
              kind: 'store' as const,
              request,
              storeOverlay: storeOverlay!
            }
          }

          // Latch monotonic taint pessimistically before dispatching live host RPC.
          const taintUpdate =
            bridge.classifyTaint !== undefined
              ? bridge.classifyTaint(request)
              : defaultTaintForRequest(request)
          latchMonotonicTaint(log.taint, taintUpdate)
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
          const modifiedInput =
            decision.kind === 'live' ? decision.approvedRecord?.modifiedInput : undefined
          const entry = {
            seq,
            deliverySeq: ++lastDeliverySeq,
            requestDigest,
            request,
            value,
            isError
          }
          pendingLiveCommits.set(
            seq,
            modifiedInput === undefined ? entry : { ...entry, modifiedInput }
          )
          flushCommittedPrefix()
        }

        // Execute live host RPC using caller signal so earlier in-flight RPCs can finish
        // committing to cm_log cleanly if a later concurrent step triggers approval pause.
        const commit = Promise.withResolvers<void>()
        inFlightLiveCommits.push(commit.promise)

        try {
          if (decision.kind === 'rejected') throw decision.error
          if (decision.kind === 'store') {
            const value = executeTransactionalStoreOp(
              decision.request,
              decision.storeOverlay,
              log.storeBuffer
            )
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
            const step: CodeModePendingApprovalStep<TReq> =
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
    const successResult: CodeModeReplayResult<TReq> = {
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
  type CodeModeApprovedStepRecord,
  type CodeModePendingApprovalStep,
  type CodeModeReplayBridge,
  CodeModeReplayDivergenceError,
  type CodeModeReplayEntry,
  type CodeModeReplayErrorKind,
  type CodeModeReplayInvokeContext,
  type CodeModeReplayLifecycleHooks,
  type CodeModeReplayLog,
  type CodeModeReplayOptions,
  type CodeModeReplayPhase,
  type CodeModeReplayResult,
  type CodeModeReplayTaint,
  type CodeModeReplayTaintInput,
  type CodeModeStepApprovalDecision,
  type CodeModeStepApprovalOutcome,
  type CreateReplayLogOptions,
  computeRpcRequestDigest,
  createCodeModeReplayLog,
  DEFAULT_DETERMINISTIC_EPOCH_MS,
  DEFAULT_DETERMINISTIC_SEED,
  DEFAULT_MAX_REPLAY_EPOCHS,
  executeWithApprovalReplay,
  formatRpcRequestLabel,
  normalizeRequestAsJson,
  recoverCodeModeReplayLog
}
