import type { ConfidenceInterval } from './types'

const DEFAULT_RESAMPLES = 10_000
const DEFAULT_SEED = 20_261_217
const DEFAULT_WILSON_Z = 1.959963984540054
const SPRT_PROBABILITY_EPSILON = 1e-9

type StochasticVerdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE'

interface StochasticVerdictInput {
  readonly successes: number
  readonly total: number
  readonly threshold: number
  readonly minEffectSize?: number
  readonly z?: number
}

interface StochasticVerdictResult {
  readonly verdict: StochasticVerdict
  readonly ci: ConfidenceInterval
  readonly observedRate: number
}

interface SprtOptions {
  readonly threshold: number
  readonly delta: number
  readonly alpha?: number
  readonly beta?: number
  readonly priorSuccesses?: number
  readonly priorFailures?: number
}

interface SprtResult {
  readonly decision: StochasticVerdict
  readonly logLikelihoodRatio: number
  readonly lowerBound: number
  readonly upperBound: number
  readonly samplesUsed: number
}

interface VarianceDecompositionResult {
  readonly modelVariance: number
  readonly harnessVariance: number
  readonly interactionVariance: number
  readonly totalVariance: number
  readonly hvToMvRatio: number | null
}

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
  if (n < 2) return null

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

/**
 * Step-down Holm-Bonferroni multiple-testing p-value adjustment.
 * Preserves null slots, enforces step-down monotonicity, and clamps to [0, 1].
 */
function holmBonferroniAdjust(pValues: readonly (number | null)[]): (number | null)[] {
  const result: (number | null)[] = pValues.map(() => null)
  const indexed: { readonly index: number; readonly value: number }[] = []

  for (let index = 0; index < pValues.length; index += 1) {
    const p = pValues[index]
    if (p === null || !Number.isFinite(p)) continue
    indexed.push({ index, value: clamp01(p) })
  }

  const m = indexed.length
  if (m === 0) return result

  indexed.sort((left, right) => left.value - right.value || left.index - right.index)

  let runningMax = 0
  for (let rank = 0; rank < m; rank += 1) {
    const adjusted = indexed[rank].value * (m - rank)
    runningMax = Math.min(1, Math.max(runningMax, adjusted))
    result[indexed[rank].index] = runningMax
  }

  return result
}

/**
 * Step-up Benjamini-Hochberg FDR q-value adjustment.
 * Preserves null slots, enforces a reverse monotone envelope, and clamps to [0, 1].
 */
function benjaminiHochbergAdjust(pValues: readonly (number | null)[]): (number | null)[] {
  const result: (number | null)[] = pValues.map(() => null)
  const indexed: { readonly index: number; readonly value: number }[] = []

  for (let index = 0; index < pValues.length; index += 1) {
    const p = pValues[index]
    if (p === null || !Number.isFinite(p)) continue
    indexed.push({ index, value: clamp01(p) })
  }

  const m = indexed.length
  if (m === 0) return result

  indexed.sort((left, right) => left.value - right.value || left.index - right.index)

  let runningMin = 1
  for (let rank = m - 1; rank >= 0; rank -= 1) {
    const raw = (indexed[rank].value * m) / (rank + 1)
    runningMin = Math.min(runningMin, clamp01(raw))
    result[indexed[rank].index] = runningMin
  }

  return result
}

/** Cohen's h effect size for two proportions: 2*asin(sqrt(p2)) - 2*asin(sqrt(p1)). */
function cohensH(p1: number, p2: number): number {
  if (!Number.isFinite(p1) || !Number.isFinite(p2)) return 0
  const clampedP1 = clamp01(p1)
  const clampedP2 = clamp01(p2)
  return 2 * Math.asin(Math.sqrt(clampedP2)) - 2 * Math.asin(Math.sqrt(clampedP1))
}

/**
 * Three-valued stochastic verdict (`PASS` | `FAIL` | `INCONCLUSIVE`) derived from a
 * Wilson confidence interval against a target pass-rate threshold and minimum effect size.
 */
