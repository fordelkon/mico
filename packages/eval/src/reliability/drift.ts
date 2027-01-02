import type {
  BehavioralDimensionDrift,
  BehavioralDriftReport,
  BehavioralFingerprintDimension,
  EvalTrialResult
} from '../contracts'
import { completeTokenTotal, createSeededRng } from '../shared/math'
import { trialPairKey } from '../shared/trial-invariants'
import { analyzeTrialProcessQuality } from './process-quality'

const BEHAVIORAL_FINGERPRINT_DIMENSIONS = [
  'steps',
  'toolCalls',
  'readRatio',
  'editRatio',
  'bashRatio',
  'verifyRatio',
  'toolFailureRate',
  'editFailureRate',
  'redundantReadRatio',
  'coherenceScore',
  'durationLog',
  'tokensLog'
] as const satisfies readonly BehavioralFingerprintDimension[]

interface BehavioralFingerprint {
  readonly scenarioId: string
  readonly armId: string
  readonly repeatIndex: number
  readonly dimensions: readonly BehavioralFingerprintDimension[]
  readonly values: readonly (number | null)[]
  readonly features: Readonly<
    Record<Exclude<BehavioralFingerprintDimension, 'tokensLog'>, number> & {
      tokensLog: number | null
    }
  >
}

interface BehavioralDriftOptions {
  readonly ridgeLambda?: number
  readonly alpha?: number
  readonly minDistanceThreshold?: number
  readonly iterations?: number
  readonly seed?: number
}

const DEFAULT_RIDGE_LAMBDA = 1e-3
const DEFAULT_DRIFT_ALPHA = 0.05
const DEFAULT_MIN_DRIFT_DISTANCE = 0.5
const DEFAULT_PERMUTATION_ITERATIONS = 10_000
const DEFAULT_PERMUTATION_SEED = 20_261_217

function zeroVector(length: number): number[] {
  return Array.from({ length }, () => 0)
}

function filledVector(length: number, fillValue: number): number[] {
  return Array.from({ length }, () => fillValue)
}

/** Extracts the 12-dimensional offline AgentAssay behavioral fingerprint from a trial. */
function extractBehavioralFingerprint(trial: EvalTrialResult): BehavioralFingerprint {
  const { metrics } = trial
  const toolCalls = Math.max(0, metrics.toolCalls)
  const processQuality = trial.processQuality ?? analyzeTrialProcessQuality(trial)
  const totalTokens = completeTokenTotal(trial)

  const features = {
    steps: Math.max(0, metrics.steps),
    toolCalls,
    readRatio: toolCalls > 0 ? metrics.readCalls / toolCalls : 0,
    editRatio: toolCalls > 0 ? metrics.editCalls / toolCalls : 0,
    bashRatio: toolCalls > 0 ? metrics.bashCalls / toolCalls : 0,
    verifyRatio: toolCalls > 0 ? metrics.verificationRuns / toolCalls : 0,
    toolFailureRate: toolCalls > 0 ? metrics.toolFailures / toolCalls : 0,
    editFailureRate: metrics.editCalls > 0 ? metrics.editFailures / metrics.editCalls : 0,
    redundantReadRatio: Math.max(0, metrics.redundantReadRatio),
    coherenceScore: processQuality.coherenceScore,
    durationLog: Math.log1p(Math.max(0, metrics.durationMs)),
    tokensLog: totalTokens === null ? null : Math.log1p(totalTokens)
  } satisfies BehavioralFingerprint['features']

  const values = BEHAVIORAL_FINGERPRINT_DIMENSIONS.map((dimension) => features[dimension])

  return {
    scenarioId: trial.scenarioId,
    armId: trial.armId,
    repeatIndex: trial.repeatIndex,
    dimensions: BEHAVIORAL_FINGERPRINT_DIMENSIONS,
    values,
    features
  }
}

/**
 * Cholesky decomposition `A = L * L^T` for symmetric positive-definite matrices.
 * Ridge regularization guarantees strict positive definiteness even for small sample sizes.
 */
function choleskyDecompose(matrix: readonly (readonly number[])[]): number[][] {
  const n = matrix.length
  const lower: number[][] = Array.from({ length: n }, () => zeroVector(n))

  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j <= i; j += 1) {
      let sum = matrix[i][j]
      for (let k = 0; k < j; k += 1) {
        sum -= lower[i][k] * lower[j][k]
      }
      if (i === j) {
        lower[i][j] = Math.sqrt(Math.max(sum, 1e-12))
      } else {
        lower[i][j] = sum / lower[j][j]
      }
    }
  }
  return lower
}

/** Forward substitution solving `L * y = b` for lower-triangular `L`. */
function solveLowerTriangular(
  lower: readonly (readonly number[])[],
  rhs: readonly number[]
): number[] {
  const n = rhs.length
  const result = zeroVector(n)
  for (let i = 0; i < n; i += 1) {
    let sum = rhs[i]
    for (let j = 0; j < i; j += 1) {
      sum -= lower[i][j] * result[j]
    }
    result[i] = sum / lower[i][i]
  }
  return result
}

