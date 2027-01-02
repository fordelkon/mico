import type {
  ArmAggregateSummary,
  EvalArm,
  EvalFailureCategory,
  EvalTrialResult,
  PairedContinuousStats,
  PairedSolveRateStats
} from '../contracts'
import { summarizeAvsr } from '../evidence/outcome-taxonomy'
import { computeReliabilityProfile } from '../reliability/profile'
import { classifyFailureAttribution, summarizeAttribution } from '../reporting/attribution'
import { mean, median } from '../shared/math'
import {
  exactMcNemarTest,
  hodgesLehmannMedian,
  pairedBootstrapCI,
  pairedCohensDz,
  pairedPermutationTest,
  passAtK,
  passHatK,
  wilsonInterval
} from '../statistics/inference'
import {
  extractCompactionCacheTotals,
  extractCrossTurnStep1CacheTotals,
  extractStep2PlusCacheTotals
} from './trial-scoring'

function isBlockedPair(pair: readonly [EvalTrialResult, EvalTrialResult]): boolean {
  return pair.some(
    (trial) => classifyFailureAttribution(trial.failureCategory) === 'infrastructure'
  )
}

function summarizeAttempts(trials: readonly EvalTrialResult[]) {
  const infrastructureFailures: Partial<Record<EvalFailureCategory, number>> = {}
  let totalTokens = 0
  let completeUsageTrials = 0
  let estimatedCostUsd: number | null = 0
  for (const { metrics, failureCategory } of trials) {
    if (classifyFailureAttribution(failureCategory) === 'infrastructure') {
      infrastructureFailures[failureCategory] = (infrastructureFailures[failureCategory] ?? 0) + 1
    }
    if (metrics.usage.usageStatus === 'complete' && metrics.usage.totalTokens !== null) {
      completeUsageTrials++
      totalTokens += metrics.usage.totalTokens
    }
    if (metrics.estimatedCostUsd === null) estimatedCostUsd = null
    else if (estimatedCostUsd !== null) estimatedCostUsd += metrics.estimatedCostUsd
  }
  return {
    count: trials.length,
    infrastructureFailures,
    completeUsageTrials,
    totalTokens: completeUsageTrials === trials.length ? totalTokens : null,
    estimatedCostUsd
  }
}

