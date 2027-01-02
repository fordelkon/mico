import type { ConfidenceInterval, SprtResult, StochasticVerdict } from '../contracts'
import { wilsonInterval } from './inference'

const SPRT_PROBABILITY_EPSILON = 1e-9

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

interface VarianceDecompositionResult {
  readonly modelVariance: number
  readonly harnessVariance: number
  readonly interactionVariance: number
  readonly totalVariance: number
  readonly hvToMvRatio: number | null
}

function clampSprtProbability(value: number): number {
  return Math.min(1 - SPRT_PROBABILITY_EPSILON, Math.max(SPRT_PROBABILITY_EPSILON, value))
}

/**
 * Three-valued stochastic verdict (`PASS` | `FAIL` | `INCONCLUSIVE`) derived from a
 * Wilson confidence interval against a target pass-rate threshold and minimum effect size.
 */
function classifyStochasticVerdict(input: StochasticVerdictInput): StochasticVerdictResult {
  const { successes, total, threshold } = input
  const minEffectSize = Math.max(0, input.minEffectSize ?? 0)

  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(successes)) {
    return {
      verdict: 'INCONCLUSIVE',
      ci: { low: 0, high: 0 },
      observedRate: 0
    }
  }

  const clampedSuccesses = Math.min(total, Math.max(0, successes))
  const observedRate = clampedSuccesses / total
  const ci = wilsonInterval(clampedSuccesses, total, input.z)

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
  const alpha = clampSprtProbability(options.alpha ?? 0.05)
  const beta = clampSprtProbability(options.beta ?? 0.05)
  const upperBound = Math.log((1 - beta) / alpha)
  const lowerBound = Math.log(beta / (1 - alpha))

  const p0 = clampSprtProbability(options.threshold - options.delta)
  const p1 = clampSprtProbability(options.threshold + options.delta)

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

export {
  classifyStochasticVerdict,
  computeVarianceDecomposition,
  evaluateSprt,
  type SprtOptions,
  type SprtResult,
  type StochasticVerdict,
  type StochasticVerdictInput,
  type StochasticVerdictResult,
  type VarianceDecompositionResult
}