function vectorL2Norm(vector: readonly number[]): number {
  let sumSq = 0
  for (const value of vector) sumSq += value * value
  return Math.sqrt(sumSq)
}

function pairBehavioralTrials(
  baselineTrials: readonly EvalTrialResult[],
  candidateTrials: readonly EvalTrialResult[]
): [EvalTrialResult, EvalTrialResult][] {
  function indexUniqueTrials(trials: readonly EvalTrialResult[]) {
    const indexed = new Map<string, EvalTrialResult | null>()
    for (const trial of trials) {
      const key = trialPairKey(trial.scenarioId, trial.repeatIndex)
      indexed.set(key, indexed.has(key) ? null : trial)
    }
    return indexed
  }

  const candidates = indexUniqueTrials(candidateTrials)
  const pairs: [EvalTrialResult, EvalTrialResult][] = []
  for (const [key, baseline] of indexUniqueTrials(baselineTrials)) {
    const candidate = candidates.get(key)
    if (baseline && candidate) pairs.push([baseline, candidate])
  }
  return pairs
}

function multivariateSignFlipPermutationPValue(
  whitenedDeltas: readonly (readonly number[])[],
  observedDistance: number,
  iterations: number,
  seed: number
): number | null {
  const n = whitenedDeltas.length
  if (n === 0) return null
  if (observedDistance <= 1e-12) return 1

  const dim = whitenedDeltas[0].length
  const observedSq = observedDistance * observedDistance
  const tolerance = 1e-12

  if (n <= 14) {
    const totalFlips = 1 << n
    let extreme = 0
    const acc = zeroVector(dim)
    for (let mask = 0; mask < totalFlips; mask += 1) {
      acc.fill(0)
      for (let i = 0; i < n; i += 1) {
        const sign = (mask & (1 << i)) === 0 ? 1 : -1
        const row = whitenedDeltas[i]
        for (let d = 0; d < dim; d += 1) {
          acc[d] += sign * row[d]
        }
      }
      let normSq = 0
      for (let d = 0; d < dim; d += 1) {
        const meanVal = acc[d] / n
        normSq += meanVal * meanVal
      }
      if (normSq >= observedSq - tolerance) extreme += 1
    }
    return extreme / totalFlips
  }

  const rng = createSeededRng(seed)
  let extreme = 0
  const acc = zeroVector(dim)
  for (let iter = 0; iter < iterations; iter += 1) {
    acc.fill(0)
    for (let i = 0; i < n; i += 1) {
      const sign = rng() < 0.5 ? 1 : -1
      const row = whitenedDeltas[i]
      for (let d = 0; d < dim; d += 1) {
        acc[d] += sign * row[d]
      }
    }
    let normSq = 0
    for (let d = 0; d < dim; d += 1) {
      const meanVal = acc[d] / n
      normSq += meanVal * meanVal
    }
    if (normSq >= observedSq - tolerance) extreme += 1
  }
  return (extreme + 1) / (iterations + 1)
}

/**
 * Compares common measured dimensions of baseline and candidate fingerprints using
 * diagonal standardization, Ridge-regularized Mahalanobis distance (safe for small n < 12),
 * paired sign-flip permutation testing, and per-dimension drift attribution ($0 LLM cost).
 */