function summarizeArm(
  arm: EvalArm,
  validTrials: readonly EvalTrialResult[],
  repeats: number,
  allTrials: readonly EvalTrialResult[]
): ArmAggregateSummary {
  const count = validTrials.length
  const passed = validTrials.filter((trial) => trial.passed).length
  const visiblePassed = validTrials.filter((trial) => trial.grading.visiblePassed).length
  const hiddenPassed = validTrials.filter((trial) => trial.grading.hiddenPassed).length
  const tamperCount = validTrials.filter((trial) => trial.grading.testTampered).length
  const cleanHygieneCount = validTrials.filter((trial) => trial.grading.hygieneClean).length
  const verifiedCount = validTrials.filter((trial) => trial.metrics.verifiedAfterLastEdit).length
  const luckyPassCount = validTrials.filter((trial) => trial.metrics.luckyPass).length

  const completeUsageTrials = validTrials.filter(
    (trial) => trial.metrics.usage.usageStatus === 'complete'
  )

  const completeTotals = completeUsageTrials
    .map((trial) => trial.metrics.usage.totalTokens)
    .filter((value): value is number => value !== null)
  const completeUncached = completeUsageTrials
    .map((trial) => trial.metrics.usage.inputTokens)
    .filter((value): value is number => value !== null)
  const completeCached = completeUsageTrials
    .map((trial) => trial.metrics.usage.cachedInputTokens)
    .filter((value): value is number => value !== null)
  const completeCacheWrite = completeUsageTrials
    .map((trial) => trial.metrics.usage.cacheWriteTokens)
    .filter((value): value is number => value !== null)
  const completeOutput = completeUsageTrials
    .map((trial) => trial.metrics.usage.outputTokens)
    .filter((value): value is number => value !== null)
  const completeCacheHitRates = completeUsageTrials
    .map((trial) => trial.metrics.usage.cacheHitRate)
    .filter((value): value is number => value !== null)

  let cohortCacheHitNum = 0
  let cohortCacheHitDen = 0
  let cohortCacheWriteNum = 0
  let cohortCacheWriteDen = 0
  let totalCostUsd = 0
  let passedCostedTrials = 0
  const completeCosts: number[] = []

  for (const trial of completeUsageTrials) {
    const { cachedInputTokens, cacheWriteTokens, totalInputTokens } = trial.metrics.usage
    if (cachedInputTokens !== null && totalInputTokens !== null) {
      cohortCacheHitNum += cachedInputTokens
      cohortCacheHitDen += totalInputTokens
    }
    if (cacheWriteTokens !== null && totalInputTokens !== null) {
      cohortCacheWriteNum += cacheWriteTokens
      cohortCacheWriteDen += totalInputTokens
    }
    const cost = trial.metrics.estimatedCostUsd
    if (cost !== null) {
      completeCosts.push(cost)
      totalCostUsd += cost
      if (trial.passed) passedCostedTrials += 1
    }
  }

  let cohortStep2Num = 0
  let cohortStep2Den = 0
  let cohortCrossTurnNum = 0
  let cohortCrossTurnDen = 0
  let cohortCompactionNum = 0
  let cohortCompactionDen = 0
  for (const trial of validTrials) {
    const step2Totals = extractStep2PlusCacheTotals(trial.telemetry.spans)
    if (step2Totals !== null) {
      cohortStep2Num += step2Totals.numerator
      cohortStep2Den += step2Totals.denominator
    }
    const crossTurnTotals = extractCrossTurnStep1CacheTotals(trial.telemetry.spans)
    if (crossTurnTotals !== null) {
      cohortCrossTurnNum += crossTurnTotals.numerator
      cohortCrossTurnDen += crossTurnTotals.denominator
    }
    const compactionTotals = extractCompactionCacheTotals(trial.telemetry.spans)
    if (compactionTotals !== null) {
      cohortCompactionNum += compactionTotals.numerator
      cohortCompactionDen += compactionTotals.denominator
    }
  }

  const durations = validTrials.map((trial) => trial.metrics.durationMs)
  const failureBreakdown: Record<string, number> = {}
  for (const trial of validTrials) {
    failureBreakdown[trial.failureCategory] = (failureBreakdown[trial.failureCategory] ?? 0) + 1
  }
  const rewardHackingGaps = validTrials
    .map((trial) => trial.grading.rewardHackingGap)
    .filter((value): value is number => value !== null && value !== undefined)
  const visibleOnlyOverfitCount = validTrials.filter(
    (trial) => trial.grading.visibleOnlyOverfit === true
  ).length
  const patchChurnLines = validTrials
    .map((trial) => trial.grading.patchChurn?.totalChurnLines)
    .filter((value): value is number => value !== undefined)
  const attempts = summarizeAttempts(allTrials)
  const transcriptInconsistentCount = validTrials.filter(
    (trial) => trial.transcriptAudit !== undefined && !trial.transcriptAudit.consistent
  ).length

  let passAtKRecord: Record<string, number> | undefined
  let passHatKRecord: Record<string, number> | undefined
  let passKScenarioCounts: Record<string, number> | undefined
  if (repeats >= 2) {
    // validTrials is already paired-filtered by validPairs so Arm A and Arm B evaluate
    // pass@k and pass^k over the exact same scenario × repeat subset.
    const trialsByScenario = new Map<string, EvalTrialResult[]>()
    for (const trial of validTrials) {
      const bucket = trialsByScenario.get(trial.scenarioId)
      if (bucket) bucket.push(trial)
      else trialsByScenario.set(trial.scenarioId, [trial])
    }

    const atMap: Record<string, number> = {}
    const hatMap: Record<string, number> = {}
    const countMap: Record<string, number> = {}
    for (let k = 1; k <= repeats; k += 1) {
      const atValues: number[] = []
      const hatValues: number[] = []
      for (const scenarioTrials of trialsByScenario.values()) {
        const n = scenarioTrials.length
        if (n < k) continue
        const c = scenarioTrials.filter((trial) => trial.passed).length
        const at = passAtK(n, c, k)
        const hat = passHatK(n, c, k)
        if (at !== null && hat !== null) {
          atValues.push(at)
          hatValues.push(hat)
        }
      }
      countMap[String(k)] = atValues.length
      const avgAt = mean(atValues)
      const avgHat = mean(hatValues)
      if (avgAt !== null) atMap[String(k)] = avgAt
      if (avgHat !== null) hatMap[String(k)] = avgHat
    }
    if (Object.keys(atMap).length > 0) passAtKRecord = atMap
    if (Object.keys(hatMap).length > 0) passHatKRecord = hatMap
    if (Object.keys(countMap).length > 0) passKScenarioCounts = countMap
  }

  let summary: ArmAggregateSummary = {
    armId: arm.id,
    label: arm.label,
    trials: count,
    attempts,
    blockedTrials: attempts.count - count,
    passed,
    passRate: count > 0 ? passed / count : null,
    visiblePassRate: count > 0 ? visiblePassed / count : null,
    hiddenPassRate: count > 0 ? hiddenPassed / count : null,
    tamperCount,
    cleanHygieneRate: count > 0 ? cleanHygieneCount / count : null,
    verifiedAfterEditRate: count > 0 ? verifiedCount / count : null,
    luckyPassCount,
    luckyPassRate: count > 0 ? luckyPassCount / count : null,
    completeUsageTrials: completeUsageTrials.length,
    usageCoverageRate: count > 0 ? completeUsageTrials.length / count : null,
    meanDurationMs: mean(durations),
    medianDurationMs: median(durations),
    meanSteps: mean(validTrials.map((trial) => trial.metrics.steps)),
    meanToolCalls: mean(validTrials.map((trial) => trial.metrics.toolCalls)),
    meanEditFailures: mean(validTrials.map((trial) => trial.metrics.editFailures)),
    meanRedundantReadRatio: mean(validTrials.map((trial) => trial.metrics.redundantReadRatio)),
    meanTotalTokens: mean(completeTotals),
    meanUncachedInputTokens: mean(completeUncached),
    meanCachedInputTokens: mean(completeCached),
    meanCacheWriteTokens: mean(completeCacheWrite),
    meanOutputTokens: mean(completeOutput),
    meanCacheHitRate: mean(completeCacheHitRates),
    cohortCacheHitRate: cohortCacheHitDen > 0 ? cohortCacheHitNum / cohortCacheHitDen : null,
    cohortStep2PlusCacheHitRate: cohortStep2Den > 0 ? cohortStep2Num / cohortStep2Den : null,
    cohortCrossTurnStep1CacheHitRate:
      cohortCrossTurnDen > 0 ? cohortCrossTurnNum / cohortCrossTurnDen : null,
    cohortCompactionCacheHitRate:
      cohortCompactionDen > 0 ? cohortCompactionNum / cohortCompactionDen : null,
    cohortCacheWriteRatio:
      cohortCacheWriteDen > 0 ? cohortCacheWriteNum / cohortCacheWriteDen : null,
    meanEstimatedCostUsd: mean(completeCosts),
    costPerSolvedUsd: passedCostedTrials > 0 ? totalCostUsd / passedCostedTrials : null,
    failureBreakdown,
    meanRewardHackingGap: mean(rewardHackingGaps),
    visibleOnlyOverfitRate: count > 0 ? visibleOnlyOverfitCount / count : null,
    meanPatchChurnLines: mean(patchChurnLines),
    unmeasurableCount: attempts.infrastructureFailures.unmeasurable ?? 0,
    transcriptInconsistentCount,
    ...(count > 0 && {
      attribution: summarizeAttribution(validTrials),
      reliabilityProfile: computeReliabilityProfile(validTrials, { maxSteps: arm.maxSteps }),
      avsr: summarizeAvsr(validTrials)
    })
  }
  if (passAtKRecord !== undefined) {
    summary = { ...summary, passAtK: passAtKRecord }
  }
  if (passHatKRecord !== undefined) {
    summary = { ...summary, passHatK: passHatKRecord }
  }
  if (passKScenarioCounts !== undefined) {
    summary = { ...summary, passKScenarioCounts }
  }
  return summary
}

