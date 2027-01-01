import type {
  CacheRetention,
  ChatProviderMessage,
  ChatProviderTool,
  ChatProviderToolCallPart,
  ChatProviderToolResultPart,
  ProviderUsage
} from '@mico/ai-providers'
import { ATTRIBUTED_PREFIXES, type ContextProjectionOptionalDecision } from '@mico/protocol'
import type { SubagentForkContext } from '../../agents/orchestration/types'
import type { HotCacheCompactionContext } from '../../context/compaction/summarizer'
import { scaleCalibratedTokenCount, updateTokenCalibration } from '../../context/context-estimator'
import type { FoldableSpan } from '../../context/pipeline/folding'
import type { PreparedProviderInput } from '../../context/pipeline/prepare-turn-input'
import type { ContextBuilder } from '../../context/projection/context-builder'
import { buildRuntimeMeter, optionalReference } from '../../context/projection/optional-input'
import { computeYoungDalyOptimalInterval } from '../../governance/verification/young-daly'
import { parseFilePathArgument } from '../../workspace/fs/tracked-path'
import { RECOMMENDED_GUIDANCE_MAX_BYTES } from '../../workspace/project-guidance'
import type { WorkspaceDiscovery, WorkspaceSources } from '../../workspace/sources'
import type { SessionTurnState } from '../session-runtime'
import { tryAdmitOptionalReference } from './optional-references'
import type { Ring1PrefixBundle } from './ring-assembly'
import type { TurnStepContext } from './turn-types'

const DEFAULT_YOUNG_DALY_VERIFY_COST = 2
const DEFAULT_YOUNG_DALY_STEP_FAILURE_RATE = 0.05
const RECOMMENDED_VERIFY_INTERVAL =
  computeYoungDalyOptimalInterval(
    DEFAULT_YOUNG_DALY_VERIFY_COST,
    DEFAULT_YOUNG_DALY_STEP_FAILURE_RATE
  ) ?? undefined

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
  sessionState: SessionTurnState
): void {
  const parsed = extractReportedUsageMetrics(usage)
  if (!parsed) return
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
}

interface UpdateSessionHotCacheInput {
  readonly sessionState: SessionTurnState
  readonly cacheRetention: CacheRetention
  readonly ring1: Ring1PrefixBundle
  readonly staticExtras: readonly ChatProviderMessage[]
  readonly extensionPrefixMessages: readonly ChatProviderMessage[] | undefined
  readonly toolDefinitions: readonly ChatProviderTool[] | undefined
  readonly sessionId: string | undefined
  readonly reclaimedObservationTokens: number
}

function updateSessionHotCache(input: UpdateSessionHotCacheInput): void {
  const attributedContextMessages: ChatProviderMessage[] = [
    ...input.ring1.staticWorkspaceContext,
    ...input.staticExtras,
    ...(input.extensionPrefixMessages ?? [])
  ]
  const hotCacheContext: HotCacheCompactionContext = {
    cacheRetention: input.cacheRetention
  }
  if (input.ring1.system) hotCacheContext.systemPrompt = input.ring1.system
  if (attributedContextMessages.length > 0) {
    hotCacheContext.attributedContextMessages = attributedContextMessages
  }
  if (input.toolDefinitions?.length) {
    hotCacheContext.tools = input.toolDefinitions
  }
  if (input.sessionId !== undefined) {
    hotCacheContext.sessionId = input.sessionId
  }
  input.sessionState.hotCacheContext = hotCacheContext
  input.sessionState.lastReclaimedObservationTokens = input.reclaimedObservationTokens
}

interface MutableSubagentForkContext {
  messages: readonly ChatProviderMessage[]
  tools?: readonly ChatProviderTool[]
  sessionId?: string
  inputBudgetTokens?: number
  idleTtlExpired: boolean
  prefixCacheWarm?: boolean
}

interface BuildSubagentForkContextInput {
  readonly messages: readonly ChatProviderMessage[]
  readonly tools: readonly ChatProviderTool[] | undefined
  readonly idleTtlExpired: boolean
  readonly prefixCacheWarm?: boolean
  readonly sessionId: string | undefined
  readonly applicationInputBudgetTokens: number | false | undefined
}

/**
 * Snapshots settled warm prefix before appending any transient tail runtime meter so
 * forked subagent workers inherit parent KV-cache bytes without parent meter noise.
 */
function buildSubagentForkContext(input: BuildSubagentForkContextInput): SubagentForkContext {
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
  if (input.prefixCacheWarm) {
    nextForkContext.prefixCacheWarm = true
  }
  return nextForkContext
}

interface EnrichStepRequestAndMeasurementInput {
  readonly prepared: PreparedProviderInput
  readonly sessionState: SessionTurnState
  readonly workspace: WorkspaceSources | WorkspaceDiscovery | undefined
  readonly effectiveCacheRetention: CacheRetention
  readonly sessionId: string | undefined
}

function enrichStepRequestAndMeasurement(input: EnrichStepRequestAndMeasurementInput): void {
  const { prepared, sessionState, workspace, effectiveCacheRetention, sessionId } = input
  if (sessionState.lastCacheHitRate !== undefined) {
    prepared.measurement.cacheHitRate = sessionState.lastCacheHitRate
  }
  if (workspace?.rootGuidanceBytes !== undefined && workspace.rootGuidanceBytes > 0) {
    prepared.measurement.guidanceDiagnostics = {
      rootBytes: workspace.rootGuidanceBytes,
      recommendedMaxBytes: RECOMMENDED_GUIDANCE_MAX_BYTES,
      exceedsRecommendedBytes: Boolean(workspace.rootGuidanceExceedsRecommended)
    }
  }
  prepared.request.cacheRetention = effectiveCacheRetention
  prepared.request.collectPerformanceMetrics = true
  if (sessionId !== undefined) prepared.request.sessionId = sessionId
}