function compareBehavioralFingerprints(
  baselineTrials: readonly EvalTrialResult[],
  candidateTrials: readonly EvalTrialResult[],
  options: BehavioralDriftOptions = {}
): BehavioralDriftReport {
  const ridgeLambda =
    options.ridgeLambda !== undefined &&
    Number.isFinite(options.ridgeLambda) &&
    options.ridgeLambda > 0
      ? options.ridgeLambda
      : DEFAULT_RIDGE_LAMBDA
  const alpha = options.alpha ?? DEFAULT_DRIFT_ALPHA
  const minDistanceThreshold = options.minDistanceThreshold ?? DEFAULT_MIN_DRIFT_DISTANCE
  const iterations = options.iterations ?? DEFAULT_PERMUTATION_ITERATIONS
  const seed = options.seed ?? DEFAULT_PERMUTATION_SEED

  const pairs = pairBehavioralTrials(baselineTrials, candidateTrials)

  if (pairs.length === 0) {
    return {
      pairCount: 0,
      standardizedL2Distance: null,
      mahalanobisDistance: null,
      pValue: null,
      driftDetected: null,
      topDriftingDimension: null,
      dimensionDrifts: []
    }
  }

  // All vectors must share a basis. A missing counter removes its dimension for both arms.
  const base = pairs.map(([trial]) => extractBehavioralFingerprint(trial).features)
  const cand = pairs.map(([, trial]) => extractBehavioralFingerprint(trial).features)
  const dimensions = BEHAVIORAL_FINGERPRINT_DIMENSIONS.filter(
    (dim) => base.every((row) => row[dim] !== null) && cand.every((row) => row[dim] !== null)
  )
  function project(row: BehavioralFingerprint['features']) {
    return dimensions.map((dimension) => row[dimension]).filter((value) => value !== null)
  }
  const baseVectors = base.map(project)
  const candVectors = cand.map(project)
  const dim = dimensions.length
  const n = pairs.length
  const totalObs = 2 * n

  // Diagonal standardization scales from pooled variance + Ridge floor
  const pooledMeans = zeroVector(dim)
  const baseMeans = zeroVector(dim)
  const candMeans = zeroVector(dim)
  for (let i = 0; i < n; i += 1) {
    for (let d = 0; d < dim; d += 1) {
      baseMeans[d] += baseVectors[i][d]
      candMeans[d] += candVectors[i][d]
      pooledMeans[d] += baseVectors[i][d] + candVectors[i][d]
    }
  }
  for (let d = 0; d < dim; d += 1) {
    baseMeans[d] /= n
    candMeans[d] /= n
    pooledMeans[d] /= totalObs
  }

  const scales = filledVector(dim, 1)
  for (let d = 0; d < dim; d += 1) {
    let sumSq = 0
    for (let i = 0; i < n; i += 1) {
      const db = baseVectors[i][d] - pooledMeans[d]
      const dc = candVectors[i][d] - pooledMeans[d]
      sumSq += db * db + dc * dc
    }
    const pooledVar = totalObs > 1 ? sumSq / (totalObs - 1) : 0
    scales[d] = Math.sqrt(pooledVar + ridgeLambda)
  }

  // Standardized pooled observations (invariant under paired swaps!) and standardized deltas
  const standardizedObs: number[][] = []
  const standardizedDeltas: number[][] = []
  const meanStandardizedDelta = zeroVector(dim)

  for (let i = 0; i < n; i += 1) {
    const stdBase = zeroVector(dim)
    const stdCand = zeroVector(dim)
    const stdDiff = zeroVector(dim)
    for (let d = 0; d < dim; d += 1) {
      stdBase[d] = (baseVectors[i][d] - pooledMeans[d]) / scales[d]
      stdCand[d] = (candVectors[i][d] - pooledMeans[d]) / scales[d]
      stdDiff[d] = stdCand[d] - stdBase[d]
      meanStandardizedDelta[d] += stdDiff[d]
    }
    standardizedObs.push(stdBase, stdCand)
    standardizedDeltas.push(stdDiff)
  }
  for (let d = 0; d < dim; d += 1) {
    meanStandardizedDelta[d] /= n
  }

  // Pooled standardized covariance + Ridge I (symmetric positive definite for all n >= 1)
  const ridgeCov: number[][] = Array.from({ length: dim }, () => zeroVector(dim))
  const covDenom = Math.max(1, totalObs - 1)
  for (const obs of standardizedObs) {
    for (let r = 0; r < dim; r += 1) {
      for (let c = r; c < dim; c += 1) {
        ridgeCov[r][c] += obs[r] * obs[c]
      }
    }
  }
  for (let r = 0; r < dim; r += 1) {
    for (let c = r; c < dim; c += 1) {
      const value = ridgeCov[r][c] / covDenom + (r === c ? ridgeLambda : 0)
      ridgeCov[r][c] = value
      ridgeCov[c][r] = value
    }
  }

  const lower = choleskyDecompose(ridgeCov)
  const whitenedMean = solveLowerTriangular(lower, meanStandardizedDelta)
  const whitenedDeltas = standardizedDeltas.map((delta) => solveLowerTriangular(lower, delta))

  const standardizedL2Distance = vectorL2Norm(meanStandardizedDelta)
  const mahalanobisDistance = vectorL2Norm(whitenedMean)
  const pValue = multivariateSignFlipPermutationPValue(
    whitenedDeltas,
    mahalanobisDistance,
    iterations,
    seed
  )

  const dimensionDrifts: BehavioralDimensionDrift[] = dimensions
    .map((dimension, d) => ({
      dimension,
      baselineMean: baseMeans[d],
      candidateMean: candMeans[d],
      meanDelta: candMeans[d] - baseMeans[d],
      standardizedDelta: meanStandardizedDelta[d],
      absStandardizedDelta: Math.abs(meanStandardizedDelta[d])
    }))
    .sort((left, right) => right.absStandardizedDelta - left.absStandardizedDelta)

  const topCandidate = dimensionDrifts[0]
  const topDriftingDimension =
    topCandidate !== undefined && topCandidate.absStandardizedDelta > 1e-12 ? topCandidate : null

  const driftDetected =
    pValue !== null && pValue < alpha && mahalanobisDistance >= minDistanceThreshold

  return {
    pairCount: n,
    standardizedL2Distance,
    mahalanobisDistance,
    pValue,
    driftDetected,
    topDriftingDimension,
    dimensionDrifts
  }
}

export {
  BEHAVIORAL_FINGERPRINT_DIMENSIONS,
  type BehavioralDimensionDrift,
  type BehavioralDriftOptions,
  type BehavioralDriftReport,
  type BehavioralFingerprint,
  type BehavioralFingerprintDimension,
  compareBehavioralFingerprints,
  extractBehavioralFingerprint
}