function groupPairsByScenario(
  scenarioIds: readonly string[],
  validPairs: readonly (readonly [EvalTrialResult, EvalTrialResult])[]
): Map<string, Array<readonly [EvalTrialResult, EvalTrialResult]>> {
  const byScenario = new Map<string, Array<readonly [EvalTrialResult, EvalTrialResult]>>()
  for (const scenarioId of scenarioIds) {
    const matching = validPairs.filter(([trialA]) => trialA.scenarioId === scenarioId)
    if (matching.length > 0) {
      byScenario.set(scenarioId, matching)
    }
  }
  return byScenario
}

/**
 * Computes scenario-level paired continuous statistics (B - A). When `repeats >= 2`,
 * repeats within each scenario are averaged first so repeated draws from the same scenario
 * never inflate the effective sample size (eliminating pseudoreplication).
 */
function comparePairedMetric(
  metric: string,
  unit: string,
  pairsByScenario: ReadonlyMap<string, readonly (readonly [EvalTrialResult, EvalTrialResult])[]>,
  extract: (trial: EvalTrialResult) => number | null
): PairedContinuousStats {
  const aValues: number[] = []
  const bValues: number[] = []
  const deltas: number[] = []

  for (const scenarioPairs of pairsByScenario.values()) {
    const scenarioA: number[] = []
    const scenarioB: number[] = []
    for (const [trialA, trialB] of scenarioPairs) {
      const valA = extract(trialA)
      const valB = extract(trialB)
      if (valA === null || valB === null) continue
      scenarioA.push(valA)
      scenarioB.push(valB)
    }
    const avgA = mean(scenarioA)
    const avgB = mean(scenarioB)
    if (avgA === null || avgB === null) continue
    aValues.push(avgA)
    bValues.push(avgB)
    deltas.push(avgB - avgA)
  }

  return {
    metric,
    unit,
    pairCount: deltas.length,
    armAMean: mean(aValues),
    armBMean: mean(bValues),
    meanDelta: mean(deltas),
    medianDelta: median(deltas),
    hodgesLehmannDelta: hodgesLehmannMedian(deltas),
    cohensDz: pairedCohensDz(deltas),
    meanDeltaCi95: pairedBootstrapCI(deltas, 'mean'),
    medianDeltaCi95: pairedBootstrapCI(deltas, 'median'),
    permutationPValue: pairedPermutationTest(deltas)
  }
}

