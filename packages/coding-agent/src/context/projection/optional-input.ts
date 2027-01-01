import type { ChatProviderMessage, ChatProviderStreamInput } from '@mico/ai-providers'
import {
  ATTRIBUTED_PREFIXES,
  type ContextMeasurement,
  type ContextTokenBreakdown
} from '@mico/protocol'
import {
  addContextMeasurementBucket,
  estimateInputTokens,
  scaleCalibratedTokenCount
} from '../context-estimator'

const RUNTIME_METER_STEP_RATIO = 0.6
const RUNTIME_METER_BUDGET_RATIO = 0.7
const RUNTIME_METER_FOLD_HINT_RATIO = 0.75
const RUNTIME_METER_STRONG_FOLD_RATIO = 0.9
const RUNTIME_METER_REMAINING_TIME_RATIO = 0.3
const RUNTIME_METER_URGENT_TIME_RATIO = 0.15
const RUNTIME_METER_COST_RATIO = 0.7
const MAX_FOLDABLE_SPAN_EXAMPLES = 3

interface OptionalReferenceItem {
  readonly message: ChatProviderMessage
  readonly bucket: keyof ContextTokenBreakdown
  readonly cost: number
}

function optionalReference(
  text: string,
  bucket: keyof ContextTokenBreakdown
): OptionalReferenceItem {
  const message: ChatProviderMessage = { role: 'user', parts: [{ type: 'text', text }] }
  return { message, bucket, cost: estimateInputTokens([message]) }
}

/** Only the outgoing request owns this array. A missing measurement means an unbudgeted step. */
function insertOptionalReference(
  messages: ChatProviderMessage[],
  measurement: ContextMeasurement | undefined,
  item: OptionalReferenceItem,
  index = messages.length,
  calibrationFactor?: number
): boolean {
  if (measurement) {
    const effectiveCost = scaleCalibratedTokenCount(item.cost, calibrationFactor)
    const { estimatedInputTokens, applicationInputBudgetTokens } = measurement
    if (
      applicationInputBudgetTokens &&
      estimatedInputTokens + effectiveCost > applicationInputBudgetTokens
    ) {
      return false
    }
    addContextMeasurementBucket(measurement, item.bucket, effectiveCost)
  }
  messages.splice(index, 0, item.message)
  return true
}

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

interface RuntimeMeterResult {
  readonly appended: boolean
  readonly reason: string
  readonly text?: string
  readonly cost?: number
  readonly rawCost?: number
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

/** Append after capturing any replay or fork prefix. Never carry the meter into history. */
function appendRuntimeMeter(
  request: Pick<ChatProviderStreamInput, 'messages' | 'tools'>,
  measurement: ContextMeasurement | undefined,
  input: RuntimeMeterInput
): RuntimeMeterResult {
  const built = buildRuntimeMeter(request, measurement, input)
  if (!built.item) {
    return {
      appended: false,
      reason: built.reason
    }
  }
  const effectiveCost = scaleCalibratedTokenCount(built.item.cost, input.calibrationFactor)
  const appended = insertOptionalReference(
    request.messages,
    measurement,
    built.item,
    request.messages.length,
    input.calibrationFactor
  )
  return {
    appended,
    reason: appended ? built.reason : 'Skipped: exceeds remaining input budget',
    text: built.text,
    cost: effectiveCost,
    rawCost: built.item.cost
  }
}

export { appendRuntimeMeter, buildRuntimeMeter, insertOptionalReference, optionalReference }
export type {
  BuildRuntimeMeterResult,
  FoldableSpanHint,
  OptionalReferenceItem,
  RuntimeMeterInput,
  RuntimeMeterReason,
  RuntimeMeterResult
}
