import type {
  CacheRetention,
  ChatProviderMessage,
  ChatProviderStreamInput,
  ChatProviderTool,
  ProviderUsage
} from '@mico/ai-providers'
import {
  ATTRIBUTED_PREFIXES,
  type ContextMeasurement,
  type ContextProjectionOptionalDecision
} from '@mico/protocol'
import type { SubagentForkContext } from '../../agents/orchestration/types'
import {
  type ContextBuilder,
  optionalReference,
  type OptionalReferenceItem
} from '../../context/assembly/context-builder'
import { updateTokenCalibration } from '../../context/budget/calibration'
import { estimateInputTokens } from '../../context/budget/estimator'
import type { HotCacheCompactionContext } from '../../context/compaction/summarizer'
import type { FoldableSpan } from '../../context/pipeline/folding'
import type { PreparedProviderInput } from '../../context/pipeline/prepare-turn-input'
import { settledWriteFilePath } from '../../context/pipeline/write-archival'
import { computeYoungDalyOptimalInterval } from '../../governance/verification/interval'
import { RECOMMENDED_GUIDANCE_MAX_BYTES } from '../../workspace/project-guidance'
import type { WorkspaceDiscovery, WorkspaceSources } from './workspace-sources'
import type { SessionRuntimeState } from '../session/runtime'
import { tryAdmitOptionalReference } from './optional-references'
import type { Ring1PrefixBundle } from './ring-assembly'
import type { TurnStepContext } from './types'

const RUNTIME_METER_STEP_RATIO = 0.6
const RUNTIME_METER_BUDGET_RATIO = 0.7
const RUNTIME_METER_FOLD_HINT_RATIO = 0.75
const RUNTIME_METER_STRONG_FOLD_RATIO = 0.9
const RUNTIME_METER_REMAINING_TIME_RATIO = 0.3
const RUNTIME_METER_URGENT_TIME_RATIO = 0.15
const RUNTIME_METER_COST_RATIO = 0.7
const MAX_FOLDABLE_SPAN_EXAMPLES = 3

interface FoldableSpanHint {
  readonly spanKey: string
  readonly estimatedTokens?: number
}

interface RuntimeMeterInput {
  history: readonly ChatProviderMessage[]
  step?: number
  maxSteps?: number
  cacheHitRate?: number
  unverifiedModifiedFiles: number
  /** Optional wall-clock elapsed milliseconds for the current turn/run. */
  elapsedMs?: number
  /** Optional remaining wall-clock milliseconds before the turn/run deadline. */
  remainingDurationMs?: number
  /** Optional maximum wall-clock duration budget in milliseconds. */
  maxDurationMs?: number
  /** Optional cumulative spend in USD for the current run/session. */
  spentCostUsd?: number
  /** Optional maximum spend budget in USD. */
  maxCostUsd?: number
  /** Optional number of steps since the last passing verification run. */
  stepsSinceLastVerify?: number
  /** Optional Young-Daly recommended verification cadence in steps. */
  recommendedVerifyInterval?: number
  /**
   * Optional count or concrete summaries of completed exploration spans eligible for `FoldContext`.
   * Supplying concrete `FoldableSpanHint` entries lets the meter render 1-3 `spanKey` examples
   * with token counts (`Blockether/vis`).
   */
  foldableSpans?: number | readonly FoldableSpanHint[]
  /** Whether `FoldContext` is available in the current tool set (defaults to true). */
  foldContextAvailable?: boolean
  /** Optional provider-calibrated EMA token multiplier applied to measurement deltas. */
  calibrationFactor?: number
}

