import type { ChatProviderMessage, ChatProviderStreamInput } from '@mico/ai-providers'
import type { ContextMeasurement, ContextTokenBreakdown } from '../contracts'
import { addContextMeasurementBucket, estimatePreparedContextTokens } from './context-estimator'

const RUNTIME_METER_STEP_RATIO = 0.6
const RUNTIME_METER_BUDGET_RATIO = 0.7
const RUNTIME_METER_FOLD_HINT_RATIO = 0.75
const RUNTIME_METER_STRONG_FOLD_RATIO = 0.9

function optionalReference(text: string, bucket: keyof ContextTokenBreakdown) {
  const message: ChatProviderMessage = { role: 'user', parts: [{ type: 'text', text }] }
  return { message, bucket, cost: estimatePreparedContextTokens([message]).estimatedInputTokens }
}

/** Only the outgoing request owns this array. A missing measurement means an unbudgeted step. */
function insertOptionalReference(
  messages: ChatProviderMessage[],
  measurement: ContextMeasurement | undefined,
  item: ReturnType<typeof optionalReference>,
  index = messages.length
): boolean {
  if (measurement) {
    const { estimatedInputTokens, applicationInputBudgetTokens } = measurement
    if (
      applicationInputBudgetTokens &&
      estimatedInputTokens + item.cost > applicationInputBudgetTokens
    ) {
      return false
    }
    addContextMeasurementBucket(measurement, item.bucket, item.cost)
  }
  messages.splice(index, 0, item.message)
  return true
}

interface RuntimeMeterInput {
  history: readonly ChatProviderMessage[]
  step?: number
  maxSteps?: number
  cacheHitRate?: number
  unverifiedModifiedFiles: number
  /** Optional wall-clock elapsed milliseconds for the current turn/run. */
  elapsedMs?: number
  /** Optional count of completed exploration spans eligible for `FoldContext`. */
  foldableSpans?: number
  /** Whether `FoldContext` is available in the current tool set (defaults to true). */
  foldContextAvailable?: boolean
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

/** Append after capturing any replay or fork prefix. Never carry the meter into history. */
function appendRuntimeMeter(
  request: Pick<ChatProviderStreamInput, 'messages' | 'tools'>,
  measurement: ContextMeasurement | undefined,
  {
    history,
    step,
    maxSteps,
    cacheHitRate,
    unverifiedModifiedFiles,
    elapsedMs,
    foldableSpans,
    foldContextAvailable
  }: RuntimeMeterInput
): void {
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
  if (!stepPressure && !budgetPressure) return

  const estimatedInputTokens =
    measurement?.estimatedInputTokens ??
    estimatePreparedContextTokens(request.messages, request.tools).estimatedInputTokens
  const segments: string[] = []
  if (hasStepCap) {
    segments.push(`step ${step}/${maxSteps}`)
  } else if (step !== undefined && step > 0) {
    segments.push(`step ${step}`)
  }
  if (elapsedMs !== undefined && Number.isFinite(elapsedMs) && elapsedMs >= 0) {
    segments.push(`elapsed ${formatElapsedDuration(elapsedMs)}`)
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
  const canSuggestFold = foldContextAvailable !== false
  const validFoldableSpans =
    foldableSpans !== undefined && Number.isFinite(foldableSpans) && foldableSpans > 0
      ? Math.trunc(foldableSpans)
      : 0
  if (budgetRatio !== undefined && budgetRatio >= RUNTIME_METER_STRONG_FOLD_RATIO) {
    const pct = Math.round(budgetRatio * 100)
    if (canSuggestFold && validFoldableSpans > 0) {
      const spanWord = validFoldableSpans === 1 ? 'span' : 'spans'
      segments.push(
        `context at ${pct}%: strongly recommend calling FoldContext on ${validFoldableSpans} foldable ${spanWord} or compacting`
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
      segments.push(`${validFoldableSpans} foldable ${spanWord} available via FoldContext`)
    } else if (canSuggestFold) {
      segments.push('consider FoldContext to fold completed exploration spans')
    }
  }
  const meter = optionalReference(`[Runtime meter: ${segments.join(', ')}]`, 'conversationText')
  insertOptionalReference(request.messages, measurement, meter)
}

export {
  RUNTIME_METER_BUDGET_RATIO,
  RUNTIME_METER_FOLD_HINT_RATIO,
  RUNTIME_METER_STEP_RATIO,
  RUNTIME_METER_STRONG_FOLD_RATIO,
  appendRuntimeMeter,
  insertOptionalReference,
  optionalReference
}
export type { RuntimeMeterInput }
