import type { ChatProviderMessage, ChatProviderStreamInput } from '@mico/ai-providers'
import type { ContextMeasurement, ContextTokenBreakdown } from '../contracts'
import { addContextMeasurementBucket, estimatePreparedContextTokens } from './context-estimator'

const RUNTIME_METER_STEP_RATIO = 0.6
const RUNTIME_METER_BUDGET_RATIO = 0.7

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
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`
  }
  return String(Math.max(0, Math.round(tokens)))
}

/** Append after capturing any replay or fork prefix. Never carry the meter into history. */
function appendRuntimeMeter(
  request: Pick<ChatProviderStreamInput, 'messages' | 'tools'>,
  measurement: ContextMeasurement | undefined,
  { history, step, maxSteps, cacheHitRate, unverifiedModifiedFiles }: RuntimeMeterInput
): void {
  const hasStepCap = step !== undefined && maxSteps !== undefined && maxSteps > 0
  const stepPressure = hasStepCap && step / maxSteps >= RUNTIME_METER_STEP_RATIO
  const budgetTokens = measurement?.applicationInputBudgetTokens
  // A cold first step should keep the same prefix as a cache-sharing summary.
  const budgetPressure =
    measurement !== undefined &&
    budgetTokens !== undefined &&
    measurement.estimatedInputTokens / budgetTokens >= RUNTIME_METER_BUDGET_RATIO &&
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
  const meter = optionalReference(`[Runtime meter: ${segments.join(', ')}]`, 'conversationText')
  insertOptionalReference(request.messages, measurement, meter)
}

export { appendRuntimeMeter, insertOptionalReference, optionalReference }