function isFoldableSpanHintList(
  value: number | readonly FoldableSpanHint[] | undefined
): value is readonly FoldableSpanHint[] {
  return Array.isArray(value)
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`
  }
  return String(Math.max(0, Math.round(tokens)))
}

function formatElapsedDuration(elapsedMs: number): string {
  if (elapsedMs < 1_000) {
    return `${Math.max(0, Math.round(elapsedMs))}ms`
  }
  if (elapsedMs < 60_000) {
    return `${(elapsedMs / 1_000).toFixed(1)}s`
  }
  const totalSeconds = Math.round(elapsedMs / 1_000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

function formatUsd(amount: number): string {
  const safe = Math.max(0, amount)
  if (safe === 0 || safe >= 0.01) {
    return `$${safe.toFixed(2)}`
  }
  return `$${safe.toFixed(4)}`
}

function formatSpanExamples(spans: readonly FoldableSpanHint[]): string {
  return spans
    .slice(0, MAX_FOLDABLE_SPAN_EXAMPLES)
    .map((span) =>
      span.estimatedTokens !== undefined &&
      Number.isFinite(span.estimatedTokens) &&
      span.estimatedTokens > 0
        ? `${span.spanKey} (~${formatCompactTokens(span.estimatedTokens)} tokens)`
        : span.spanKey
    )
    .join(', ')
}

type RuntimeMeterReason =
  | 'Suppressed on cold step 1 to keep prefix cache-aligned'
  | 'Below step (60%), budget (70%), time, cost, and verification thresholds'
  | `Appended at tail (${string})`

interface BuildRuntimeMeterResult {
  readonly item?: OptionalReferenceItem
  readonly reason: RuntimeMeterReason
  readonly text?: string
}

/**
 * Pure decision function that evaluates step/budget/time/cost/verify thresholds and
 * constructs the transient `[Runtime meter: ...]` item without mutating `request` or `measurement`.
 */
function buildRuntimeMeter(
  request: Pick<ChatProviderStreamInput, 'messages' | 'tools'>,
  measurement: ContextMeasurement | undefined,
  {
    history,
    step,
    maxSteps,
    cacheHitRate,
    unverifiedModifiedFiles,
    elapsedMs,
    remainingDurationMs,
    maxDurationMs,
    spentCostUsd,
    maxCostUsd,
    stepsSinceLastVerify,
    recommendedVerifyInterval,
    foldableSpans,
    foldContextAvailable,
    calibrationFactor
  }: RuntimeMeterInput
): BuildRuntimeMeterResult {
  const hasStepCap = step !== undefined && maxSteps !== undefined && maxSteps > 0
  const stepPressure = hasStepCap && step / maxSteps >= RUNTIME_METER_STEP_RATIO
  const budgetTokens = measurement?.applicationInputBudgetTokens
  const budgetRatio =
    measurement !== undefined && budgetTokens !== undefined && budgetTokens > 0
      ? measurement.estimatedInputTokens / budgetTokens
      : undefined
  // A cold first step should keep the same prefix as a cache-sharing summary.
  const budgetPressure =
    budgetRatio !== undefined &&
    budgetRatio >= RUNTIME_METER_BUDGET_RATIO &&
    (step === undefined ||
      step > 1 ||
      history.some((message) => message.role === 'assistant' || message.role === 'tool'))

  const hasTimeCap =
    remainingDurationMs !== undefined &&
    maxDurationMs !== undefined &&
    Number.isFinite(remainingDurationMs) &&
    Number.isFinite(maxDurationMs) &&
    maxDurationMs > 0
  const remainingTimeRatio = hasTimeCap
    ? Math.max(0, remainingDurationMs) / maxDurationMs
    : undefined
  const timePressure =
    remainingTimeRatio !== undefined && remainingTimeRatio <= RUNTIME_METER_REMAINING_TIME_RATIO
  const urgentTimePressure =
    remainingTimeRatio !== undefined && remainingTimeRatio <= RUNTIME_METER_URGENT_TIME_RATIO

  const hasCostCap =
    spentCostUsd !== undefined &&
    maxCostUsd !== undefined &&
    Number.isFinite(spentCostUsd) &&
    Number.isFinite(maxCostUsd) &&
    spentCostUsd >= 0 &&
    maxCostUsd > 0
  const costRatio = hasCostCap ? spentCostUsd / maxCostUsd : undefined
  const costPressure = costRatio !== undefined && costRatio >= RUNTIME_METER_COST_RATIO

  const verifyCadenceDue =
    unverifiedModifiedFiles > 0 &&
    stepsSinceLastVerify !== undefined &&
    recommendedVerifyInterval !== undefined &&
    Number.isFinite(stepsSinceLastVerify) &&
    Number.isFinite(recommendedVerifyInterval) &&
    recommendedVerifyInterval > 0 &&
    stepsSinceLastVerify >= recommendedVerifyInterval

  if (!stepPressure && !budgetPressure && !timePressure && !costPressure && !verifyCadenceDue) {
    const coldStepSuppressed =
      budgetRatio !== undefined &&
      budgetRatio >= RUNTIME_METER_BUDGET_RATIO &&
      step === 1 &&
      !history.some((message) => message.role === 'assistant' || message.role === 'tool')
    return {
      reason: coldStepSuppressed
        ? 'Suppressed on cold step 1 to keep prefix cache-aligned'
        : 'Below step (60%), budget (70%), time, cost, and verification thresholds'
    }
  }

  const estimatedInputTokens =
    measurement?.estimatedInputTokens ??
    estimateInputTokens(
      request.messages,
      request.tools,
      calibrationFactor !== undefined ? { calibrationFactor } : undefined
    )
  const segments: string[] = []
  if (hasStepCap) {
    segments.push(`step ${step}/${maxSteps}`)
  } else if (step !== undefined && step > 0) {
    segments.push(`step ${step}`)
  }
  if (elapsedMs !== undefined && Number.isFinite(elapsedMs) && elapsedMs >= 0) {
    segments.push(`elapsed ${formatElapsedDuration(elapsedMs)}`)
  }
  if (remainingDurationMs !== undefined && Number.isFinite(remainingDurationMs)) {
    const clampedRemaining = Math.max(0, remainingDurationMs)
    if (urgentTimePressure) {
      segments.push(
        `${formatElapsedDuration(clampedRemaining)} remaining (final stretch: stop exploration, apply minimal verified fix, and wrap up now)`
      )
    } else {
      segments.push(`${formatElapsedDuration(clampedRemaining)} remaining`)
    }
  }
  if (hasCostCap) {
    const costPct = Math.round((spentCostUsd / maxCostUsd) * 100)
    segments.push(`cost ${formatUsd(spentCostUsd)}/${formatUsd(maxCostUsd)} (${costPct}%)`)
  } else if (spentCostUsd !== undefined && Number.isFinite(spentCostUsd) && spentCostUsd >= 0) {
    segments.push(`cost ${formatUsd(spentCostUsd)}`)
  }
  const cacheSuffix =
    cacheHitRate !== undefined && Number.isFinite(cacheHitRate)
      ? ` (${Math.round(Math.min(1, Math.max(0, cacheHitRate)) * 100)}% cached)`
      : ''
  if (budgetTokens !== undefined) {
    segments.push(
      `~${formatCompactTokens(estimatedInputTokens)}/${formatCompactTokens(budgetTokens)} context tokens${cacheSuffix}`
    )
  } else {
    segments.push(`~${formatCompactTokens(estimatedInputTokens)} context tokens${cacheSuffix}`)
  }
  if (unverifiedModifiedFiles > 0) {
    const unit = unverifiedModifiedFiles === 1 ? 'file' : 'files'
    segments.push(`${unverifiedModifiedFiles} modified ${unit} unverified`)
  }
  if (verifyCadenceDue) {
    const stepsRounded = Math.max(1, Math.round(stepsSinceLastVerify))
    const intervalDisplay = Number.isInteger(recommendedVerifyInterval)
      ? String(recommendedVerifyInterval)
      : recommendedVerifyInterval.toFixed(1)
    segments.push(
      `verification due (${stepsRounded} steps since last verify; recommended interval ~${intervalDisplay})`
    )
  }

  const canSuggestFold = foldContextAvailable !== false
  const spanHints: readonly FoldableSpanHint[] = isFoldableSpanHintList(foldableSpans)
    ? foldableSpans
    : []
  const validFoldableSpans = isFoldableSpanHintList(foldableSpans)
    ? foldableSpans.length
    : foldableSpans !== undefined && Number.isFinite(foldableSpans) && foldableSpans > 0
      ? Math.trunc(foldableSpans)
      : 0
  const exampleSuffix = spanHints.length > 0 ? ` (e.g. ${formatSpanExamples(spanHints)})` : ''

  if (budgetRatio !== undefined && budgetRatio >= RUNTIME_METER_STRONG_FOLD_RATIO) {
    const pct = Math.round(budgetRatio * 100)
    if (canSuggestFold && validFoldableSpans > 0) {
      const spanWord = validFoldableSpans === 1 ? 'span' : 'spans'
      segments.push(
        `context at ${pct}%: strongly recommend calling FoldContext on ${validFoldableSpans} foldable ${spanWord}${exampleSuffix} or compacting`
      )
    } else if (canSuggestFold) {
      segments.push(
        `context at ${pct}%: strongly recommend FoldContext on completed explorations or compaction`
      )
    } else {
      segments.push(`context at ${pct}%: nearing compaction threshold`)
    }
  } else if (budgetRatio !== undefined && budgetRatio >= RUNTIME_METER_FOLD_HINT_RATIO) {
    if (canSuggestFold && validFoldableSpans > 0) {
      const spanWord = validFoldableSpans === 1 ? 'span' : 'spans'
      segments.push(
        `${validFoldableSpans} foldable ${spanWord} available via FoldContext${exampleSuffix}`
      )
    } else if (canSuggestFold) {
      segments.push('consider FoldContext to fold completed exploration spans')
    }
  }

  const text = `${ATTRIBUTED_PREFIXES.runtimeMeter} ${segments.join(', ')}]`
  const item = optionalReference(text, 'conversationText')
  const triggers: string[] = []
  if (stepPressure) triggers.push('step >= 60%')
  if (budgetPressure) triggers.push('budget >= 70%')
  if (timePressure) triggers.push('remaining time <= 30%')
  if (costPressure) triggers.push('cost >= 70%')
  if (verifyCadenceDue) triggers.push('verification cadence due')
  return {
    item,
    reason: `Appended at tail (${triggers.join(', ')})`,
    text
  }
}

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
  sessionState: SessionRuntimeState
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
  readonly sessionState: SessionRuntimeState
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
  readonly sessionState: SessionRuntimeState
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
  readonly sessionState: SessionRuntimeState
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
  return tryAdmitOptionalReference({
    builder: input.stepBuilder,
    item: built.item,
    ring: 'tail',
    source: 'runtime_meter',
    label: 'Transient runtime meter',
    detail: built.reason,
    admittedReason: built.reason
  })
}

export {
  applyReportedStepUsage,
  applyRuntimeMeterToStep,
  applyVerifyNudge,
  buildRuntimeMeter,
  buildSubagentForkContext,
  enrichStepRequestAndMeasurement,
  RECOMMENDED_VERIFY_INTERVAL,
  updateSessionHotCache
}
export type { BuildRuntimeMeterResult, FoldableSpanHint, RuntimeMeterInput, RuntimeMeterReason }
