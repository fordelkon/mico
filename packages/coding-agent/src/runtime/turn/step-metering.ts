import type { ModelLoopPrepareStepContext } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProviderMessage,
  ChatProviderTool,
  ProviderUsage
} from '@mico/ai-providers'
import type { ContextMeasurement, ContextProjectionOptionalDecision } from '@mico/protocol'
import type { SessionTurnState } from '../session-runtime'
import type { HotCacheCompactionContext } from '../../context/compaction/summarizer'
import { updateTokenCalibration } from '../../context/context-estimator'
import { RECOMMENDED_GUIDANCE_MAX_BYTES } from '../../workspace/project-guidance'
import { computeFoldableSpans, type FoldableSpan } from '../../context/observations/foldable-spans'
import { repeatedFileChanges } from '../../context/observations/observations'
import { computeYoungDalyOptimalInterval } from '../../context/observations/young-daly'
import type { ContextBuilder } from '../../context/context-builder'
import {
  appendRuntimeMeter,
  insertOptionalReference,
  optionalReference
} from '../../context/optional-input'
import type { PreparedProviderInput } from '../../context/compression/budget-projection'
import type { ActiveContextFold } from '../../context/compression/snip-and-archive'
import type { SubagentForkContext } from '../../agents/orchestration/types'
import type { WorkspaceDiscovery, WorkspaceSources } from '../../workspace/sources'
import { collectFoldedCallIds, type Ring1PrefixBundle } from './ring-assembly'

const SHORT_CACHE_TTL_MS = 5.5 * 60_000
const LONG_CACHE_TTL_MS = 55 * 60_000
const DEFAULT_YOUNG_DALY_VERIFY_COST = 2
const DEFAULT_YOUNG_DALY_STEP_FAILURE_RATE = 0.05

interface ReportedUsageMetrics {
  readonly totalInputTokens: number
  readonly cacheHitRate?: number
}

function validNonNegativeTokens(value?: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : 0
}

function extractReportedUsageMetrics(
  usage: ProviderUsage | undefined
): ReportedUsageMetrics | undefined {
  if (!usage) return undefined
  const hasInputUsage =
    usage.inputTokens !== undefined ||
    usage.cachedInputTokens !== undefined ||
    usage.cacheWriteTokens !== undefined
  if (!hasInputUsage) return undefined
  const totalInputTokens =
    validNonNegativeTokens(usage.inputTokens) +
    validNonNegativeTokens(usage.cachedInputTokens) +
    validNonNegativeTokens(usage.cacheWriteTokens)
  if (usage.cachedInputTokens !== undefined && totalInputTokens > 0) {
    return {
      totalInputTokens,
      cacheHitRate: Math.min(
        1,
        Math.max(0, validNonNegativeTokens(usage.cachedInputTokens) / totalInputTokens)
      )
    }
  }
  return { totalInputTokens }
}

/** Updates session EMA calibration and cache hit rate from provider-reported step usage. */
function applyReportedStepUsage(
  usage: ProviderUsage | undefined,
  sessionState: SessionTurnState | undefined
): number | undefined {
  const parsed = extractReportedUsageMetrics(usage)
  if (!parsed) return undefined
  if (sessionState) {
    if (sessionState.lastEstimatedInputTokens !== undefined) {
      sessionState.usageCalibration = updateTokenCalibration(
        sessionState.usageCalibration,
        sessionState.lastEstimatedInputTokens,
        parsed.totalInputTokens
      )
    }
    sessionState.lastReportedInputTokens = parsed.totalInputTokens
    // Reported usage reflects post-eviction input tokens for the step just completed.
    sessionState.lastReclaimedObservationTokens = 0
    if (parsed.cacheHitRate !== undefined) {
      sessionState.lastCacheHitRate = parsed.cacheHitRate
    }
    return undefined
  }
  return parsed.cacheHitRate
}

