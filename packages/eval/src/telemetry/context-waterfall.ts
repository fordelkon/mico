import type { ContextMeasurement, ContextTokenBreakdown } from '@mico/protocol'
import type { EvalContextBucketSummary } from '../contracts'
import { validNonNegative } from '../shared/math'

type ContextWaterfallBucket = keyof ContextTokenBreakdown

const ALL_CONTEXT_WATERFALL_BUCKETS: readonly ContextWaterfallBucket[] = [
  'systemAndTools',
  'workspaceGuidance',
  'skillsAndMcpCatalog',
  'recalledMemory',
  'compactionCheckpoint',
  'conversationText',
  'toolObservations',
  'reasoning'
]

function sanitizeFoldedFrame(raw: string): string {
  const cleaned = raw.trim().replace(/[;\s]+/g, '_')
  return cleaned || 'unknown'
}

/**
 * Aggregates per-step 8-bucket `ContextMeasurement` snapshots into peak/mean
 * token budgets and identifies the dominant context bucket (`claude-devtools`
 * / `agentacct` context waterfall). Returns `null` when no steps were measured.
 */
function summarizeContextWaterfall(
  measurements: readonly ContextMeasurement[]
): EvalContextBucketSummary | null {
  if (measurements.length === 0) return null

  const peakBuckets: Record<string, number> = {}
  const sumBuckets: Record<string, number> = {}
  for (const bucket of ALL_CONTEXT_WATERFALL_BUCKETS) {
    peakBuckets[bucket] = 0
    sumBuckets[bucket] = 0
  }

  let peakEstimatedInputTokens = 0
  let totalEstimatedInputTokens = 0

  for (const measurement of measurements) {
    const estimated = validNonNegative(measurement.estimatedInputTokens) ?? 0
    if (estimated > peakEstimatedInputTokens) peakEstimatedInputTokens = estimated
    totalEstimatedInputTokens += estimated

    const breakdown = measurement.breakdown
    for (const bucket of ALL_CONTEXT_WATERFALL_BUCKETS) {
      const value = breakdown ? (validNonNegative(breakdown[bucket]) ?? 0) : 0
      if (value > peakBuckets[bucket]) peakBuckets[bucket] = value
      sumBuckets[bucket] += value
    }
  }

  const stepsMeasured = measurements.length
  const meanEstimatedInputTokens = totalEstimatedInputTokens / stepsMeasured
  const meanBuckets: Record<string, number> = {}
  let dominantBucket: string | null = null
  let dominantMean = 0
  let dominantPeak = 0

  for (const bucket of ALL_CONTEXT_WATERFALL_BUCKETS) {
    const bucketMean = sumBuckets[bucket] / stepsMeasured
    const bucketPeak = peakBuckets[bucket]
    meanBuckets[bucket] = bucketMean
    if (bucketMean <= 0) continue
    if (
      dominantBucket === null ||
      bucketMean > dominantMean ||
      (bucketMean === dominantMean &&
        (bucketPeak > dominantPeak ||
          (bucketPeak === dominantPeak && bucket.localeCompare(dominantBucket, 'en') < 0)))
    ) {
      dominantBucket = bucket
      dominantMean = bucketMean
      dominantPeak = bucketPeak
    }
  }

  return {
    stepsMeasured,
    peakEstimatedInputTokens,
    meanEstimatedInputTokens,
    peakBuckets,
    meanBuckets,
    dominantBucket
  }
}

/**
 * Exports standard Brendan Gregg `.folded` flamegraph lines for the 8-bucket
 * context waterfall distribution: `<arm>;<scenario>;context;<bucket> <meanTokens>`.
 */
function exportContextBucketsFolded(
  scenarioId: string,
  armId: string,
  summary: EvalContextBucketSummary
): string {
  const armFrame = sanitizeFoldedFrame(armId)
  const scenarioFrame = sanitizeFoldedFrame(scenarioId)
  const lines: string[] = []

  const sortedEntries = Object.entries(summary.meanBuckets).sort((left, right) =>
    left[0].localeCompare(right[0], 'en')
  )
  for (const [bucket, rawMean] of sortedEntries) {
    if (!Number.isFinite(rawMean) || rawMean <= 0) continue
    const weight = Math.round(rawMean)
    if (weight <= 0) continue
    lines.push(`${armFrame};${scenarioFrame};context;${sanitizeFoldedFrame(bucket)} ${weight}`)
  }

  if (lines.length === 0) return ''
  return `${lines.join('\n')}\n`
}

export { type EvalContextBucketSummary, exportContextBucketsFolded, summarizeContextWaterfall }
