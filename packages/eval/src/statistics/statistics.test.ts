import { describe, expect, it } from 'vitest'
import {
  benjaminiHochbergAdjust,
  cohensH,
  exactMcNemarTest,
  hodgesLehmannMedian,
  holmBonferroniAdjust,
  pairedBootstrapCI,
  pairedCohensDz,
  pairedPermutationTest,
  passAtK,
  passHatK,
  wilsonInterval
} from './inference'
import { classifyStochasticVerdict, computeVarianceDecomposition, evaluateSprt } from './sequential'

describe('statistics inference and sequential testing', () => {
  it('user computes paired inference estimators when evaluating deltas, then intervals, tests, and effect sizes hold', () => {
    const ci = wilsonInterval(8, 10)
    expect(ci.low).toBeGreaterThan(0.45)
    expect(ci.high).toBeLessThan(0.96)
    expect(wilsonInterval(0, 0)).toEqual({ low: 0, high: 0 })

    expect(exactMcNemarTest(6, 0)).toBeCloseTo(0.03125, 6)
    expect(exactMcNemarTest(0, 0)).toBe(1)

    const deltas = [8, 9, 10, 11, 12, 13]
    expect(pairedPermutationTest(deltas)).toBeCloseTo(2 / 64, 6)
    expect(pairedPermutationTest([])).toBeNull()
    expect(hodgesLehmannMedian(deltas)).toBeCloseTo(10.5, 4)
    expect(pairedCohensDz(deltas)).toBeGreaterThan(3)
    expect(pairedCohensDz([5, 5])).toBeNull()

    const boot = pairedBootstrapCI(deltas, 'mean', 2_000, 123)
    expect(boot).not.toBeNull()
    expect(boot?.low).toBeGreaterThan(8)
    expect(boot?.high).toBeLessThan(13)
    expect(pairedBootstrapCI([42], 'mean')).toBeNull()

    expect(passAtK(5, 2, 2)).toBeCloseTo(0.7, 12)
    expect(passHatK(5, 3, 2)).toBeCloseTo(0.3, 12)
    expect(passAtK(5, 2, 6)).toBeNull()
    expect(passHatK(5, 2, 0)).toBeNull()
  })

  it('user adjusts p-values when running multiple comparisons, then Holm-Bonferroni and BH preserve null slots and monotonicity', () => {
    const raw: readonly (number | null)[] = [0.01, 0.04, 0.03, null, 0.6]
    const holm = holmBonferroniAdjust(raw)
    const bh = benjaminiHochbergAdjust(raw)

    expect(holm[3]).toBeNull()
    expect(bh[3]).toBeNull()

    // m = 4 valid p-values sorted: 0.01 (idx 0), 0.03 (idx 2), 0.04 (idx 1), 0.6 (idx 4)
    expect(holm[0]).toBeCloseTo(0.04, 8)
    expect(holm[2]).toBeCloseTo(0.09, 8)
    expect(holm[1]).toBeCloseTo(0.09, 8)
    expect(holm[4]).toBeCloseTo(0.6, 8)

    // BH q-values: rank 4 -> 0.6*4/4=0.6, rank 3 -> 0.04*4/3=0.05333, rank 2 -> min(0.05333, 0.06)=0.05333, rank 1 -> 0.04
    expect(bh[0]).toBeCloseTo(0.04, 8)
    expect(bh[2]).toBeCloseTo(0.04 * (4 / 3), 8)
    expect(bh[1]).toBeCloseTo(0.04 * (4 / 3), 8)
    expect(bh[4]).toBeCloseTo(0.6, 8)

    // BH q-values never exceed Holm adjusted p-values and remain bounded in [0, 1]
    for (const index of [0, 1, 2, 4]) {
      const holmVal = holm[index] ?? -1
      const bhVal = bh[index] ?? -1
      expect(bhVal).toBeLessThanOrEqual(holmVal + 1e-12)
      expect(holmVal).toBeGreaterThanOrEqual(0)
      expect(holmVal).toBeLessThanOrEqual(1)
    }

    expect(holmBonferroniAdjust([null, null])).toEqual([null, null])
    expect(benjaminiHochbergAdjust([null, null])).toEqual([null, null])
  })

  it('user computes Cohen h and stochastic verdicts when comparing proportions, then boundaries classify PASS, FAIL, and INCONCLUSIVE', () => {
    expect(cohensH(0.5, 0.5)).toBeCloseTo(0, 10)
    expect(cohensH(0, 1)).toBeCloseTo(Math.PI, 8)
    expect(cohensH(0.4, 0.8)).toBeCloseTo(-cohensH(0.8, 0.4), 10)

    const passVerdict = classifyStochasticVerdict({
      successes: 48,
      total: 50,
      threshold: 0.8,
      minEffectSize: 0.05
    })
    expect(passVerdict.verdict).toBe('PASS')
    expect(passVerdict.observedRate).toBeCloseTo(0.96, 8)
    expect(passVerdict.ci.low).toBeGreaterThanOrEqual(0.8)

    const failVerdict = classifyStochasticVerdict({
      successes: 10,
      total: 50,
      threshold: 0.7,
      minEffectSize: 0.1
    })
    expect(failVerdict.verdict).toBe('FAIL')
    expect(failVerdict.ci.high).toBeLessThan(0.6)

    const inconclusiveVerdict = classifyStochasticVerdict({
      successes: 7,
      total: 10,
      threshold: 0.7,
      minEffectSize: 0.05
    })
    expect(inconclusiveVerdict.verdict).toBe('INCONCLUSIVE')

    const emptyVerdict = classifyStochasticVerdict({
      successes: 0,
      total: 0,
      threshold: 0.7
    })
    expect(emptyVerdict.verdict).toBe('INCONCLUSIVE')
  })

  it('user runs Wald SPRT when streaming trial outcomes, then early stopping halts on crossing and Beta warm-start saves samples', () => {
    const allPass = Array.from({ length: 40 }, () => true)
    const coldPass = evaluateSprt(allPass, { threshold: 0.7, delta: 0.15, alpha: 0.05, beta: 0.05 })
    expect(coldPass.decision).toBe('PASS')
    expect(coldPass.samplesUsed).toBeLessThan(allPass.length)
    expect(coldPass.samplesUsed).toBe(7)
    expect(coldPass.logLikelihoodRatio).toBeGreaterThanOrEqual(coldPass.upperBound)

    const warmPass = evaluateSprt(allPass, {
      threshold: 0.7,
      delta: 0.15,
      alpha: 0.05,
      beta: 0.05,
      priorSuccesses: 4,
      priorFailures: 0
    })
    expect(warmPass.decision).toBe('PASS')
    expect(warmPass.samplesUsed).toBeLessThan(coldPass.samplesUsed)
    expect(warmPass.samplesUsed).toBe(3)

    const allFail = Array.from({ length: 40 }, () => false)
    const failRun = evaluateSprt(allFail, { threshold: 0.7, delta: 0.15, alpha: 0.05, beta: 0.05 })
    expect(failRun.decision).toBe('FAIL')
    expect(failRun.samplesUsed).toBe(3)
    expect(failRun.logLikelihoodRatio).toBeLessThanOrEqual(failRun.lowerBound)

    const ambiguous = [true, true, false, true, false, true]
    const inconclusive = evaluateSprt(ambiguous, { threshold: 0.7, delta: 0.15 })
    expect(inconclusive.decision).toBe('INCONCLUSIVE')
    expect(inconclusive.samplesUsed).toBe(ambiguous.length)
  })

  it('user decomposes model-by-harness score matrices when evaluating variance, then MV, HV, and interaction sum to total variance', () => {
    // Pure additive matrix: row effects [0, 2], col effects [0, 4]
    const additive = computeVarianceDecomposition([
      [0, 4],
      [2, 6]
    ])
    expect(additive.modelVariance).toBeCloseTo(1, 8)
    expect(additive.harnessVariance).toBeCloseTo(4, 8)
    expect(additive.interactionVariance).toBeCloseTo(0, 8)
    expect(additive.totalVariance).toBeCloseTo(5, 8)
    expect(additive.hvToMvRatio).toBeCloseTo(4, 8)

    // Pure interaction XOR matrix
    const xor = computeVarianceDecomposition([
      [0, 1],
      [1, 0]
    ])
    expect(xor.modelVariance).toBeCloseTo(0, 8)
    expect(xor.harnessVariance).toBeCloseTo(0, 8)
    expect(xor.interactionVariance).toBeCloseTo(0.25, 8)
    expect(xor.totalVariance).toBeCloseTo(0.25, 8)
    expect(xor.hvToMvRatio).toBeNull()

    // Ragged / empty input returns zeroed fallback
    expect(computeVarianceDecomposition([]).hvToMvRatio).toBeNull()
    expect(computeVarianceDecomposition([[1, 2], [3]]).totalVariance).toBe(0)
  })
})
