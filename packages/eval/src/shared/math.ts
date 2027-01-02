import type { EvalTrialResult } from '../contracts'

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/** Deterministic Mulberry32 PRNG for reproducible permutation and bootstrap statistics. */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null
  let sum = 0
  for (const value of values) sum += value
  return sum / values.length
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function quantile(sortedValues: readonly number[], probability: number): number {
  if (sortedValues.length === 0) return 0
  if (sortedValues.length === 1) return sortedValues[0]
  const clamped = clamp01(probability)
  const position = clamped * (sortedValues.length - 1)
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sortedValues[lower]
  const weight = position - lower
  return sortedValues[lower] * (1 - weight) + sortedValues[upper] * weight
}

function sampleStdDev(values: readonly number[]): number | null {
  const n = values.length
  if (n < 2) return null
  const avg = mean(values)
  if (avg === null) return null
  let sumSq = 0
  for (const value of values) {
    const diff = value - avg
    sumSq += diff * diff
  }
  return Math.sqrt(sumSq / (n - 1))
}

function roundTo(value: number, decimals = 4): number {
  const scale = 10 ** decimals
  return Math.round(value * scale) / scale
}

function validNonNegative(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
}

function completeTokenTotal(trial: Pick<EvalTrialResult, 'metrics'>): number | null {
  const { usageStatus, totalTokens } = trial.metrics.usage
  return usageStatus === 'complete' &&
    totalTokens !== null &&
    Number.isFinite(totalTokens) &&
    totalTokens >= 0
    ? totalTokens
    : null
}

export {
  clamp01,
  completeTokenTotal,
  createSeededRng,
  mean,
  median,
  quantile,
  roundTo,
  sampleStdDev,
  validNonNegative
}