function buildHotCacheCompactionContext(input: {
  readonly cacheRetention: CacheRetention
  readonly system: string
  readonly staticWorkspaceContext: readonly ChatProviderMessage[]
  readonly staticExtras: readonly ChatProviderMessage[]
  readonly extensionPrefixMessages: readonly ChatProviderMessage[] | undefined
  readonly toolDefinitions: readonly ChatProviderTool[] | undefined
  readonly sessionId: string | undefined
}): HotCacheCompactionContext {
  const attributedContextMessages: ChatProviderMessage[] = [
    ...input.staticWorkspaceContext,
    ...input.staticExtras,
    ...(input.extensionPrefixMessages ?? [])
  ]
  const hotCacheContext: HotCacheCompactionContext = {
    cacheRetention: input.cacheRetention
  }
  if (input.system) hotCacheContext.systemPrompt = input.system
  if (attributedContextMessages.length > 0) {
    hotCacheContext.attributedContextMessages = attributedContextMessages
  }
  if (input.toolDefinitions?.length) {
    hotCacheContext.tools = input.toolDefinitions
  }
  if (input.sessionId !== undefined) {
    hotCacheContext.sessionId = input.sessionId
  }
  return hotCacheContext
}

interface MutableSubagentForkContext {
  messages: readonly ChatProviderMessage[]
  tools?: readonly ChatProviderTool[]
  sessionId?: string
  inputBudgetTokens?: number
  idleTtlExpired: boolean
}

function buildSubagentForkContext(input: {
  readonly messages: readonly ChatProviderMessage[]
  readonly tools: readonly ChatProviderTool[] | undefined
  readonly idleTtlExpired: boolean
  readonly sessionId: string | undefined
  readonly applicationInputBudgetTokens: number | false | undefined
}): SubagentForkContext {
  const nextForkContext: MutableSubagentForkContext = {
    messages: [...input.messages],
    idleTtlExpired: input.idleTtlExpired
  }
  if (input.tools !== undefined) {
    nextForkContext.tools = input.tools
  }
  if (input.sessionId !== undefined) {
    nextForkContext.sessionId = input.sessionId
  }
  if (
    input.applicationInputBudgetTokens !== undefined &&
    input.applicationInputBudgetTokens !== false &&
    input.applicationInputBudgetTokens > 0
  ) {
    nextForkContext.inputBudgetTokens = input.applicationInputBudgetTokens
  }
  return nextForkContext
}

const verifyChanges = optionalReference(
  'Repeated file changes without an intervening check. Inspect the current diff and verify the requested behavior before another edit. If the same issue persists, reconsider the approach.',
  'conversationText'
)

function applyVerifyNudge(
  messages: ChatProviderMessage[],
  measurement: ContextMeasurement,
  history: readonly ChatProviderMessage[],
  effectiveBoundary: number,
  stepToolsAllowed: boolean,
  stepBuilder: ContextBuilder | undefined
): ContextProjectionOptionalDecision | undefined {
  if (!stepToolsAllowed || !repeatedFileChanges(history, effectiveBoundary)) return undefined
  const inserted = insertOptionalReference(messages, measurement, verifyChanges)
  if (inserted) {
    stepBuilder?.add({
      message: verifyChanges.message,
      ring: 'tail',
      source: 'runtime_warning',
      bucket: 'conversationText',
      label: 'Verification nudge',
      detail: 'Triggered after repeated edits to the same file'
    })
    return {
      source: 'verify_nudge',
      label: 'Verification nudge',
      status: 'admitted',
      tokens: verifyChanges.cost,
      reason: 'Appended after repeated edits to one file'
    }
  }
  return {
    source: 'verify_nudge',
    label: 'Verification nudge',
    status: 'skipped_budget',
    tokens: verifyChanges.cost,
    reason: 'Skipped: exceeds remaining input budget'
  }
}

interface ApplyRuntimeMeterInput {
  readonly prepared: PreparedProviderInput
  readonly history: readonly ChatProviderMessage[]
  readonly stepContext: ModelLoopPrepareStepContext | undefined
  readonly runtimeMeterEnabled: boolean
  readonly suppressRuntimeMeter: boolean | undefined
  readonly maxDurationMs: number | undefined
  readonly stepsSinceLastVerify: number
  readonly activeCacheHitRate: number | undefined
  readonly unverifiedModifiedFiles: number
  readonly foldableSpans: readonly FoldableSpan[] | undefined
  readonly foldContextAvailable: boolean
  readonly stepBuilder: ContextBuilder | undefined
}

