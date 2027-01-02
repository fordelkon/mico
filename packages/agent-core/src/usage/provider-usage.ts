import type { ProviderUsage } from '@mico/ai-providers'

interface AggregatedUsage {
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  stepsWithUsage: number
}

interface NormalizedProviderUsage {
  readonly inputTokens?: number
  readonly cachedInputTokens?: number
  readonly cacheWriteTokens?: number
  readonly outputTokens?: number
  readonly reasoningTokens?: number
  readonly totalTokens?: number
}

type UsageCoverageStatus = 'complete' | 'partial' | 'missing'

/**
 * Usage aggregation that keeps unavailable fields strictly `null` rather than coercing them to `0`.
 * Partial or missing reporting is tracked explicitly through `usageStatus` and per-field step counts.
 */
interface NullableUsageSummary {
  readonly inputTokens: number | null
  readonly cachedInputTokens: number | null
  readonly cacheWriteTokens: number | null
  readonly outputTokens: number | null
  readonly reasoningTokens: number | null
  readonly totalTokens: number | null
  readonly totalInputTokens: number | null
  readonly cacheHitRate: number | null
  readonly stepsTotal: number
  readonly stepsWithUsage: number
  readonly stepsReportingCacheRead: number
  readonly stepsReportingCacheWrite: number
  readonly stepsReportingReasoning: number
  readonly usageStatus: UsageCoverageStatus
}

function validTokenCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
}

function normalizeProviderUsage(
  usage: ProviderUsage | undefined
): NormalizedProviderUsage | undefined {
  if (!usage) return undefined
  const inputTokens = validTokenCount(usage.inputTokens)
  const cachedInputTokens = validTokenCount(usage.cachedInputTokens)
  const cacheWriteTokens = validTokenCount(usage.cacheWriteTokens)
  const outputTokens = validTokenCount(usage.outputTokens)
  const reasoningTokens = validTokenCount(usage.reasoningTokens)
  const totalTokens = validTokenCount(usage.totalTokens)
  if (
    inputTokens === undefined &&
    cachedInputTokens === undefined &&
    cacheWriteTokens === undefined &&
    outputTokens === undefined &&
    reasoningTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined
  }
  const normalized: {
    -readonly [K in keyof NormalizedProviderUsage]: NormalizedProviderUsage[K]
  } = {}
  if (inputTokens !== undefined) normalized.inputTokens = inputTokens
  if (cachedInputTokens !== undefined) normalized.cachedInputTokens = cachedInputTokens
  if (cacheWriteTokens !== undefined) normalized.cacheWriteTokens = cacheWriteTokens
  if (outputTokens !== undefined) normalized.outputTokens = outputTokens
  if (reasoningTokens !== undefined) normalized.reasoningTokens = reasoningTokens
  if (totalTokens !== undefined) normalized.totalTokens = totalTokens
  return normalized
}

function emptyAggregatedUsage(): AggregatedUsage {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    stepsWithUsage: 0
  }
}

function addProviderUsage(acc: AggregatedUsage, usage: ProviderUsage | undefined): AggregatedUsage {
  const normalized = normalizeProviderUsage(usage)
  if (!normalized) return { ...acc }
  return {
    inputTokens: acc.inputTokens + (normalized.inputTokens ?? 0),
    cachedInputTokens: acc.cachedInputTokens + (normalized.cachedInputTokens ?? 0),
    cacheWriteTokens: acc.cacheWriteTokens + (normalized.cacheWriteTokens ?? 0),
    outputTokens: acc.outputTokens + (normalized.outputTokens ?? 0),
    reasoningTokens: acc.reasoningTokens + (normalized.reasoningTokens ?? 0),
    totalTokens: acc.totalTokens + (normalized.totalTokens ?? 0),
    stepsWithUsage: acc.stepsWithUsage + 1
  }
}

function summarizeStepUsages(
  stepUsages: readonly (ProviderUsage | undefined)[]
): NullableUsageSummary {
  const stepsTotal = stepUsages.length
  let stepsWithUsage = 0
  let stepsReportingInput = 0
  let stepsReportingCacheRead = 0
  let stepsReportingCacheWrite = 0
  let stepsReportingOutput = 0
  let stepsReportingReasoning = 0
  let stepsReportingTotal = 0
  let stepsReportingAnyInput = 0

  let inputSum = 0
  let cacheReadSum = 0
  let cacheWriteSum = 0
  let outputSum = 0
  let reasoningSum = 0
  let totalSum = 0
  let totalInputSum = 0
  let cacheAlignedTotalInputSum = 0

  for (const usage of stepUsages) {
    const normalized = normalizeProviderUsage(usage)
    if (!normalized) continue
    const {
      inputTokens: input,
      cachedInputTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: output,
      reasoningTokens: reasoning,
      totalTokens: total
    } = normalized

    stepsWithUsage += 1
    if (input !== undefined) {
      inputSum += input
      stepsReportingInput += 1
    }
    if (cacheRead !== undefined) {
      cacheReadSum += cacheRead
      stepsReportingCacheRead += 1
      cacheAlignedTotalInputSum += (input ?? 0) + cacheRead + (cacheWrite ?? 0)
    }
    if (cacheWrite !== undefined) {
      cacheWriteSum += cacheWrite
      stepsReportingCacheWrite += 1
    }
    if (output !== undefined) {
      outputSum += output
      stepsReportingOutput += 1
    }
    if (reasoning !== undefined) {
      reasoningSum += reasoning
      stepsReportingReasoning += 1
    }
    if (total !== undefined) {
      totalSum += total
      stepsReportingTotal += 1
    }
    if (input !== undefined || cacheRead !== undefined || cacheWrite !== undefined) {
      totalInputSum += (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
      stepsReportingAnyInput += 1
    }
  }

  let usageStatus: UsageCoverageStatus = 'missing'
  if (
    stepsTotal > 0 &&
    stepsWithUsage === stepsTotal &&
    stepsReportingInput === stepsTotal &&
    stepsReportingOutput === stepsTotal
  ) {
    usageStatus = 'complete'
  } else if (stepsWithUsage > 0) {
    usageStatus = 'partial'
  }

  const totalInputTokens = stepsReportingAnyInput > 0 ? totalInputSum : null
  const cachedInputTokens = stepsReportingCacheRead > 0 ? cacheReadSum : null
  const cacheHitRate =
    cachedInputTokens !== null && cacheAlignedTotalInputSum > 0
      ? cachedInputTokens / cacheAlignedTotalInputSum
      : null

  return {
    inputTokens: stepsReportingInput > 0 ? inputSum : null,
    cachedInputTokens,
    cacheWriteTokens: stepsReportingCacheWrite > 0 ? cacheWriteSum : null,
    outputTokens: stepsReportingOutput > 0 ? outputSum : null,
    reasoningTokens: stepsReportingReasoning > 0 ? reasoningSum : null,
    totalTokens: stepsReportingTotal > 0 ? totalSum : null,
    totalInputTokens,
    cacheHitRate,
    stepsTotal,
    stepsWithUsage,
    stepsReportingCacheRead,
    stepsReportingCacheWrite,
    stepsReportingReasoning,
    usageStatus
  }
}

export type { AggregatedUsage, NormalizedProviderUsage, NullableUsageSummary, UsageCoverageStatus }
export { addProviderUsage, emptyAggregatedUsage, normalizeProviderUsage, summarizeStepUsages }