function classifyStochasticVerdict(input: StochasticVerdictInput): StochasticVerdictResult {
  const { successes, total, threshold } = input
  const minEffectSize = Math.max(0, input.minEffectSize ?? 0)
  const z = input.z ?? DEFAULT_WILSON_Z

  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(successes)) {
    return {
      verdict: 'INCONCLUSIVE',
      ci: { low: 0, high: 0 },
      observedRate: 0
    }
  }

  const clampedSuccesses = Math.min(total, Math.max(0, successes))
  const observedRate = clampedSuccesses / total
  const ci = wilsonInterval(clampedSuccesses, total, z)

  let verdict: StochasticVerdict = 'INCONCLUSIVE'
  if (ci.low >= threshold) {
    verdict = 'PASS'
  } else if (ci.high < threshold - minEffectSize) {
    verdict = 'FAIL'
  }

  return { verdict, ci, observedRate }
}

/**
 * AgentAssay Wald Sequential Probability Ratio Test (SPRT) with Beta warm-start prior.
 * Scans outcomes sequentially and stops early on the first sample crossing either boundary.
 */
function evaluateSprt(outcomes: readonly boolean[], options: SprtOptions): SprtResult {
  const alpha = Math.min(
    1 - SPRT_PROBABILITY_EPSILON,
    Math.max(SPRT_PROBABILITY_EPSILON, options.alpha ?? 0.05)
  )
  const beta = Math.min(
    1 - SPRT_PROBABILITY_EPSILON,
    Math.max(SPRT_PROBABILITY_EPSILON, options.beta ?? 0.05)
  )
  const upperBound = Math.log((1 - beta) / alpha)
  const lowerBound = Math.log(beta / (1 - alpha))

  const p0 = Math.min(
    1 - SPRT_PROBABILITY_EPSILON,
    Math.max(SPRT_PROBABILITY_EPSILON, options.threshold - options.delta)
  )
  const p1 = Math.min(
    1 - SPRT_PROBABILITY_EPSILON,
    Math.max(SPRT_PROBABILITY_EPSILON, options.threshold + options.delta)
  )

  if (
    !Number.isFinite(options.threshold) ||
    !Number.isFinite(options.delta) ||
    options.delta <= 0 ||
    p0 >= p1
  ) {
    return {
      decision: 'INCONCLUSIVE',
      logLikelihoodRatio: 0,
      lowerBound,
      upperBound,
      samplesUsed: 0
    }
  }

  const llrSuccess = Math.log(p1 / p0)
  const llrFailure = Math.log((1 - p1) / (1 - p0))
  const priorSuccesses = Math.max(0, options.priorSuccesses ?? 0)
  const priorFailures = Math.max(0, options.priorFailures ?? 0)

  let logLikelihoodRatio = priorSuccesses * llrSuccess + priorFailures * llrFailure
  if (logLikelihoodRatio >= upperBound) {
    return {
      decision: 'PASS',
      logLikelihoodRatio,
      lowerBound,
      upperBound,
      samplesUsed: 0
    }
  }
  if (logLikelihoodRatio <= lowerBound) {
    return {
      decision: 'FAIL',
      logLikelihoodRatio,
      lowerBound,
      upperBound,
      samplesUsed: 0
    }
  }

  let samplesUsed = 0
  for (let index = 0; index < outcomes.length; index += 1) {
    logLikelihoodRatio += outcomes[index] ? llrSuccess : llrFailure
    samplesUsed = index + 1
    if (logLikelihoodRatio >= upperBound) {
      return {
        decision: 'PASS',
        logLikelihoodRatio,
        lowerBound,
        upperBound,
        samplesUsed
      }
    }
    if (logLikelihoodRatio <= lowerBound) {
      return {
        decision: 'FAIL',
        logLikelihoodRatio,
        lowerBound,
        upperBound,
        samplesUsed
      }
    }
  }

  return {
    decision: 'INCONCLUSIVE',
    logLikelihoodRatio,
    lowerBound,
    upperBound,
    samplesUsed
  }
}

/**
 * Two-way ANOVA-style variance decomposition on an M x H (model x harness) score matrix:
 * totalVariance = modelVariance + harnessVariance + interactionVariance.
 */