interface RuntimeMeterStepResult {
  readonly decision: ContextProjectionOptionalDecision
  readonly recommendedVerifyInterval: number | undefined
}

function applyRuntimeMeterToStep(input: ApplyRuntimeMeterInput): RuntimeMeterStepResult {
  const recommendedVerifyInterval =
    computeYoungDalyOptimalInterval(
      DEFAULT_YOUNG_DALY_VERIFY_COST,
      DEFAULT_YOUNG_DALY_STEP_FAILURE_RATE
    ) ?? undefined

  if (!input.runtimeMeterEnabled || input.suppressRuntimeMeter === true) {
    return {
      recommendedVerifyInterval,
      decision: {
        source: 'runtime_meter',
        label: 'Transient runtime meter',
        status: 'skipped_policy',
        tokens: 0,
        reason: 'Disabled by turn policy'
      }
    }
  }

  const remainingDurationMs =
    input.maxDurationMs !== undefined && input.stepContext?.elapsedMs !== undefined
      ? Math.max(0, input.maxDurationMs - input.stepContext.elapsedMs)
      : undefined
  const meterResult = appendRuntimeMeter(input.prepared.request, input.prepared.measurement, {
    history: input.history,
    step: input.stepContext?.step,
    maxSteps: input.stepContext?.maxSteps,
    elapsedMs: input.stepContext?.elapsedMs,
    remainingDurationMs,
    maxDurationMs: input.maxDurationMs,
    stepsSinceLastVerify: input.stepsSinceLastVerify,
    recommendedVerifyInterval,
    cacheHitRate: input.activeCacheHitRate,
    unverifiedModifiedFiles: input.unverifiedModifiedFiles,
    foldableSpans: input.foldableSpans,
    foldContextAvailable: input.foldContextAvailable
  })
  if (meterResult.appended) {
    const meterMessage = input.prepared.request.messages[input.prepared.request.messages.length - 1]
    if (meterMessage) {
      input.stepBuilder?.add({
        message: meterMessage,
        ring: 'tail',
        source: 'runtime_meter',
        bucket: 'conversationText',
        label: 'Transient runtime meter',
        detail: meterResult.reason
      })
    }
    return {
      recommendedVerifyInterval,
      decision: {
        source: 'runtime_meter',
        label: 'Transient runtime meter',
        status: 'admitted',
        tokens: meterResult.cost ?? 0,
        reason: meterResult.reason
      }
    }
  }
  return {
    recommendedVerifyInterval,
    decision: {
      source: 'runtime_meter',
      label: 'Transient runtime meter',
      status: meterResult.cost !== undefined ? 'skipped_budget' : 'skipped_policy',
      tokens: meterResult.cost ?? 0,
      reason: meterResult.reason
    }
  }
}

interface FinalizeStepMeteringInput {
  readonly prepared: PreparedProviderInput
  readonly history: readonly ChatProviderMessage[]
  readonly stepContext: ModelLoopPrepareStepContext | undefined
  readonly sessionId: string | undefined
  readonly sessionState: SessionTurnState | undefined
  readonly localLastCacheHitRate: number | undefined
  readonly effectiveCacheRetention: CacheRetention
  readonly idleTtlExpired: boolean
  readonly applicationInputBudgetTokens: number | false | undefined
  readonly ring1: Ring1PrefixBundle
  readonly staticExtras: readonly ChatProviderMessage[]
  readonly extensionPrefixMessages: readonly ChatProviderMessage[] | undefined
  readonly toolDefinitions: readonly ChatProviderTool[] | undefined
  readonly workspace: WorkspaceSources | WorkspaceDiscovery | undefined
  readonly activeFolds: readonly ActiveContextFold[]
  readonly foldContextAvailable: boolean
  readonly mutatedCodeModeCallIds?: ReadonlySet<string>
  readonly captureProjection: boolean
  readonly runtimeMeterEnabled: boolean
  readonly suppressRuntimeMeter: boolean | undefined
  readonly maxDurationMs: number | undefined
  readonly stepsSinceLastVerify: number
  readonly unverifiedModifiedFiles: number
  readonly stepBuilder: ContextBuilder | undefined
}