const REPEATED_EDITS = 3

function settledWriteFilePath(
  call: ChatProviderToolCallPart,
  result?: ChatProviderToolResultPart
): string | undefined {
  if (
    !result ||
    result.isError ||
    call.toolName !== result.toolName ||
    call.toolCallId !== result.toolCallId ||
    (call.toolName !== 'Write' && call.toolName !== 'Edit')
  ) {
    return undefined
  }
  return parseFilePathArgument(call.argumentsJson)
}

/**
 * Consecutive single-file mutations without an intervening check are a
 * signal to verify, never a reason to grant permissions or stop the loop.
 */
function repeatedFileChanges(history: readonly ChatProviderMessage[], boundary: number): boolean {
  const start = history.length - 2 * REPEATED_EDITS
  if (start < boundary) return false
  let path: string | undefined
  for (let index = history.length - 1; index > start; index -= 2) {
    const results = history[index]
    const assistant = history[index - 1]
    if (results.role !== 'tool' || results.parts.length !== 1 || assistant.role !== 'assistant') {
      return false
    }
    const call = assistant.parts.find((part) => part.type === 'tool-call')
    if (!call) return false
    const target = settledWriteFilePath(call, results.parts[0])
    if (!target || (path && target !== path)) return false
    path = target
  }
  return true
}

const verifyChanges = optionalReference(
  `${ATTRIBUTED_PREFIXES.verifyNudge} Inspect the current diff and verify the requested behavior before another edit. If the same issue persists, reconsider the approach.`,
  'conversationText'
)

function applyVerifyNudge(
  stepBuilder: ContextBuilder,
  history: readonly ChatProviderMessage[],
  effectiveBoundary: number,
  stepToolsAllowed: boolean
): ContextProjectionOptionalDecision | undefined {
  if (!stepToolsAllowed || !repeatedFileChanges(history, effectiveBoundary)) return undefined
  return tryAdmitOptionalReference({
    builder: stepBuilder,
    item: verifyChanges,
    ring: 'tail',
    source: 'verify_nudge',
    entrySource: 'runtime_warning',
    label: 'Verification nudge',
    detail: 'Triggered after repeated edits to the same file',
    admittedReason: 'Appended after repeated edits to one file'
  })
}

interface ApplyRuntimeMeterInput {
  readonly prepared: PreparedProviderInput
  readonly sessionState: SessionTurnState
  readonly history: readonly ChatProviderMessage[]
  readonly stepContext: TurnStepContext | undefined
  readonly enabled: boolean
  readonly maxDurationMs: number | undefined
  readonly unverifiedModifiedFiles: number
  readonly foldableSpans: readonly FoldableSpan[] | undefined
  readonly foldContextAvailable: boolean
  readonly stepBuilder: ContextBuilder
  readonly calibrationFactor?: number
}

function applyRuntimeMeterToStep(input: ApplyRuntimeMeterInput): ContextProjectionOptionalDecision {
  if (!input.enabled) {
    return {
      source: 'runtime_meter',
      label: 'Transient runtime meter',
      status: 'skipped_policy',
      tokens: 0,
      reason: 'Disabled by turn policy'
    }
  }

  const remainingDurationMs =
    input.maxDurationMs !== undefined && input.stepContext?.elapsedMs !== undefined
      ? Math.max(0, input.maxDurationMs - input.stepContext.elapsedMs)
      : undefined
  const built = buildRuntimeMeter(input.prepared.request, input.prepared.measurement, {
    history: input.history,
    step: input.stepContext?.step,
    maxSteps: input.stepContext?.maxSteps,
    elapsedMs: input.stepContext?.elapsedMs,
    remainingDurationMs,
    maxDurationMs: input.maxDurationMs,
    stepsSinceLastVerify: input.sessionState.stepsSinceLastVerify,
    recommendedVerifyInterval: RECOMMENDED_VERIFY_INTERVAL,
    cacheHitRate: input.sessionState.lastCacheHitRate,
    unverifiedModifiedFiles: input.unverifiedModifiedFiles,
    foldableSpans: input.foldableSpans,
    foldContextAvailable: input.foldContextAvailable,
    calibrationFactor: input.calibrationFactor
  })
  if (!built.item) {
    return {
      source: 'runtime_meter',
      label: 'Transient runtime meter',
      status: 'skipped_policy',
      tokens: 0,
      reason: built.reason
    }
  }
  const effectiveCost = scaleCalibratedTokenCount(built.item.cost, input.calibrationFactor)
  const admitted = input.stepBuilder.tryAdmit({
    item: built.item,
    meta: {
      ring: 'tail',
      source: 'runtime_meter',
      bucket: built.item.bucket,
      label: 'Transient runtime meter',
      detail: built.reason
    }
  })
  if (admitted) {
    return {
      source: 'runtime_meter',
      label: 'Transient runtime meter',
      status: 'admitted',
      tokens: effectiveCost,
      reason: built.reason
    }
  }
  return {
    source: 'runtime_meter',
    label: 'Transient runtime meter',
    status: 'skipped_budget',
    tokens: effectiveCost,
    reason: 'Skipped: exceeds remaining input budget'
  }
}

export {
  applyReportedStepUsage,
  applyRuntimeMeterToStep,
  applyVerifyNudge,
  buildSubagentForkContext,
  enrichStepRequestAndMeasurement,
  RECOMMENDED_VERIFY_INTERVAL,
  updateSessionHotCache
}