function computeVarianceDecomposition(
  matrix: readonly (readonly number[])[]
): VarianceDecompositionResult {
  const modelCount = matrix.length
  const harnessCount = modelCount > 0 ? matrix[0].length : 0
  if (modelCount === 0 || harnessCount === 0) {
    return {
      modelVariance: 0,
      harnessVariance: 0,
      interactionVariance: 0,
      totalVariance: 0,
      hvToMvRatio: null
    }
  }

  for (const row of matrix) {
    if (row.length !== harnessCount) {
      return {
        modelVariance: 0,
        harnessVariance: 0,
        interactionVariance: 0,
        totalVariance: 0,
        hvToMvRatio: null
      }
    }
    for (const value of row) {
      if (!Number.isFinite(value)) {
        return {
          modelVariance: 0,
          harnessVariance: 0,
          interactionVariance: 0,
          totalVariance: 0,
          hvToMvRatio: null
        }
      }
    }
  }

  const totalCells = modelCount * harnessCount
  const modelMeans = Array.from({ length: modelCount }, () => 0)
  const harnessMeans = Array.from({ length: harnessCount }, () => 0)
  let grandSum = 0

  for (let m = 0; m < modelCount; m += 1) {
    for (let h = 0; h < harnessCount; h += 1) {
      const value = matrix[m][h]
      modelMeans[m] += value
      harnessMeans[h] += value
      grandSum += value
    }
  }

  const grandMean = grandSum / totalCells
  for (let m = 0; m < modelCount; m += 1) modelMeans[m] /= harnessCount
  for (let h = 0; h < harnessCount; h += 1) harnessMeans[h] /= modelCount

  let ssModel = 0
  for (let m = 0; m < modelCount; m += 1) {
    const diff = modelMeans[m] - grandMean
    ssModel += harnessCount * diff * diff
  }

  let ssHarness = 0
  for (let h = 0; h < harnessCount; h += 1) {
    const diff = harnessMeans[h] - grandMean
    ssHarness += modelCount * diff * diff
  }

  let ssInteraction = 0
  let ssTotal = 0
  for (let m = 0; m < modelCount; m += 1) {
    for (let h = 0; h < harnessCount; h += 1) {
      const residual = matrix[m][h] - modelMeans[m] - harnessMeans[h] + grandMean
      ssInteraction += residual * residual
      const totalDiff = matrix[m][h] - grandMean
      ssTotal += totalDiff * totalDiff
    }
  }

  const modelVariance = ssModel / totalCells
  const harnessVariance = ssHarness / totalCells
  const interactionVariance = ssInteraction / totalCells
  const totalVariance = ssTotal / totalCells
  const hvToMvRatio = modelVariance > 1e-15 ? harnessVariance / modelVariance : null

  return {
    modelVariance,
    harnessVariance,
    interactionVariance,
    totalVariance,
    hvToMvRatio
  }
}

/**
 * Young-Daly optimal verification interval k* = 0.5 * (sqrt(c_v^2 + 4 * c_v / beta) - c_v),
 * where beta = -ln(1 - epsilon). Returns null for invalid parameters.
 */
function computeYoungDalyOptimalInterval(
  verificationCost: number,
  perStepFailureRate: number
): number | null {
  if (
    !Number.isFinite(verificationCost) ||
    !Number.isFinite(perStepFailureRate) ||
    verificationCost <= 0 ||
    perStepFailureRate <= 0 ||
    perStepFailureRate >= 1
  ) {
    return null
  }
  const beta = -Math.log(1 - perStepFailureRate)
  if (!Number.isFinite(beta) || beta <= 0) return null
  const optimal =
    0.5 *
    (Math.sqrt(verificationCost * verificationCost + (4 * verificationCost) / beta) -
      verificationCost)
  return Number.isFinite(optimal) && optimal > 0 ? optimal : null
}

export {
  benjaminiHochbergAdjust,
  classifyStochasticVerdict,
  cohensH,
  computeVarianceDecomposition,
  computeYoungDalyOptimalInterval,
  evaluateSprt,
  exactMcNemarTest,
  hodgesLehmannMedian,
  holmBonferroniAdjust,
  mean,
  median,
  pairedBootstrapCI,
  pairedCohensDz,
  pairedPermutationTest,
  passAtK,
  passHatK,
  wilsonInterval,
  type SprtOptions,
  type SprtResult,
  type StochasticVerdict,
  type StochasticVerdictInput,
  type StochasticVerdictResult,
  type VarianceDecompositionResult
}