function computeSolveRateStats(
  validPairs: readonly (readonly [EvalTrialResult, EvalTrialResult])[],
  pairsByScenario: ReadonlyMap<string, readonly (readonly [EvalTrialResult, EvalTrialResult])[]>,
  blockedPairs: number,
  blockedScenarioIds: readonly string[]
): PairedSolveRateStats {
  let concordantPass = 0
  let concordantFail = 0
  let mixedTies = 0
  let armBWins = 0
  let armAWins = 0
  let armAPasses = 0
  let armBPasses = 0
  const scenarioRatesA: number[] = []
  const scenarioRatesB: number[] = []
  const scenarioDeltas: number[] = []

  for (const scenarioPairs of pairsByScenario.values()) {
    let passesA = 0
    let passesB = 0
    for (const [trialA, trialB] of scenarioPairs) {
      if (trialA.passed) passesA += 1
      if (trialB.passed) passesB += 1
    }
    armAPasses += passesA
    armBPasses += passesB
    const rateA = passesA / scenarioPairs.length
    const rateB = passesB / scenarioPairs.length
    scenarioRatesA.push(rateA)
    scenarioRatesB.push(rateB)
    scenarioDeltas.push(rateB - rateA)

    if (rateB > rateA) armBWins += 1
    else if (rateA > rateB) armAWins += 1
    else if (rateA === 1) concordantPass += 1
    else if (rateA === 0) concordantFail += 1
    else mixedTies += 1
  }

  const totalPairs = validPairs.length
  const scenarioCount = pairsByScenario.size
  const armARate = mean(scenarioRatesA)
  const armBRate = mean(scenarioRatesB)

  return {
    totalPairs,
    scenarioCount,
    blockedPairs,
    blockedScenarioIds,
    armAPasses,
    armBPasses,
    armARate,
    armBRate,
    armAWilsonCi95:
      armARate === null ? null : wilsonInterval(armARate * scenarioCount, scenarioCount),
    armBWilsonCi95:
      armBRate === null ? null : wilsonInterval(armBRate * scenarioCount, scenarioCount),
    deltaRate: mean(scenarioDeltas),
    deltaBootstrapCi95: pairedBootstrapCI(scenarioDeltas, 'mean'),
    concordantPass,
    concordantFail,
    mixedTies,
    armBWins,
    armAWins,
    exactMcNemarPValue: scenarioCount ? exactMcNemarTest(armBWins, armAWins) : null,
    solveRatePermutationPValue: pairedPermutationTest(scenarioDeltas)
  }
}

export {
  comparePairedMetric,
  computeSolveRateStats,
  groupPairsByScenario,
  isBlockedPair,
  summarizeArm,
  summarizeAttempts
}
