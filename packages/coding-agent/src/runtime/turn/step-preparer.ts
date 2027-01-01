import type { ExtensionRunner } from '../../extensions/runner'
import type { FileActivity } from '../../workspace/file-activity'
import type { CacheRetention, ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import type { ContextProjectionCompactionDecision } from '@mico/protocol'
import * as z from 'zod'
import type { SubagentCoordinator } from '../../agents/orchestration/coordinator'
import type { SubagentForkContext } from '../../agents/orchestration/types'
import type { WorkerMessage } from '../../agents/orchestration/worker-mailbox'
import { computeFoldableSpans } from '../../context/pipeline/folding'
import {
  estimateTurnInput,
  prepareTurnInput,
  type TurnInput
} from '../../context/pipeline/prepare-turn-input'
import type { TurnObservations } from '../../context/observations/observations'
import type { AttemptMemory } from '../../memory/reference'
import type { MemoryContext, MemoryTaskPhase } from '../../memory/schema'
import type { ClassifyHistoryEntryOptions } from '../../context/projection/history-classifier'
import { ProjectionTraceCollector } from '../../context/projection/trace-collector'
import type { TurnRunHandle } from '../../ports'
import type { ToolRegistry } from '../../tools/registry'
import type { WorkspaceDiscovery, WorkspaceSources } from '../../workspace/sources'
import type { LatchedScopedGuidance, SessionTurnState } from '../session-runtime'
import type { PlanFenceGate } from './plan-fence-gate'
import { type ProjectionTurnBinding, recordStepProjectionSnapshot } from './projection-recorder'
import { admitOptionalReferences, createInitialOptionalDecisions } from './optional-references'
import {
  assembleRingContext,
  buildInitialDynamicExtras,
  collectFoldedCallIds,
  latchTailNotices,
  type TurnRings
} from './ring-assembly'
import {
  applyReportedStepUsage,
  applyRuntimeMeterToStep,
  applyVerifyNudge,
  buildSubagentForkContext,
  enrichStepRequestAndMeasurement,
  updateSessionHotCache
} from './step-metering'
import type { PreparedTurnContext } from './turn-types'

const SHORT_CACHE_TTL_MS = 5.5 * 60_000
const LONG_CACHE_TTL_MS = 55 * 60_000
const WaitSettlementDetailsSchema = z.object({ completedSettlementKeys: z.array(z.string()) })

interface TurnStepContextDeps {
  readonly session: {
    readonly signal: AbortSignal
    readonly sessionId: string | undefined
    readonly sessionState: SessionTurnState
    readonly effectiveCacheRetention: CacheRetention
    readonly wireProtocol: string | undefined
  }
  readonly rings: TurnRings
  readonly turn: {
    readonly userRequestText: string
    readonly contextMessages: readonly ChatProviderMessage[]
    readonly automaticSkills: boolean
    readonly hasInvocation: boolean
    readonly taskPhase: MemoryTaskPhase
    readonly catalogFailed: boolean
    readonly mcpToolCount: number
  }
  readonly tools: {
    readonly registry: ToolRegistry | undefined
    readonly coordinator: SubagentCoordinator | undefined
    readonly noticePolicyKey: string | undefined
    readonly toolContext: TurnInput['toolContext']
    readonly foldContextAvailable: boolean
    readonly extensions: ExtensionRunner | undefined
  }
  readonly workspace: {
    readonly sources: WorkspaceSources | WorkspaceDiscovery | undefined
    readonly observations: TurnObservations | undefined
    readonly memory: MemoryContext | undefined
    readonly attemptMemory: AttemptMemory
    readonly activity: FileActivity
    readonly planFence: PlanFenceGate
  }
  readonly budget: {
    readonly runtimeMeter: boolean | undefined
    readonly maxDurationMs: number | undefined
    readonly applicationInputBudgetTokens: number | false | undefined
    readonly getCompactionDecision:
      | (() => ContextProjectionCompactionDecision | undefined)
      | undefined
  }
  readonly callbacks: {
    readonly setLatestFoldHistory: (history: readonly ChatProviderMessage[]) => void
    readonly setLatestForkContext: (context: SubagentForkContext) => void
  }
}

function createPreparedTurnContext(
  deps: TurnStepContextDeps,
  acceptedHandle: TurnRunHandle
): PreparedTurnContext {
  const { session, rings, turn, tools, workspace, budget, callbacks } = deps
  const { signal, sessionId, sessionState, effectiveCacheRetention, wireProtocol } = session
  const handoff = workspace.planFence.initializeCheckpoint(acceptedHandle.checkpointTaskProgress)
  const latchedTailNotices: LatchedScopedGuidance[] = []
  const replay = acceptedHandle.replayMessages
  const end = acceptedHandle.turnContextEnd ?? replay.length
  const initial = turn.contextMessages.length
    ? [...replay.slice(0, end), ...turn.contextMessages, ...replay.slice(end)]
    : replay
  callbacks.setLatestFoldHistory(initial)
  let currentBoundary = end + turn.contextMessages.length
  const cacheTtlMs =
    effectiveCacheRetention === 'short'
      ? SHORT_CACHE_TTL_MS
      : effectiveCacheRetention === 'long'
        ? LONG_CACHE_TTL_MS
        : undefined
  let lastStepFinalEstimatedTokens: number | undefined
  let midTurnSnipEnabled = false
  let midTurnCompactionDecision: ContextProjectionCompactionDecision | undefined
  let midTurnCompactedCount = 0
  const { activeTools } = sessionState
  const staticExtras: ChatProviderMessage[] = []
  const dynamicExtras = buildInitialDynamicExtras(turn.catalogFailed, sessionState)
  const admission = createInitialOptionalDecisions({
    catalog: rings.ring1.catalog,
    handoff,
    matches: rings.ring1.matches,
    automaticSkills: turn.automaticSkills,
    hasInvocation: turn.hasInvocation
  })
  const projectionTurn: ProjectionTurnBinding = {
    acceptedHandle,
    userRequestText: turn.userRequestText,
    ring1: rings.ring1,
    workspace: workspace.sources,
    mcpToolCount: turn.mcpToolCount,
    catalogFailed: turn.catalogFailed,
    persistedConstraintCount: rings.persistedConstraintCount,
    taskPhase: turn.taskPhase,
    admission,
    effectivePreset: rings.effectivePreset,
    effectiveCacheRetention,
    wireProtocol,
    cacheTtlMs,
    extensionNames: tools.extensions?.extensionNames,
    sessionState
  }

  const keepToolsForCache = effectiveCacheRetention !== 'none' && wireProtocol !== 'ollama'

  // Both candidate and selected histories use the same compression policy and insertion slots.
  const stepInput = (
    history: readonly ChatProviderMessage[],
    thinkingEffort: ThinkingSelection,
    toolsAllowed: boolean,
    stepBoundary: number | undefined,
    memoryMessages: readonly ChatProviderMessage[]
  ) => {
    const now = Date.now()
    const prevStepAtMs = sessionState.lastStepAtMs
    const idleElapsedMs =
      prevStepAtMs !== undefined ? Math.max(0, Math.round(now - prevStepAtMs)) : undefined
    const idleTtlExpired =
      idleElapsedMs !== undefined && cacheTtlMs !== undefined && idleElapsedMs > cacheTtlMs
    const boundary = Math.max(0, Math.min(stepBoundary ?? currentBoundary, history.length))
    const calibration = sessionState.usageCalibration
    const input: Omit<TurnInput, 'prepareMessages'> = {
      history,
      thinkingEffort,
      signal,
      toolContext: tools.toolContext,
      toolsAllowed: keepToolsForCache || toolsAllowed,
      applicationInputBudgetTokens: budget.applicationInputBudgetTokens,
      activeFolds: sessionState.activeFolds.length ? sessionState.activeFolds : undefined,
      calibrationFactor: calibration.samples ? calibration.factor : undefined,
      idleTtlExpired,
      snipSuperseded: midTurnSnipEnabled || idleTtlExpired
    }
    const assemble = (
      messages: readonly ChatProviderMessage[],
      mapHistoryIndex?: (index: number) => number,
      classifyOptions?: ClassifyHistoryEntryOptions,
      trace?: ProjectionTraceCollector
    ) =>
      assembleRingContext(rings, {
        history: messages,
        boundary,
        staticExtras,
        dynamicExtras: [...dynamicExtras, ...memoryMessages],
        mapHistoryIndex,
        classifyOptions,
        tailNotices: latchedTailNotices,
        trace
      })
    return { input, assemble, now, boundary, idleElapsedMs, idleTtlExpired }
  }

  // Preparing an input can fail or be retried. Leave the session queue intact until
  // the parent journals a model response or a successful explicit wait result.
  const pendingNotices = sessionState.backgroundCompletionNotices
  const stagedKeys = new Set<string>()
  const stagedMessages = new Set<WorkerMessage>()
  const verifiedEmptyRevisions = new Map<string, number>()
  const turnBoundPolicies = new Set<string>()
  const currentSettlementRevision = (): number =>
    Math.max(
      tools.coordinator?.settlementRevision ?? 0,
      sessionState.subagentTreeState?.settlementRevision ?? 0
    )
  const canSkipPersistedNoticeQuery = (policyKey: string): boolean => {
    if (!turnBoundPolicies.has(policyKey)) {
      return false
    }
    if ((tools.coordinator?.activeWorkerCount ?? 0) > 0 || stagedKeys.size > 0) {
      return false
    }
    return verifiedEmptyRevisions.get(policyKey) === currentSettlementRevision()
  }
  const backgroundNoticePolicy = (): string | undefined => {
    if (!tools.noticePolicyKey || activeTools.hasAnyExecutionGate()) return
    const names = activeTools.getActiveTools()
    if (!names.includes('SpawnAgent') && !names.includes('WaitAgents')) return
    return tools.noticePolicyKey
  }
  const hasPendingNotices = (): boolean => {
    const policyKey = backgroundNoticePolicy()
    if (!policyKey) return false
    if (tools.coordinator?.hasWorkerMessages()) return true
    if (acceptedHandle.stageBackgroundNotices) {
      if (canSkipPersistedNoticeQuery(policyKey)) return false
      const hasPending = acceptedHandle.hasPendingBackgroundNotices?.(policyKey) ?? false
      if (hasPending) {
        verifiedEmptyRevisions.delete(policyKey)
      }
      return hasPending
    }
    return [...pendingNotices.values()].some(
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
        const activeBefore = tools.coordinator?.activeWorkerCount ?? 0
        turnBoundPolicies.add(policyKey)
        pending = acceptedHandle.stageBackgroundNotices(policyKey)
        if (
          pending.length === 0 &&
          activeBefore === 0 &&
          (tools.coordinator?.activeWorkerCount ?? 0) === 0 &&
          stagedKeys.size === 0 &&
          currentSettlementRevision() === revBefore
        ) {
          verifiedEmptyRevisions.set(policyKey, revBefore)
        } else if (pending.length > 0) {
          verifiedEmptyRevisions.delete(policyKey)
        }
      }
    } else {
      pending = [...pendingNotices.values()].filter((notice) => notice.policyKey === policyKey)
    }
    // Explicit waits consume the same turn-local mailbox. A report may follow an
    // unread question from the same worker, so deliver updates before settlements.
    const notices: string[] = []
    for (const entry of tools.coordinator?.pendingWorkerMessages() ?? []) {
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
    closeParentTurn: tools.coordinator?.openParentTurn(
      () => Boolean(backgroundNoticePolicy()) && !signal.aborted,
      hasPendingNotices
    ),
    registry: tools.registry,
    history: initial,
    boundary: currentBoundary,
    enableMidTurnSnip() {
      midTurnSnipEnabled = true
    },
    async awaitBackgroundNotices(remainingMs) {
      if ((remainingMs !== undefined && remainingMs <= 0) || !backgroundNoticePolicy()) return false
      if (hasPendingNotices()) return true
      const { coordinator } = tools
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
      tools.coordinator?.acknowledgeWorkerMessages(stagedMessages)
      stagedMessages.clear()
      for (const key of stagedKeys) pendingNotices.delete(key)
      stagedKeys.clear()
    },
    acknowledgeWaitedSubagents(details) {
      if (!pendingNotices.size) return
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
        workspace.attemptMemory.preview(history)
      )
      const { estimatedInputTokens, applicationInputBudgetTokens } = estimateTurnInput({
        ...input,
        stepIndex: sessionState.modelStepCount + 1,
        prepareMessages: (messages, map) => assemble(messages, map).builder.getMessages()
      })
      return { estimatedInputTokens, applicationInputBudgetTokens }
    },
    applyMidTurnCompaction(retainedHandles, compactionDecision) {
      if (retainedHandles && retainedHandles.length > 0 && workspace.observations) {
        workspace.observations.pruneRetaining(new Set(retainedHandles))
      } else {
        workspace.observations?.clear()
      }
      sessionState.activeFolds.length = 0
      sessionState.latchedScopedGuidance.length = 0
      latchedTailNotices.length = 0
      stagedMessages.clear()
      stagedKeys.clear()
      midTurnSnipEnabled = false
      midTurnCompactedCount += 1
      if (compactionDecision !== undefined) midTurnCompactionDecision = compactionDecision
      currentBoundary = 1
      preparedContext.boundary = 1
      sessionState.workspaceGeneration += 1
      sessionState.lastReportedInputTokens = undefined
      sessionState.lastReclaimedObservationTokens = undefined
    },
    recordStepUsage(usage) {
      applyReportedStepUsage(usage, sessionState)
    },
    prepareStep(history, thinkingEffort, toolsAllowed, stepBoundary, stepContext, diagnostics) {
      callbacks.setLatestFoldHistory(history)
      const activeToolStep = activeTools.prepareStep(effectiveCacheRetention)
      latchTailNotices({
        history,
        guidance: workspace.activity.takeGuidance(),
        asyncNotice: workspace.planFence.takePendingAsyncNotice(),
        activeToolNotice: activeToolStep.notice,
        backgroundSubagentNotices: stageBackgroundNotices(),
        latchedScopedGuidance: sessionState.latchedScopedGuidance,
        latchedTailNotices
      })
      const stepToolsAllowed = toolsAllowed && !activeToolStep.allDisabled
      const stepIndex = stepContext !== undefined ? (sessionState.modelStepCount += 1) : undefined
      const memoryMessages = workspace.attemptMemory.pin(history)
      const { input, assemble, now, boundary, idleElapsedMs, idleTtlExpired } = stepInput(
        history,
        thinkingEffort,
        stepToolsAllowed,
        stepBoundary,
        memoryMessages
      )
      sessionState.lastStepAtMs = now
      const captureProjection = stepContext !== undefined
      const trace = captureProjection ? new ProjectionTraceCollector() : undefined
      let assembled: ReturnType<typeof assemble> | undefined
      const prepared = prepareTurnInput({
        ...input,
        anchors: sessionState.anchors,
        stepIndex,
        trace,
        prepareMessages: (messages, mapHistoryIndex) => {
          assembled = assemble(messages, mapHistoryIndex, diagnostics, trace)
          return assembled.builder.toMessages()
        }
      })
      if (!assembled) {
        throw new Error('prepareTurnInput completed without assembling context messages.')
      }
      const stepBuilder = assembled.builder
      stepBuilder.bindProjected(prepared.request.messages, prepared.measurement, {
        calibrationFactor: prepared.calibrationFactor,
        rawEstimatedInputTokens: prepared.rawEstimatedInputTokens
      })
      const toolsPinnedForCache = Boolean(
        !stepToolsAllowed && keepToolsForCache && prepared.request.tools?.length
      )
      if (toolsPinnedForCache || (!stepToolsAllowed && wireProtocol === 'ollama')) {
        prepared.request.toolChoice = 'none'
      }

      const calibrationFactor = prepared.calibrationFactor
      if (admission.referencesPending) {
        admitOptionalReferences({
          state: admission,
          history: assembled.history,
          boundary: assembled.boundary,
          toolsAllowed: stepToolsAllowed,
          stepNumber: stepContext?.step ?? 1,
          ring1: rings.ring1,
          handoff,
          staticExtras,
          dynamicExtras,
          builder: stepBuilder
        })
      }
      const verifyNudgeDecision = applyVerifyNudge(stepBuilder, history, boundary, stepToolsAllowed)
      const resolvedToolChoice: 'auto' | 'none' =
        prepared.request.toolChoice === 'none' ? 'none' : 'auto'
      const anchorReconcile = stepBuilder.reconcileAnchors(
        sessionState.anchors,
        prepared.request.tools,
        Boolean(workspace.sources || workspace.memory),
        {
          toolChoice: resolvedToolChoice,
          thinkingEffort,
          cacheRetention: effectiveCacheRetention,
          stepIndex: stepContext?.step,
          estimatedTokens: prepared.measurement.estimatedInputTokens
        }
      )
      updateSessionHotCache({
        sessionState,
        cacheRetention: effectiveCacheRetention,
        ring1: rings.ring1,
        staticExtras,
        extensionPrefixMessages: diagnostics?.extensionPrefixMessages,
        toolDefinitions: tools.toolContext?.definitions,
        sessionId,
        reclaimedObservationTokens: prepared.reclaimedObservationTokens
      })
      // Snapshot settled warm prefix before appending any transient tail runtime meter.
      const forkContext = buildSubagentForkContext({
        messages: prepared.request.messages,
        tools: prepared.request.tools,
        idleTtlExpired,
        prefixCacheWarm:
          stepContext !== undefined && effectiveCacheRetention !== 'none' && !idleTtlExpired,
        sessionId,
        applicationInputBudgetTokens: budget.applicationInputBudgetTokens
      })
      callbacks.setLatestForkContext(forkContext)
      enrichStepRequestAndMeasurement({
        prepared,
        sessionState,
        workspace: workspace.sources,
        effectiveCacheRetention,
        sessionId
      })
      const runtimeMeterEnabled = budget.runtimeMeter !== false
      const foldableSpans =
        tools.foldContextAvailable && (runtimeMeterEnabled || captureProjection)
          ? computeFoldableSpans(history, collectFoldedCallIds(sessionState.activeFolds), {
              mutatedToolCallIds: sessionState.mutatedCodeModeCallIds
            })
          : undefined
      const runtimeMeterDecision = applyRuntimeMeterToStep({
        prepared,
        sessionState,
        history,
        stepContext,
        enabled: runtimeMeterEnabled && diagnostics?.suppressRuntimeMeter !== true,
        maxDurationMs: budget.maxDurationMs,
        unverifiedModifiedFiles: workspace.activity.unverifiedCount,
        foldableSpans,
        foldContextAvailable: tools.foldContextAvailable,
        stepBuilder,
        calibrationFactor
      })
      prepared.rawEstimatedInputTokens = stepBuilder.rawEstimatedInputTokens

      if (captureProjection) {
        prepared.projection = recordStepProjectionSnapshot({
          turn: projectionTurn,
          stepNum: stepContext.step,
          now,
          stepBuilder,
          prepared,
          memoryMessages,
          thinkingEffort,
          diagnostics,
          tools: {
            allowed: stepToolsAllowed,
            choice: resolvedToolChoice,
            pinnedForCache: toolsPinnedForCache
          },
          idle: {
            expired: idleTtlExpired,
            elapsedMs: idleElapsedMs
          },
          decisions: {
            verifyNudge: verifyNudgeDecision,
            runtimeMeter: runtimeMeterDecision,
            compaction: midTurnCompactionDecision ?? budget.getCompactionDecision?.()
          },
          state: {
            midTurnCompactedCount,
            midTurnSnipEnabled,
            anchorReconcile,
            lastStepFinalEstimatedTokens,
            foldableSpans,
            planFence: workspace.planFence.getProjectionSummary(),
            unverifiedModifiedFiles: workspace.activity.unverifiedCount
          }
        })
      }

      lastStepFinalEstimatedTokens = prepared.measurement.estimatedInputTokens
      sessionState.lastEstimatedInputTokens = stepBuilder.rawEstimatedInputTokens
      return prepared
    }
  }
  return preparedContext
}

export { createPreparedTurnContext }