interface FinalizeStepMeteringResult {
  readonly forkContext: SubagentForkContext
  readonly foldableSpans: readonly FoldableSpan[] | undefined
  readonly runtimeMeterDecision: ContextProjectionOptionalDecision
  readonly recommendedVerifyInterval: number | undefined
}

function finalizeStepMetering(input: FinalizeStepMeteringInput): FinalizeStepMeteringResult {
  const { prepared, sessionState } = input
  if (sessionState) {
    sessionState.hotCacheContext = buildHotCacheCompactionContext({
      cacheRetention: input.effectiveCacheRetention,
      system: input.ring1.system,
      staticWorkspaceContext: input.ring1.staticWorkspaceContext,
      staticExtras: input.staticExtras,
      extensionPrefixMessages: input.extensionPrefixMessages,
      toolDefinitions: input.toolDefinitions,
      sessionId: input.sessionId
    })
    sessionState.lastReclaimedObservationTokens = prepared.reclaimedObservationTokens
  }
  // Snapshot settled warm prefix before appending any transient tail runtime meter so
  // forked subagent workers inherit parent KV-cache bytes without parent meter noise.
  const forkContext = buildSubagentForkContext({
    messages: prepared.request.messages,
    tools: prepared.request.tools,
    idleTtlExpired: input.idleTtlExpired,
    sessionId: input.sessionId,
    applicationInputBudgetTokens: input.applicationInputBudgetTokens
  })
  const activeCacheHitRate = sessionState
    ? sessionState.lastCacheHitRate
    : input.localLastCacheHitRate
  if (activeCacheHitRate !== undefined) {
    prepared.measurement.cacheHitRate = activeCacheHitRate
  }
  if (input.workspace?.rootGuidanceBytes !== undefined && input.workspace.rootGuidanceBytes > 0) {
    prepared.measurement.guidanceDiagnostics = {
      rootBytes: input.workspace.rootGuidanceBytes,
      recommendedMaxBytes: RECOMMENDED_GUIDANCE_MAX_BYTES,
      exceedsRecommendedBytes: Boolean(input.workspace.rootGuidanceExceedsRecommended)
    }
  }
  const foldableSpans =
    input.foldContextAvailable && (input.runtimeMeterEnabled || input.captureProjection)
      ? computeFoldableSpans(
          input.history,
          collectFoldedCallIds(input.activeFolds),
          input.mutatedCodeModeCallIds !== undefined
            ? { mutatedToolCallIds: input.mutatedCodeModeCallIds }
            : undefined
        )
      : undefined
  const { decision: runtimeMeterDecision, recommendedVerifyInterval } = applyRuntimeMeterToStep({
    prepared,
    history: input.history,
    stepContext: input.stepContext,
    runtimeMeterEnabled: input.runtimeMeterEnabled,
    suppressRuntimeMeter: input.suppressRuntimeMeter,
    maxDurationMs: input.maxDurationMs,
    stepsSinceLastVerify: input.stepsSinceLastVerify,
    activeCacheHitRate,
    unverifiedModifiedFiles: input.unverifiedModifiedFiles,
    foldableSpans,
    foldContextAvailable: input.foldContextAvailable,
    stepBuilder: input.stepBuilder
  })
  prepared.request.cacheRetention = input.effectiveCacheRetention
  prepared.request.collectPerformanceMetrics = true
  if (input.sessionId !== undefined) prepared.request.sessionId = input.sessionId
  return { forkContext, foldableSpans, runtimeMeterDecision, recommendedVerifyInterval }
}

export {
  applyReportedStepUsage,
  applyRuntimeMeterToStep,
  applyVerifyNudge,
  buildHotCacheCompactionContext,
  buildSubagentForkContext,
  extractReportedUsageMetrics,
  finalizeStepMetering,
  LONG_CACHE_TTL_MS,
  SHORT_CACHE_TTL_MS
}
export type { FinalizeStepMeteringResult, ReportedUsageMetrics, RuntimeMeterStepResult }
