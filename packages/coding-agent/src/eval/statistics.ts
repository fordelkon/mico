import type { ConfidenceInterval } from './types'

const DEFAULT_RESAMPLES = 10_000
const DEFAULT_SEED = 20_261_217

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
  const clamped = Math.min(1, Math.max(0, probability))
  const position = clamped * (sortedValues.length - 1)
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sortedValues[lower]
  const weight = position - lower
  return sortedValues[lower] * (1 - weight) + sortedValues[upper] * weight
}

/** Wilson score interval for a binomial proportion (reliable even for small n or 0%/100% rates). */
function wilsonInterval(
  successes: number,
  total: number,
  z = 1.959963984540054
): ConfidenceInterval {
  if (total <= 0) return { low: 0, high: 0 }
  const p = Math.min(1, Math.max(0, successes / total))
  const z2 = z * z
  const denom = 1 + z2 / total
  const center = (p + z2 / (2 * total)) / denom
  const radius = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom
  return {
    low: Math.max(0, center - radius),
    high: Math.min(1, center + radius)
  }
}

function logFactorial(n: number): number {
  let sum = 0
  for (let index = 2; index <= n; index += 1) {
    sum += Math.log(index)
  }
  return sum
}

function binomialProbability(n: number, k: number): number {
  const logComb = logFactorial(n) - logFactorial(k) - logFactorial(n - k)
  return Math.exp(logComb - n * Math.LN2)
}

/**
 * Exact two-sided McNemar test on discordant pairs (b: B wins, c: A wins).
 * Uses exact binomial summation rather than the chi-squared approximation so small-sample
 * coding benchmarks (b + c < 25) stay strictly valid.
 */
function exactMcNemarTest(bWins: number, aWins: number): number {
  const discordant = bWins + aWins
  if (discordant <= 0) return 1
  const tailCount = Math.min(bWins, aWins)
  let tailProbability = 0
  for (let k = 0; k <= tailCount; k += 1) {
    tailProbability += binomialProbability(discordant, k)
  }
  return Math.min(1, 2 * tailProbability)
}

/**
 * Two-sided paired sign-flip permutation test for finite-sample continuous deltas (B - A).
 * Exact enumeration is used when n <= 14 (2^14 = 16,384); seeded Monte Carlo otherwise.
 */
function pairedPermutationTest(
  deltas: readonly number[],
  iterations = DEFAULT_RESAMPLES,
  seed = DEFAULT_SEED
): number | null {
  const n = deltas.length
  if (n === 0) return null
  const observed = Math.abs(mean(deltas) ?? 0)
  if (observed === 0) return 1

  if (n <= 14) {
    const totalFlips = 1 << n
    let extreme = 0
    for (let mask = 0; mask < totalFlips; mask += 1) {
      let sum = 0
      for (let index = 0; index < n; index += 1) {
        sum += (mask & (1 << index)) === 0 ? deltas[index] : -deltas[index]
      }
      if (Math.abs(sum / n) >= observed - 1e-12) extreme += 1
    }
    return extreme / totalFlips
  }

  const rng = createSeededRng(seed)
  let extreme = 0
  for (let iter = 0; iter < iterations; iter += 1) {
    let sum = 0
    for (let index = 0; index < n; index += 1) {
      sum += rng() < 0.5 ? deltas[index] : -deltas[index]
    }
    if (Math.abs(sum / n) >= observed - 1e-12) extreme += 1
  }
  return (extreme + 1) / (iterations + 1)
}

/** Seeded paired percentile bootstrap 95% CI for mean or median of paired deltas. */
function pairedBootstrapCI(
  deltas: readonly number[],
  statistic: 'mean' | 'median' = 'mean',
  iterations = DEFAULT_RESAMPLES,
  seed = DEFAULT_SEED
): ConfidenceInterval | null {
  const n = deltas.length
  if (n === 0) return null
  if (n === 1) return { low: deltas[0], high: deltas[0] }

  const rng = createSeededRng(seed)
  const samples: number[] = []
  const resample: number[] = []

  for (let iter = 0; iter < iterations; iter += 1) {
    resample.length = 0
    for (let index = 0; index < n; index += 1) {
      resample.push(deltas[Math.floor(rng() * n)])
    }
    samples.push(statistic === 'mean' ? (mean(resample) ?? 0) : (median(resample) ?? 0))
  }

  samples.sort((left, right) => left - right)
  return {
    low: quantile(samples, 0.025),
    high: quantile(samples, 0.975)
  }
}

/** Hodges-Lehmann estimator: median of all Walsh pairwise averages (d_i + d_j) / 2. */
function hodgesLehmannMedian(deltas: readonly number[]): number | null {
  const n = deltas.length
  if (n === 0) return null
  const averages: number[] = []
  for (let i = 0; i < n; i += 1) {
    for (let j = i; j < n; j += 1) {
      averages.push((deltas[i] + deltas[j]) / 2)
    }
  }
  return median(averages)
}

/** Paired Cohen's d_z = mean(d) / sd(d). Returns null if fewer than 2 pairs or zero variance. */
function pairedCohensDz(deltas: readonly number[]): number | null {
  const n = deltas.length
  if (n < 2) return null
  const avg = mean(deltas)
  if (avg === null) return null
  let sumSq = 0
  for (const value of deltas) {
    const diff = value - avg
    sumSq += diff * diff
  }
  const sd = Math.sqrt(sumSq / (n - 1))
  if (sd === 0) return null
  return avg / sd
}

function isValidPassCountInput(n: number, c: number, k: number): boolean {
  return (
    Number.isInteger(n) &&
    Number.isInteger(c) &&
    Number.isInteger(k) &&
    n >= 1 &&
    k >= 1 &&
    k <= n &&
    c >= 0 &&
    c <= n
  )
}

/**
 * Unbiased pass@k estimator: 1 - C(n - c, k) / C(n, k).
 * Evaluates the ratio as a direct product to remain numerically stable without factorial overflow.
 */
function passAtK(n: number, c: number, k: number): number | null {
  if (!isValidPassCountInput(n, c, k)) return null
  if (n - c < k) return 1
  let failAll = 1
  for (let i = 0; i < k; i += 1) {
    failAll *= (n - c - i) / (n - i)
  }
  return Math.min(1, Math.max(0, 1 - failAll))
}

/**
 * Unbiased pass^k (all-pass reliability) estimator: C(c, k) / C(n, k).
 * Evaluates the ratio as a direct product to remain numerically stable without factorial overflow.
 */
function passHatK(n: number, c: number, k: number): number | null {
  if (!isValidPassCountInput(n, c, k)) return null
  if (c < k) return 0
  let passAll = 1
  for (let i = 0; i < k; i += 1) {
    passAll *= (c - i) / (n - i)
  }
  return Math.min(1, Math.max(0, passAll))
}

export {
  exactMcNemarTest,
  hodgesLehmannMedian,
  mean,
  median,
  pairedBootstrapCI,
  pairedCohensDz,
  pairedPermutationTest,
  passAtK,
  passHatK,
  wilsonInterval
}
