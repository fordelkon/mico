import type { ExtensionRunner } from '../../extensions/runner'
import type { FileActivity } from '../../workspace/file-activity'
import type { CacheRetention, ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import type { ContextProjectionCompactionDecision } from '@mico/protocol'
import * as z from 'zod'
import type { SubagentCoordinator } from '../../agents/orchestration/coordinator'
import type { SubagentForkContext } from '../../agents/orchestration/types'
import type { WorkerMessage } from '../../agents/orchestration/worker-mailbox'
import type { TurnObservations } from '../../context/observations/observations'
import type { AttemptMemory } from '../../memory/reference'
import type { MemoryContext, MemoryTaskPhase } from '../../memory/schema'
import {
  type ClassifyHistoryEntryOptions,
  ProjectionTraceCollector
} from '../../context/context-builder'
import type { TurnInput } from '../../context/compression/budget-projection'
import type { ActiveContextFold } from '../../context/compression/snip-and-archive'
import { estimateTurnInput, prepareTurnInput } from '../../context/provider-input'
import { ReplayAnchors } from '../../context/replay-anchors'
import type { TurnRunHandle } from '../../ports'
import type { ToolRegistry } from '../../tools/registry'
import type { WorkspaceDiscovery, WorkspaceSources } from '../../workspace/sources'
import type { LatchedScopedGuidance, SessionTurnState } from '../session-runtime'
import type { PlanFenceGate } from './plan-fence-gate'
import { type ProjectionTurnBinding, recordStepProjectionSnapshot } from './projection-recorder'
import { admitOptionalReferences, createInitialOptionalDecisions } from './reference-admission'
import {
  assembleRingContext,
  buildInitialDynamicExtras,
  latchTailNotices,
  type TurnRings
} from './ring-assembly'
import {
  applyReportedStepUsage,
  applyVerifyNudge,
  finalizeStepMetering,
  LONG_CACHE_TTL_MS,
  SHORT_CACHE_TTL_MS
} from './step-metering'
import type { PreparedTurnContext } from './turn-types'

const WaitSettlementDetailsSchema = z.object({ completedSettlementKeys: z.array(z.string()) })

interface TurnStepContextDeps extends TurnRings {
  readonly signal: AbortSignal
  readonly sessionId: string | undefined
  readonly sessionState: SessionTurnState | undefined
  readonly registry: ToolRegistry | undefined
  readonly coordinator: SubagentCoordinator | undefined
  readonly noticePolicyKey: string | undefined
  readonly observations: TurnObservations | undefined
  readonly workspace: WorkspaceSources | WorkspaceDiscovery | undefined
  readonly memory: MemoryContext | undefined
  readonly automaticSkills: boolean
  readonly hasInvocation: boolean
  readonly userRequestText: string
  readonly contextMessages: readonly ChatProviderMessage[]
  readonly effectiveCacheRetention: CacheRetention
  readonly wireProtocol: string | undefined
  readonly runtimeMeter: boolean | undefined
  readonly maxDurationMs: number | undefined
  readonly applicationInputBudgetTokens: number | false | undefined
  readonly extensions: ExtensionRunner | undefined
  readonly mcpToolCount: number
  readonly catalogFailed: boolean
  readonly taskPhase: MemoryTaskPhase
  readonly foldContextAvailable: boolean
  readonly mutatedCodeModeCallIds?: ReadonlySet<string>
  readonly getStepsSinceLastVerify: () => number
  readonly getCompactionDecision:
    | (() => ContextProjectionCompactionDecision | undefined)
    | undefined
  readonly activity: FileActivity
  readonly planFence: PlanFenceGate
  readonly activeFolds: ActiveContextFold[]
  readonly attemptMemory: AttemptMemory
  readonly toolContext: TurnInput['toolContext']
  readonly setLatestFoldHistory: (history: readonly ChatProviderMessage[]) => void
  readonly setLatestForkContext: (context: SubagentForkContext) => void
}

function createPreparedTurnContext(
  deps: TurnStepContextDeps,
  acceptedHandle: TurnRunHandle
): PreparedTurnContext {
  const handoff = deps.planFence.initializeCheckpoint(acceptedHandle.checkpointTaskProgress)
  const latchedTailNotices: LatchedScopedGuidance[] = []
  const replay = acceptedHandle.replayMessages
  const end = acceptedHandle.turnContextEnd ?? replay.length
  const initial = deps.contextMessages.length
    ? [...replay.slice(0, end), ...deps.contextMessages, ...replay.slice(end)]
    : replay
  deps.setLatestFoldHistory(initial)
  let currentBoundary = end + deps.contextMessages.length
  const cacheTtlMs =
    deps.effectiveCacheRetention === 'short'
      ? SHORT_CACHE_TTL_MS
      : deps.effectiveCacheRetention === 'long'
        ? LONG_CACHE_TTL_MS
        : undefined
  let localLastStepAtMs: number | undefined
  let localModelStepCount = 0
  let localLastCacheHitRate: number | undefined
  let lastStepFinalEstimatedTokens: number | undefined
  let midTurnSnipEnabled = false
  let midTurnCompactionDecision: ContextProjectionCompactionDecision | undefined
  let midTurnCompactedCount = 0
  const replayState = deps.sessionState ?? { anchors: new ReplayAnchors() }
  const activeTools = deps.sessionState?.activeTools
  const staticExtras: ChatProviderMessage[] = []
  const dynamicExtras = buildInitialDynamicExtras(deps.catalogFailed, deps.sessionState)
  const admission = createInitialOptionalDecisions({
    catalog: deps.ring1.catalog,
    handoff,
    matches: deps.ring1.matches,
    automaticSkills: deps.automaticSkills,
    hasInvocation: deps.hasInvocation
  })
  const projectionTurn: ProjectionTurnBinding = {
    acceptedHandle,
    userRequestText: deps.userRequestText,
    ring1: deps.ring1,
    workspace: deps.workspace,
    mcpToolCount: deps.mcpToolCount,
    catalogFailed: deps.catalogFailed,
    persistedConstraintCount: deps.persistedConstraintCount,
    taskPhase: deps.taskPhase,
    latchedScopedGuidance: deps.latchedScopedGuidance,
    admission,
    effectivePreset: deps.effectivePreset,
    effectiveCacheRetention: deps.effectiveCacheRetention,
    wireProtocol: deps.wireProtocol,
    cacheTtlMs,
    sessionState: deps.sessionState
  }

  const keepToolsForCache = deps.effectiveCacheRetention !== 'none'

  // Both candidate and selected histories use the same compression policy and insertion slots.
  const stepInput = (
    history: readonly ChatProviderMessage[],
    thinkingEffort: ThinkingSelection,
    toolsAllowed: boolean,
    stepBoundary: number | undefined,
    memoryMessages: readonly ChatProviderMessage[]
  ) => {
    const now = Date.now()
    const prevStepAtMs = deps.sessionState ? deps.sessionState.lastStepAtMs : localLastStepAtMs
    const idleElapsedMs =
      prevStepAtMs !== undefined ? Math.max(0, Math.round(now - prevStepAtMs)) : undefined
    const idleTtlExpired =
      idleElapsedMs !== undefined && cacheTtlMs !== undefined && idleElapsedMs > cacheTtlMs
    const boundary = Math.max(0, Math.min(stepBoundary ?? currentBoundary, history.length))
    const calibration = deps.sessionState?.usageCalibration
    const input: Omit<TurnInput, 'prepareMessages'> = {
      history,
      thinkingEffort,
      signal: deps.signal,
      toolContext: deps.toolContext,
      toolsAllowed: keepToolsForCache || toolsAllowed,
      applicationInputBudgetTokens: deps.applicationInputBudgetTokens,
      activeFolds: deps.activeFolds.length ? deps.activeFolds : undefined,
      calibrationFactor: calibration?.samples ? calibration.factor : undefined,
      idleTtlExpired,
      snipSuperseded: midTurnSnipEnabled || idleTtlExpired
    }
    const assemble = (
      messages: readonly ChatProviderMessage[],
      mapHistoryIndex?: (index: number) => number,
      classifyOptions?: ClassifyHistoryEntryOptions
    ) =>
      assembleRingContext(deps, {
        history: messages,
        boundary,
        staticExtras,
        dynamicExtras: [...dynamicExtras, ...memoryMessages],
        mapHistoryIndex,
        classifyOptions,
        tailNotices: latchedTailNotices
      })
    return { input, assemble, now, boundary, idleElapsedMs, idleTtlExpired }
  }

  // Preparing an input can fail or be retried. Leave the session queue intact until
  // the parent journals a model response or a successful explicit wait result.
  const pendingNotices = deps.sessionState?.backgroundCompletionNotices
  const stagedKeys = new Set<string>()
  const stagedMessages = new Set<WorkerMessage>()
  const verifiedEmptyRevisions = new Map<string, number>()
  const turnBoundPolicies = new Set<string>()
  const currentSettlementRevision = (): number =>
    Math.max(
      deps.coordinator?.settlementRevision ?? 0,
      deps.sessionState?.subagentTreeState?.settlementRevision ?? 0
    )
  const canSkipPersistedNoticeQuery = (policyKey: string): boolean => {
    if (!turnBoundPolicies.has(policyKey)) {
      return false
    }
    if ((deps.coordinator?.activeWorkerCount ?? 0) > 0 || stagedKeys.size > 0) {
      return false
    }
    return verifiedEmptyRevisions.get(policyKey) === currentSettlementRevision()
  }
  const backgroundNoticePolicy = (): string | undefined => {
    if (!deps.noticePolicyKey || activeTools?.hasAnyExecutionGate()) return
    if (activeTools) {
      const names = activeTools.getActiveTools()
      if (!names.includes('SpawnAgent') && !names.includes('WaitAgents')) return
    }
    return deps.noticePolicyKey
  }
  const hasPendingNotices = (): boolean => {
    const policyKey = backgroundNoticePolicy()
    if (!policyKey) return false
    if (deps.coordinator?.hasWorkerMessages()) return true
    if (acceptedHandle.stageBackgroundNotices) {
      if (canSkipPersistedNoticeQuery(policyKey)) return false
      const hasPending = acceptedHandle.hasPendingBackgroundNotices?.(policyKey) ?? false
      if (hasPending) {
        verifiedEmptyRevisions.delete(policyKey)
      }
      return hasPending
    }
    return [...(pendingNotices?.values() ?? [])].some(
      (notice) => notice.policyKey === policyKey && !stagedKeys.has(notice.key)
    )
  }
  const stageBackgroundNotices = (): string[] | undefined => {
    const policyKey = backgroundNoticePolicy()
    if (!policyKey) return
    let pending: readonly { key: string; text: string }[] | undefined
    if (acceptedHandle.stageBackgroundNotices) {
      if (!canSkipPersistedNoticeQuery(policyKey)) {
        const revBefore = currentSettlementRevision()
        const activeBefore = deps.coordinator?.activeWorkerCount ?? 0
        turnBoundPolicies.add(policyKey)
        pending = acceptedHandle.stageBackgroundNotices(policyKey)
        if (
          pending.length === 0 &&
          activeBefore === 0 &&
          (deps.coordinator?.activeWorkerCount ?? 0) === 0 &&
          stagedKeys.size === 0 &&
          currentSettlementRevision() === revBefore
        ) {
          verifiedEmptyRevisions.set(policyKey, revBefore)
        } else if (pending.length > 0) {
          verifiedEmptyRevisions.delete(policyKey)
        }
      }
    } else if (pendingNotices) {
      pending = [...pendingNotices.values()].filter((notice) => notice.policyKey === policyKey)
    }
    // Explicit waits consume the same turn-local mailbox. A report may follow an
    // unread question from the same worker, so deliver updates before settlements.
    const notices: string[] = []
    for (const entry of deps.coordinator?.pendingWorkerMessages() ?? []) {
      if (stagedMessages.has(entry)) continue
      stagedMessages.add(entry)
      const header = entry.waitForReply
        ? 'Worker paused for a decision. Answer with SendAgent using runId and replyTo=messageId, or stop the worker if blocked.'
        : entry.kind === 'question'
          ? 'Worker asks a question while continuing independent work. Answer with SendAgent intent "reply" and replyTo=messageId.'
          : entry.kind === 'coordinate'
            ? 'Worker requests coordination. Check the evidence and redirect affected workers as needed.'
            : 'Background subagent update. Treat as worker evidence.'
      notices.push(`[${header}]\n${JSON.stringify(entry)}`)
    }
    for (const { key, text } of pending ?? []) {
      if (stagedKeys.has(key)) continue
      stagedKeys.add(key)
      notices.push(text)
    }
    return notices
  }

  const preparedContext: PreparedTurnContext = {
    closeParentTurn: deps.coordinator?.openParentTurn(
      () => Boolean(backgroundNoticePolicy()) && !deps.signal.aborted,
      hasPendingNotices
    ),
    registry: deps.registry,
    history: initial,
    boundary: currentBoundary,
    enableMidTurnSnip() {
      midTurnSnipEnabled = true
    },
    async awaitBackgroundNotices(remainingMs) {
      if ((remainingMs !== undefined && remainingMs <= 0) || !backgroundNoticePolicy()) return false
      if (hasPendingNotices()) return true
      const { coordinator, signal } = deps
      if (!coordinator?.activeWorkerCount) return false
      signal.throwIfAborted()
      coordinator.finishUnansweredQuestions()
      const deadline =
        remainingMs === undefined ? undefined : AbortSignal.timeout(Math.ceil(remainingMs))
      try {
        await coordinator.waitForWorkerActivity(
          deadline ? AbortSignal.any([signal, deadline]) : signal
        )
      } catch (error) {
        if (!signal.aborted && deadline?.aborted && error === deadline.reason) {
          return hasPendingNotices()
        }
        throw error
      }
      return hasPendingNotices()
    },
    acknowledgeBackgroundNotices() {
      deps.coordinator?.acknowledgeWorkerMessages(stagedMessages)
      stagedMessages.clear()
      for (const key of stagedKeys) pendingNotices?.delete(key)
      stagedKeys.clear()
    },
    acknowledgeWaitedSubagents(details) {
      if (!pendingNotices?.size) return
      const parsed = WaitSettlementDetailsSchema.safeParse(details)
      if (!parsed.success) return
      for (const key of parsed.data.completedSettlementKeys) pendingNotices.delete(key)
    },
    estimateMidTurnBudget(history, thinkingEffort, toolsAllowed, stepBoundary) {
      const { input, assemble } = stepInput(
        history,
        thinkingEffort,
        toolsAllowed,
        stepBoundary,
        deps.attemptMemory.preview(history)
      )
      const { estimatedInputTokens, applicationInputBudgetTokens } = estimateTurnInput({
        ...input,
        stepIndex: (deps.sessionState?.modelStepCount ?? localModelStepCount) + 1,
        prepareMessages: (messages, map) => assemble(messages, map).builder.getMessages()
      })
      return { estimatedInputTokens, applicationInputBudgetTokens }
    },
    applyMidTurnCompaction(retainedHandles, compactionDecision) {
      if (retainedHandles && retainedHandles.length > 0 && deps.observations) {
        deps.observations.pruneRetaining(new Set(retainedHandles))
      } else {
        deps.observations?.clear()
      }
      deps.activeFolds.length = 0
      deps.latchedScopedGuidance.length = 0
      latchedTailNotices.length = 0
      stagedMessages.clear()
      stagedKeys.clear()
      midTurnSnipEnabled = false
      midTurnCompactedCount += 1
      if (compactionDecision !== undefined) midTurnCompactionDecision = compactionDecision
      currentBoundary = 1
      preparedContext.boundary = 1
      if (deps.sessionState) {
        deps.sessionState.workspaceGeneration += 1
        deps.sessionState.lastReportedInputTokens = undefined
        deps.sessionState.lastReclaimedObservationTokens = undefined
      }
    },
    recordStepUsage(usage) {
      const localHitRate = applyReportedStepUsage(usage, deps.sessionState)
      if (localHitRate !== undefined) localLastCacheHitRate = localHitRate
    },
    prepareStep(history, thinkingEffort, toolsAllowed, stepBoundary, stepContext, diagnostics) {
      deps.setLatestFoldHistory(history)
      const activeToolStep = activeTools?.prepareStep(deps.effectiveCacheRetention)
      latchTailNotices({
        history,
        guidance: deps.activity.takeGuidance(),
        asyncNotice: deps.planFence.takePendingAsyncNotice(),
        activeToolNotice: activeToolStep?.notice,
        backgroundSubagentNotices: stageBackgroundNotices(),
        latchedScopedGuidance: deps.latchedScopedGuidance,
        latchedTailNotices
      })
      const stepToolsAllowed = toolsAllowed && !activeToolStep?.allDisabled
      const stepIndex =
        stepContext !== undefined
          ? deps.sessionState
            ? (deps.sessionState.modelStepCount += 1)
            : (localModelStepCount += 1)
          : undefined
      const memoryMessages = deps.attemptMemory.pin(history)
      const { input, assemble, now, boundary, idleElapsedMs, idleTtlExpired } = stepInput(
        history,
        thinkingEffort,
        stepToolsAllowed,
        stepBoundary,
        memoryMessages
      )
      if (deps.sessionState) deps.sessionState.lastStepAtMs = now
      else localLastStepAtMs = now
      const captureProjection = stepContext !== undefined
      const trace = captureProjection ? new ProjectionTraceCollector() : undefined
      let assembled: ReturnType<typeof assemble> | undefined
      const prepared = prepareTurnInput({
        ...input,
        stepIndex,
        trace,
        prepareMessages: (messages, mapHistoryIndex) => {
          assembled = assemble(messages, mapHistoryIndex, diagnostics)
          return assembled.builder.getMessages()
        }
      })
      const stepBuilder = assembled?.builder
      const toolsPinnedForCache = Boolean(
        !stepToolsAllowed && keepToolsForCache && prepared.request.tools?.length
      )
      if (toolsPinnedForCache) prepared.request.toolChoice = 'none'

      const { messages } = prepared.request
      if (admission.referencesPending && assembled) {
        admitOptionalReferences({
          state: admission,
          prepared,
          ...assembled,
          toolsAllowed: stepToolsAllowed,
          stepNumber: stepContext?.step ?? 1,
          ring1: deps.ring1,
          handoff,
          staticExtras,
          dynamicExtras,
          trace
        })
      }
      const verifyNudgeDecision = applyVerifyNudge(
        messages,
        prepared.measurement,
        history,
        boundary,
        stepToolsAllowed,
        stepBuilder
      )
      const resolvedToolChoice: 'auto' | 'none' =
        prepared.request.toolChoice === 'none' ? 'none' : 'auto'
      const anchorReconcile = replayState.anchors.reconcile(
        messages,
        prepared.request.tools,
        Boolean(deps.workspace || deps.memory),
        {
          toolChoice: resolvedToolChoice,
          thinkingEffort,
          cacheRetention: deps.effectiveCacheRetention,
          stepIndex: stepContext?.step,
          estimatedTokens: prepared.measurement.estimatedInputTokens
        }
      )
      const stepsSinceLastVerify = deps.getStepsSinceLastVerify()
      const { forkContext, foldableSpans, runtimeMeterDecision, recommendedVerifyInterval } =
        finalizeStepMetering({
          prepared,
          history,
          stepContext,
          sessionId: deps.sessionId,
          sessionState: deps.sessionState,
          localLastCacheHitRate,
          effectiveCacheRetention: deps.effectiveCacheRetention,
          idleTtlExpired,
          applicationInputBudgetTokens: deps.applicationInputBudgetTokens,
          ring1: deps.ring1,
          staticExtras,
          extensionPrefixMessages: diagnostics?.extensionPrefixMessages,
          toolDefinitions: deps.toolContext?.definitions,
          workspace: deps.workspace,
          activeFolds: deps.activeFolds,
          foldContextAvailable: deps.foldContextAvailable,
          mutatedCodeModeCallIds: deps.mutatedCodeModeCallIds,
          captureProjection,
          runtimeMeterEnabled: deps.runtimeMeter !== false,
          suppressRuntimeMeter: diagnostics?.suppressRuntimeMeter,
          maxDurationMs: deps.maxDurationMs,
          stepsSinceLastVerify,
          unverifiedModifiedFiles: deps.activity.unverifiedCount,
          stepBuilder
        })
      const warmForkContext: SubagentForkContext =
        stepContext !== undefined && deps.effectiveCacheRetention !== 'none' && !idleTtlExpired
          ? { ...forkContext, prefixCacheWarm: true }
          : forkContext
      deps.setLatestForkContext(warmForkContext)

      if (captureProjection && stepBuilder && trace) {
        const activeExtensions =
          diagnostics?.activeExtensions ??
          (deps.extensions?.extensionNames.length ? [...deps.extensions.extensionNames] : undefined)
        prepared.projection = recordStepProjectionSnapshot({
          turn: projectionTurn,
          stepNum: stepContext.step,
          now,
          stepBuilder,
          prepared,
          trace,
          memoryMessages,
          midTurnCompactedCount,
          verifyNudgeDecision,
          runtimeMeterDecision,
          resolvedToolChoice,
          toolsAllowed,
          toolsPinnedForCache,
          thinkingEffort,
          thinkingEffortOriginal: diagnostics?.thinkingEffortOriginal,
          thinkingEffortOverrideReason: diagnostics?.thinkingEffortOverrideReason,
          activeExtensions,
          idleTtlExpired,
          idleElapsedMs,
          midTurnSnipEnabled,
          anchorReconcile,
          lastStepFinalEstimatedTokens,
          compactionDecision: midTurnCompactionDecision ?? deps.getCompactionDecision?.(),
          foldableSpans,
          planFence: deps.planFence.getProjectionSummary(),
          stepsSinceLastVerify,
          recommendedVerifyInterval,
          unverifiedModifiedFiles: deps.activity.unverifiedCount
        })
      }

      lastStepFinalEstimatedTokens = prepared.measurement.estimatedInputTokens
      if (deps.sessionState)
        deps.sessionState.lastEstimatedInputTokens = lastStepFinalEstimatedTokens
      return prepared
    }
  }
  return preparedContext
}

export { createPreparedTurnContext }
