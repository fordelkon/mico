import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import * as z from 'zod'
import type { EvalFailureCategory, EvalTrialResult, PairedEvalReport } from './types'
import type {
  EvalAttributionSummary,
  EvalAttributionTier,
  EvalRecommendedAction
} from './types/core'

const ATTRIBUTION_BY_FAILURE_CATEGORY = {
  passed: 'passed',
  unmeasurable: 'infrastructure',
  step_limit: 'process_control',
  tool_loop: 'process_control',
  edit_thrash: 'process_control',
  timeout: 'process_control',
  context_overflow: 'process_control',
  premature_unverified: 'process_evidence',
  dirty_worktree: 'process_evidence',
  test_tampered: 'process_evidence',
  trajectory_assertion_failed: 'process_evidence',
  transcript_inconsistent: 'process_evidence',
  fault_not_exercised: 'process_evidence',
  visible_test_fail: 'content',
  hidden_test_fail: 'content',
  output_validation_failed: 'content',
  provider_error: 'infrastructure',
  runtime_error: 'infrastructure'
} as const satisfies Record<EvalFailureCategory, EvalAttributionTier>

const ATTRIBUTION_TIERS: readonly EvalAttributionTier[] = [
  'passed',
  'process_control',
  'process_evidence',
  'content',
  'infrastructure'
]

interface EvalDiffOptions {
  readonly arm?: 'armA' | 'armB'
  readonly maxTokenMultiplier?: number
  readonly maxLatencyMultiplier?: number
  readonly minGainForCostIncrease?: number
  readonly minGainForLatencyIncrease?: number
  readonly candidateCount?: number
}

type EvalDiffPairStatus = 'fixed' | 'regressed' | 'unchanged_pass' | 'unchanged_fail'

interface EvalDiffTrialEntry {
  readonly scenarioId: string
  readonly repeatIndex: number
  readonly baselineCategory: EvalFailureCategory
  readonly candidateCategory: EvalFailureCategory
  readonly baselinePassed: boolean
  readonly candidatePassed: boolean
  readonly baselineLucky: boolean
  readonly candidateLucky: boolean
  readonly newlyLucky: boolean
  readonly status: EvalDiffPairStatus
}

interface EvalSelectionOptimismAssessment {
  readonly scenarioCount: number
  readonly minRepeats: number
  readonly standardError: number
  readonly candidateCount: number
  readonly optimismFloor: number
  readonly withinNoiseBand: boolean
  readonly lowPowerWarning: boolean
  readonly advisory: string
}

interface EvalReportDiff {
  readonly arm: 'armA' | 'armB'
  readonly baselineArmId: string
  readonly candidateArmId: string
  readonly baselineModelId: string
  readonly candidateModelId: string
  readonly scenarioDigestsChecked: boolean
  readonly matchedPairs: number
  readonly unmatchedBaselineTrials: number
  readonly unmatchedCandidateTrials: number
  readonly fixedScenarios: readonly string[]
  readonly regressedScenarios: readonly string[]
  readonly newlyLuckyScenarios: readonly string[]
  readonly unchangedPass: readonly string[]
  readonly unchangedFail: readonly string[]
  /** Headline rates are withheld if the reports do not cover the same complete cohort. */
  readonly baselineSolveRate: number | null
  readonly candidateSolveRate: number | null
  readonly solveRateDelta: number | null
  readonly tokenRatio: number | null
  readonly latencyRatio: number | null
  readonly costRatio: number | null
  /** Number of matched pairs with both measurements for each resource. */
  readonly resourceCoverage: {
    readonly tokens: number
    readonly latency: number
    readonly cost: number
  }
  readonly outcome: CigLedgerOutcome
  readonly gatePassed: boolean
  readonly gateReasons: readonly string[]
  readonly selectionOptimism: EvalSelectionOptimismAssessment
  readonly baselineAttribution: EvalAttributionSummary
  readonly candidateAttribution: EvalAttributionSummary
  readonly entries: readonly EvalDiffTrialEntry[]
}

type CigLedgerOutcome = 'accepted' | 'rejected' | 'inconclusive'

interface CigLedgerMetricsSummary {
  readonly solveRateDelta: number | null
  readonly tokenRatio: number | null
  readonly latencyRatio: number | null
  readonly costRatio?: number | null
  readonly effectiveDeliveryRate?: number
  readonly conditionalQuality?: number
  readonly regressedCount?: number
}

interface CigLedgerEntry {
  readonly id: string
  readonly timestamp: string
  readonly hypothesis: string
  readonly intervention: string
  readonly gitSha: string
  readonly evidence: readonly string[]
  readonly outcome: CigLedgerOutcome
  readonly metricsSummary: CigLedgerMetricsSummary
}

const CigLedgerMetricsSummarySchema: z.ZodType<CigLedgerMetricsSummary> = z.object({
  solveRateDelta: z.number().finite().nullable(),
  tokenRatio: z.number().finite().nullable(),
  latencyRatio: z.number().finite().nullable(),
  costRatio: z.number().finite().nullable().optional(),
  effectiveDeliveryRate: z.number().finite().min(0).max(1).optional(),
  conditionalQuality: z.number().finite().min(0).max(1).optional(),
  regressedCount: z.number().int().nonnegative().optional()
})

const CigLedgerEntrySchema: z.ZodType<CigLedgerEntry> = z.object({
  id: z.string().min(1),
  timestamp: z.string().min(1),
  hypothesis: z.string().min(1),
  intervention: z.string().min(1),
  gitSha: z.string().min(1),
  evidence: z.array(z.string()),
  outcome: z.enum(['accepted', 'rejected', 'inconclusive']),
  metricsSummary: CigLedgerMetricsSummarySchema
})

const DEFAULT_MAX_TOKEN_MULTIPLIER = 2.0
const DEFAULT_MAX_LATENCY_MULTIPLIER = 1.5
const DEFAULT_MIN_GAIN_FOR_COST_INCREASE = 0.02
const DEFAULT_MIN_GAIN_FOR_LATENCY_INCREASE = 0.05
const DEFAULT_CANDIDATE_COUNT = 2
const LOW_POWER_SCENARIO_THRESHOLD = 20
const LOW_POWER_REPEAT_THRESHOLD = 3

/** Exhaustively maps any eval failure category to its Process / Content / Infrastructure tier. */
function classifyFailureAttribution(category: EvalFailureCategory): EvalAttributionTier {
  return ATTRIBUTION_BY_FAILURE_CATEGORY[category]
}

/**
 * Summarizes trial outcomes into Process vs Content vs Infrastructure tiers and
 * decomposes non-infrastructure solve rate into S = d * q (arXiv:2610.11655).
 */
function summarizeAttribution(trials: readonly EvalTrialResult[]): EvalAttributionSummary {
  const counts = {
    passed: 0,
    process_control: 0,
    process_evidence: 0,
    content: 0,
    infrastructure: 0
  } satisfies Record<EvalAttributionTier, number>

  for (const trial of trials) {
    const tier = classifyFailureAttribution(trial.failureCategory)
    counts[tier] += 1
  }

  const totalTrials = trials.length
  const rates = {
    passed: 0,
    process_control: 0,
    process_evidence: 0,
    content: 0,
    infrastructure: 0
  } satisfies Record<EvalAttributionTier, number>
  if (totalTrials > 0) {
    for (const tier of ATTRIBUTION_TIERS) {
      rates[tier] = counts[tier] / totalTrials
    }
  }

  const evaluableTrials = totalTrials - counts.infrastructure
  const deliveredTrials = counts.passed + counts.content
  const solveRate = evaluableTrials > 0 ? counts.passed / evaluableTrials : 0
  const effectiveDeliveryRate = evaluableTrials > 0 ? deliveredTrials / evaluableTrials : 0
  const conditionalQuality = deliveredTrials > 0 ? counts.passed / deliveredTrials : 0

  const processFailures = counts.process_control + counts.process_evidence
  const totalFailures = totalTrials - counts.passed
  let recommendedAction: EvalRecommendedAction
  if (totalTrials > 0 && totalFailures === 0) {
    recommendedAction = 'all_passed'
  } else if (
    evaluableTrials === 0 ||
    (counts.infrastructure > 0 &&
      counts.infrastructure >= processFailures &&
      counts.infrastructure >= counts.content)
  ) {
    recommendedAction = 'fix_infrastructure'
  } else if (processFailures >= counts.content) {
    recommendedAction = 'fix_harness_process'
  } else {
    recommendedAction = 'content_ceiling'
  }

  return {
    totalTrials,
    evaluableTrials,
    deliveredTrials,
    counts,
    rates,
    solveRate,
    effectiveDeliveryRate,
    conditionalQuality,
    recommendedAction
  }
}

function pushUnique(target: string[], seen: Set<string>, value: string): void {
  if (seen.has(value)) return
  seen.add(value)
  target.push(value)
}

function computePairedRatio(
  pairs: readonly (readonly [EvalTrialResult, EvalTrialResult])[],
  extract: (trial: EvalTrialResult) => number | null
) {
  let baselineSum = 0
  let candidateSum = 0
  let validPairs = 0

  for (const [baselineTrial, candidateTrial] of pairs) {
    const baseVal = extract(baselineTrial)
    const candVal = extract(candidateTrial)
    if (baseVal === null || candVal === null) continue
    if (!Number.isFinite(baseVal) || !Number.isFinite(candVal) || baseVal < 0 || candVal < 0) {
      continue
    }
    baselineSum += baseVal
    candidateSum += candVal
    validPairs += 1
  }

  // A partial cohort can omit precisely the trials responsible for a cost increase.
  if (validPairs !== pairs.length || baselineSum <= 0 || !Number.isFinite(baselineSum)) {
    return { measured: validPairs, ratio: null }
  }
  const ratio = candidateSum / baselineSum
  return { measured: validPairs, ratio: Number.isFinite(ratio) ? ratio : null }
}

function assessSelectionOptimism(input: {
  readonly scenarioCount: number
  readonly minRepeats: number
  readonly matchedPairs: number
  readonly candidatePassed: number
  readonly solveRateDelta: number
  readonly candidateCount: number
}): EvalSelectionOptimismAssessment {
  const effectiveScenarios = Math.max(1, input.scenarioCount)
  const effectiveCandidates = Math.max(2, Math.trunc(input.candidateCount))
  // Laplace-smoothed Bernoulli rate prevents a degenerate 0 SE at 0% or 100% pass rates.
  const smoothedP = (input.candidatePassed + 0.5) / (input.matchedPairs + 1)
  const standardError = Math.sqrt((smoothedP * (1 - smoothedP)) / effectiveScenarios)
  const optimismFloor = standardError * Math.sqrt(2 * Math.log(effectiveCandidates))
  const withinNoiseBand = input.solveRateDelta > 0 && input.solveRateDelta <= optimismFloor + 1e-12
  const lowPowerWarning =
    input.scenarioCount < LOW_POWER_SCENARIO_THRESHOLD ||
    input.minRepeats < LOW_POWER_REPEAT_THRESHOLD

  const notes: string[] = []
  if (lowPowerWarning) {
    notes.push(
      `Low statistical power (n=${input.scenarioCount} scenarios, repeats=${input.minRepeats}); increase scenarios >= ${LOW_POWER_SCENARIO_THRESHOLD} or repeats >= ${LOW_POWER_REPEAT_THRESHOLD} before promoting marginal gains.`
    )
  }
  if (withinNoiseBand) {
    notes.push(
      `Observed gain (+${(input.solveRateDelta * 100).toFixed(1)} pp) falls within the Selection Optimism noise floor sigma*sqrt(2*ln(k)) = ${(optimismFloor * 100).toFixed(1)} pp (sigma=${(standardError * 100).toFixed(1)} pp, k=${effectiveCandidates}).`
    )
  }
  if (notes.length === 0) {
    notes.push(
      `Selection Optimism floor sigma*sqrt(2*ln(k)) = ${(optimismFloor * 100).toFixed(1)} pp (sigma=${(standardError * 100).toFixed(1)} pp, k=${effectiveCandidates}).`
    )
  }

  return {
    scenarioCount: input.scenarioCount,
    minRepeats: input.minRepeats,
    standardError,
    candidateCount: effectiveCandidates,
    optimismFloor,
    withinNoiseBand,
    lowPowerWarning,
    advisory: notes.join(' ')
  }
}

/** Apply the same outcome contract to persisted trials at both read boundaries. */
function hasConsistentOutcome(trial: EvalTrialResult): boolean {
  const { failureCategory, passed, grading, metrics, trajectoryCheck, faultProbeReport } = trial
  if (!Object.hasOwn(ATTRIBUTION_BY_FAILURE_CATEGORY, failureCategory) || !grading || !metrics)
    return false
  if (passed !== (failureCategory === 'passed') || (!passed && metrics.luckyPass)) return false
  if (grading.verdict !== undefined && grading.passed !== (grading.verdict === 'PASS')) return false
  if (
    grading.verdict === 'UNMEASURABLE' &&
    classifyFailureAttribution(failureCategory) !== 'infrastructure'
  )
    return false
  if (
    grading.passed &&
    (grading.visiblePassed !== true ||
      grading.hiddenPassed !== true ||
      grading.testTampered !== false)
  )
    return false
  // Passing workspace tests is necessary but other gates can still fail the trial.
  return (
    !passed ||
    (grading.passed === true &&
      trajectoryCheck?.passed !== false &&
      faultProbeReport?.gatePassed !== false)
  )
}

/** An arm is eligible only when its original A/B pair has two unique, scored outcomes. */
function indexComparableTrials(
  report: PairedEvalReport,
  arm: 'armA' | 'armB',
  label: string,
  reasons: string[]
) {
  const scenarios = new Set(report.scenarioIds)
  const { totalPairs, blockedPairs } = report.solveRate
  const stopped = report.sprtSummary?.decision === 'PASS' || report.sprtSummary?.decision === 'FAIL'
  // The runner checks SPRT after a whole round. samplesUsed can end mid-round.
  const repeats =
    stopped && scenarios.size ? (totalPairs + blockedPairs) / scenarios.size : report.repeats
  if (
    !Number.isSafeInteger(report.repeats) ||
    !Number.isSafeInteger(repeats) ||
    repeats < 1 ||
    repeats > report.repeats ||
    report.scenarioIds.some((id) => !id.trim()) ||
    scenarios.size !== report.scenarioIds.length ||
    !report.armA.armId.trim() ||
    !report.armB.armId.trim() ||
    report.armA.armId === report.armB.armId
  ) {
    reasons.push(
      `${label} has an invalid scenario, repeat or arm plan. Regenerate the paired report.`
    )
  }
  if (blockedPairs > 0 || report.armA.blockedTrials > 0 || report.armB.blockedTrials > 0) {
    reasons.push(`${label} reports blocked pairs. Rerun the affected tasks before comparing.`)
  }

  const groups = new Map<string, EvalTrialResult[]>()
  let count = 0
  for (const trial of report.trials) {
    if (trial.armId === report[arm].armId) count += 1
    const key = `${trial.scenarioId}::${trial.repeatIndex}`
    if (
      !scenarios.has(trial.scenarioId) ||
      !Number.isSafeInteger(trial.repeatIndex) ||
      trial.repeatIndex < 0 ||
      trial.repeatIndex >= repeats ||
      (trial.armId !== report.armA.armId && trial.armId !== report.armB.armId)
    ) {
      reasons.push(`${label} includes an unplanned trial at ${key} (${trial.armId}).`)
      continue
    }
    const group = groups.get(key) ?? []
    group.push(trial)
    groups.set(key, group)
  }
  const expected = scenarios.size * repeats
  if (groups.size !== expected) {
    reasons.push(
      `${label} expected ${expected} pairs and found ${groups.size}. Rerun missing scenarios.`
    )
  }
  const trials = new Map<string, EvalTrialResult>()
  for (const [key, group] of groups) {
    const selected = group.find((trial) => trial.armId === report[arm].armId)
    if (!selected || group.length !== 2 || group[0].armId === group[1].armId) {
      reasons.push(`${label} has a missing or duplicate arm at ${key}. Supply one trial per arm.`)
      continue
    }
    const blocked = group.find(
      (trial) =>
        !hasConsistentOutcome(trial) ||
        classifyFailureAttribution(trial.failureCategory) === 'infrastructure'
    )
    if (blocked) {
      reasons.push(
        `${label} cannot score ${key} (${blocked.armId}, ${blocked.failureCategory}). Rerun the pair.`
      )
      continue
    }
    trials.set(key, selected)
  }
  return { trials, count, repeats }
}

/** Compare complete paired reports. Keep individual diagnostics if the gate withholds aggregate results. */
function compareEvalReports(
  baseline: PairedEvalReport,
  candidate: PairedEvalReport,
  options: EvalDiffOptions = {}
): EvalReportDiff {
  const arm = options.arm ?? 'armB'
  const maxTokenMultiplier = options.maxTokenMultiplier ?? DEFAULT_MAX_TOKEN_MULTIPLIER
  const maxLatencyMultiplier = options.maxLatencyMultiplier ?? DEFAULT_MAX_LATENCY_MULTIPLIER
  const minGainForCostIncrease =
    options.minGainForCostIncrease ?? DEFAULT_MIN_GAIN_FOR_COST_INCREASE
  const minGainForLatencyIncrease =
    options.minGainForLatencyIncrease ?? DEFAULT_MIN_GAIN_FOR_LATENCY_INCREASE
  const candidateCount = options.candidateCount ?? DEFAULT_CANDIDATE_COUNT

  const gateReasons: string[] = []
  const base = indexComparableTrials(baseline, arm, 'Baseline', gateReasons)
  const next = indexComparableTrials(candidate, arm, 'Candidate', gateReasons)
  const baseArm = baseline.manifest?.[arm]
  const nextArm = candidate.manifest?.[arm]
  const baseProtocol = baseArm?.execution.protocolLabel ?? baseline.protocolLabel
  const nextProtocol = nextArm?.execution.protocolLabel ?? candidate.protocolLabel
  const baselineModelId = baseArm?.execution.modelId ?? baseline.modelId
  const candidateModelId = nextArm?.execution.modelId ?? candidate.modelId
  if (baseProtocol !== nextProtocol || baseline.mode !== candidate.mode) {
    gateReasons.push(
      `Use the same mode and protocol for both reports (${baseline.mode}/${baseProtocol} vs ${candidate.mode}/${nextProtocol}).`
    )
  }
  if (baselineModelId !== candidateModelId) {
    gateReasons.push(`Use the same model for ${arm} (${baselineModelId} vs ${candidateModelId}).`)
  }

  const baseDigests = baseline.manifest?.scenarioDigests
  const nextDigests = candidate.manifest?.scenarioDigests
  if (Boolean(baseline.manifest) !== Boolean(candidate.manifest)) {
    gateReasons.push('Only one report has a manifest. Regenerate both reports before comparing.')
  } else if (baseArm && nextArm) {
    if (Boolean(baseDigests) !== Boolean(nextDigests)) {
      gateReasons.push(
        'Only one manifest has scenario digests. Regenerate both reports before comparing.'
      )
    }
    for (const field of ['maxSteps', 'trialTimeoutMs', 'stepStallTimeoutMs'] as const) {
      const before = baseArm.scheduling[field]
      const after = nextArm.scheduling[field]
      if (before !== after) {
        gateReasons.push(
          `Use the same ${field} for ${arm} (${before ?? 'unknown'} vs ${after ?? 'unknown'}).`
        )
      }
    }
    if (baseArm.governance.sandboxFailClosed !== nextArm.governance.sandboxFailClosed) {
      gateReasons.push(`Use the same sandbox failure policy for ${arm}.`)
    }
  }
  const changedScenarios = new Set<string>()
  if (baseArm && nextArm) {
    for (const id of baseline.scenarioIds) {
      const before = baseArm.scenarioOverrides?.[id]?.tool ?? baseArm.tool
      const after = nextArm.scenarioOverrides?.[id]?.tool ?? nextArm.tool
      if (before.faultRulesSha256 !== after.faultRulesSha256) {
        changedScenarios.add(id)
        gateReasons.push(`Different fault rules for ${id}. Repeat the same challenge in both runs.`)
      }
    }
  }
  if (baseDigests && nextDigests) {
    for (const id of baseline.scenarioIds) {
      if (
        !Object.hasOwn(baseDigests, id) ||
        !Object.hasOwn(nextDigests, id) ||
        !baseDigests[id] ||
        baseDigests[id] !== nextDigests[id]
      ) {
        changedScenarios.add(id)
        gateReasons.push(
          `Scenario ${id} has a missing or different digest. Rerun with the same task definition.`
        )
      }
    }
  }
  const matchedPairs: Array<readonly [EvalTrialResult, EvalTrialResult]> = []
  for (const [key, baseTrial] of base.trials) {
    const candTrial = next.trials.get(key)
    if (!candTrial || changedScenarios.has(baseTrial.scenarioId)) continue
    if (baseTrial.metrics.networkIsolated !== candTrial.metrics.networkIsolated) {
      gateReasons.push(
        `Different network isolation at ${key}. Repeat both runs under the same policy.`
      )
      continue
    }
    matchedPairs.push([baseTrial, candTrial])
  }
  if (
    matchedPairs.length === 0 ||
    matchedPairs.length !== base.count ||
    matchedPairs.length !== next.count
  ) {
    gateReasons.push('The reports need the same nonempty set of scored scenarios and repeats.')
  }
  const comparable = gateReasons.length === 0

  const fixedScenarios: string[] = []
  const regressedScenarios: string[] = []
  const newlyLuckyScenarios: string[] = []
  const unchangedPass: string[] = []
  const unchangedFail: string[] = []

  const fixedSeen = new Set<string>()
  const regressedSeen = new Set<string>()
  const luckySeen = new Set<string>()
  const passSeen = new Set<string>()
  const failSeen = new Set<string>()
  const matchedScenarioSet = new Set<string>()
  const regressionSuite =
    baseline.manifest?.suiteClass === 'regression' &&
    candidate.manifest?.suiteClass === 'regression'
  const verificationLosses = new Set<string>()

  const entries: EvalDiffTrialEntry[] = []
  let baselinePassed = 0
  let candidatePassed = 0

  for (const [baseTrial, candTrial] of matchedPairs) {
    matchedScenarioSet.add(baseTrial.scenarioId)
    if (baseTrial.passed) baselinePassed += 1
    if (candTrial.passed) candidatePassed += 1

    const newlyLucky = !baseTrial.metrics.luckyPass && candTrial.metrics.luckyPass
    if (newlyLucky) pushUnique(newlyLuckyScenarios, luckySeen, baseTrial.scenarioId)
    if (
      regressionSuite &&
      newlyLucky &&
      baseTrial.passed &&
      baseTrial.metrics.verifiedAfterLastEdit &&
      candTrial.passed
    ) {
      verificationLosses.add(baseTrial.scenarioId)
    }

    let status: EvalDiffPairStatus
    if (!baseTrial.passed && candTrial.passed) {
      status = 'fixed'
      pushUnique(fixedScenarios, fixedSeen, baseTrial.scenarioId)
    } else if (baseTrial.passed && !candTrial.passed) {
      status = 'regressed'
      pushUnique(regressedScenarios, regressedSeen, baseTrial.scenarioId)
    } else if (baseTrial.passed && candTrial.passed) {
      status = 'unchanged_pass'
      pushUnique(unchangedPass, passSeen, baseTrial.scenarioId)
    } else {
      status = 'unchanged_fail'
      pushUnique(unchangedFail, failSeen, baseTrial.scenarioId)
    }

    entries.push({
      scenarioId: baseTrial.scenarioId,
      repeatIndex: baseTrial.repeatIndex,
      baselineCategory: baseTrial.failureCategory,
      candidateCategory: candTrial.failureCategory,
      baselinePassed: baseTrial.passed,
      candidatePassed: candTrial.passed,
      baselineLucky: baseTrial.metrics.luckyPass,
      candidateLucky: candTrial.metrics.luckyPass,
      newlyLucky,
      status
    })
  }

  const baselineSolveRate = matchedPairs.length > 0 ? baselinePassed / matchedPairs.length : 0
  const candidateSolveRate = matchedPairs.length > 0 ? candidatePassed / matchedPairs.length : 0
  // Subtract counts before division so an exact threshold gain stays eligible.
  const solveRateDelta =
    matchedPairs.length > 0 ? (candidatePassed - baselinePassed) / matchedPairs.length : 0

  const tokens = computePairedRatio(matchedPairs, (trial) =>
    trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.totalTokens : null
  )
  const latency = computePairedRatio(matchedPairs, (trial) => trial.metrics.durationMs)
  const cost = computePairedRatio(matchedPairs, (trial) =>
    trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.estimatedCostUsd : null
  )

  if (comparable && regressedScenarios.length > 0) {
    gateReasons.push(
      `Regressed ${regressedScenarios.length} scenario(s): ${regressedScenarios.join(', ')}`
    )
  }
  if (comparable && verificationLosses.size > 0) {
    gateReasons.push(
      `Verified passes became lucky in the regression suite for ${[...verificationLosses].join(', ')}.`
    )
  }
  const missingEvidence: string[] = []
  for (const [label, resource, limit, minGain] of [
    ['Token', tokens, maxTokenMultiplier, minGainForCostIncrease],
    ['Latency', latency, maxLatencyMultiplier, minGainForLatencyIncrease]
  ] as const) {
    if (!comparable || solveRateDelta >= minGain) continue
    if (resource.ratio === null) {
      missingEvidence.push(
        `${label} ratio requires complete measurements and a positive baseline (${resource.measured}/${matchedPairs.length} pairs measured).`
      )
    } else if (resource.ratio > limit) {
      gateReasons.push(
        `${label} ratio ${resource.ratio.toFixed(2)}x exceeded ${limit.toFixed(2)}x while solve-rate delta (${(solveRateDelta * 100).toFixed(1)} pp) stayed below +${(minGain * 100).toFixed(1)} pp.`
      )
    }
  }
  // A confirmed regression takes precedence over missing resource measurements.
  const outcome =
    comparable && gateReasons.length
      ? 'rejected'
      : !comparable || missingEvidence.length
        ? 'inconclusive'
        : 'accepted'
  gateReasons.push(...missingEvidence)

  const minRepeats = Math.min(base.repeats, next.repeats)
  const selectionOptimism = assessSelectionOptimism({
    scenarioCount: matchedScenarioSet.size,
    minRepeats,
    matchedPairs: matchedPairs.length,
    candidatePassed,
    solveRateDelta,
    candidateCount
  })

  return {
    arm,
    baselineArmId: baseline[arm].armId,
    candidateArmId: candidate[arm].armId,
    baselineModelId,
    candidateModelId,
    scenarioDigestsChecked: Boolean(baseDigests && nextDigests),
    matchedPairs: matchedPairs.length,
    unmatchedBaselineTrials: base.count - matchedPairs.length,
    unmatchedCandidateTrials: next.count - matchedPairs.length,
    fixedScenarios,
    regressedScenarios,
    newlyLuckyScenarios,
    unchangedPass,
    unchangedFail,
    baselineSolveRate: comparable ? baselineSolveRate : null,
    candidateSolveRate: comparable ? candidateSolveRate : null,
    solveRateDelta: comparable ? solveRateDelta : null,
    tokenRatio: comparable ? tokens.ratio : null,
    latencyRatio: comparable ? latency.ratio : null,
    costRatio: comparable ? cost.ratio : null,
    resourceCoverage: { tokens: tokens.measured, latency: latency.measured, cost: cost.measured },
    outcome,
    gatePassed: outcome === 'accepted',
    gateReasons,
    selectionOptimism,
    baselineAttribution: summarizeAttribution(matchedPairs.map(([baseTrial]) => baseTrial)),
    candidateAttribution: summarizeAttribution(matchedPairs.map(([, candTrial]) => candTrial)),
    entries
  }
}

function formatRatio(value: number | null): string {
  return value === null ? 'n/a' : `${value.toFixed(2)}x`
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

function formatSignedPp(delta: number): string {
  const pp = delta * 100
  const prefix = pp > 0 ? '+' : ''
  return `${prefix}${pp.toFixed(1)} pp`
}

/** Renders a concise Markdown regression diff summary suitable for CLI or PR artifacts. */
function formatEvalDiffMarkdown(diff: EvalReportDiff): string {
  const verdict =
    diff.outcome === 'inconclusive' ? 'INCONCLUSIVE' : diff.gatePassed ? 'PASS' : 'FAIL'
  const solveRate =
    diff.baselineSolveRate === null ||
    diff.candidateSolveRate === null ||
    diff.solveRateDelta === null
      ? 'withheld because the reports are incomplete or incompatible. Matched trials are diagnostic only.'
      : `${formatPercent(diff.baselineSolveRate)} -> ${formatPercent(diff.candidateSolveRate)} (${formatSignedPp(diff.solveRateDelta)})`
  const lines: string[] = [
    `# Eval Regression Diff (${diff.arm}: \`${diff.baselineArmId}\` -> \`${diff.candidateArmId}\`)`,
    '',
    `- **Efficiency Gate**: **${verdict}**`,
    `- **Models**: ${diff.baselineModelId} -> ${diff.candidateModelId}`,
    `- **Scenario digests**: ${diff.scenarioDigestsChecked ? 'checked' : 'unavailable in one or both reports'}`,
    `- **Matched Pairs**: ${diff.matchedPairs} (unmatched baseline=${diff.unmatchedBaselineTrials}, candidate=${diff.unmatchedCandidateTrials})`,
    `- **Solve Rate**: ${solveRate}`
  ]
  if (diff.solveRateDelta !== null) {
    lines.push(
      `- **Resource coverage**: tokens=${diff.resourceCoverage.tokens}/${diff.matchedPairs} · latency=${diff.resourceCoverage.latency}/${diff.matchedPairs} · cost=${diff.resourceCoverage.cost}/${diff.matchedPairs}`,
      `- **Resource Ratios**: tokens=${formatRatio(diff.tokenRatio)} · latency=${formatRatio(diff.latencyRatio)} · cost=${formatRatio(diff.costRatio)}`,
      `- **Attribution (S = d * q)**: baseline d=${formatPercent(diff.baselineAttribution.effectiveDeliveryRate)} q=${formatPercent(diff.baselineAttribution.conditionalQuality)} -> candidate d=${formatPercent(diff.candidateAttribution.effectiveDeliveryRate)} q=${formatPercent(diff.candidateAttribution.conditionalQuality)} (action: \`${diff.candidateAttribution.recommendedAction}\`)`,
      `- **Selection Optimism**: ${diff.selectionOptimism.advisory}`
    )
  }

  if (diff.gateReasons.length > 0) {
    lines.push('', '## Gate Failure Reasons', '')
    for (const reason of diff.gateReasons) {
      lines.push(`- ${reason}`)
    }
  }

  lines.push(
    '',
    '## Scenario Transitions',
    '',
    `- **Fixed (${diff.fixedScenarios.length})**: ${diff.fixedScenarios.length > 0 ? diff.fixedScenarios.map((id) => `\`${id}\``).join(', ') : 'none'}`,
    `- **Regressed (${diff.regressedScenarios.length})**: ${diff.regressedScenarios.length > 0 ? diff.regressedScenarios.map((id) => `\`${id}\``).join(', ') : 'none'}`,
    `- **Newly Lucky (${diff.newlyLuckyScenarios.length})**: ${diff.newlyLuckyScenarios.length > 0 ? diff.newlyLuckyScenarios.map((id) => `\`${id}\``).join(', ') : 'none'}`,
    `- **Unchanged Pass (${diff.unchangedPass.length})**: ${diff.unchangedPass.length}`,
    `- **Unchanged Fail (${diff.unchangedFail.length})**: ${diff.unchangedFail.length}`
  )

  if (diff.entries.length > 0) {
    lines.push(
      '',
      '| Scenario | Repeat | Baseline | Candidate | Status |',
      '| --- | ---: | --- | --- | --- |'
    )
    for (const entry of diff.entries) {
      const baseLabel = entry.baselineLucky
        ? `${entry.baselineCategory} (lucky)`
        : entry.baselineCategory
      const candLabel = entry.candidateLucky
        ? `${entry.candidateCategory} (lucky)`
        : entry.candidateCategory
      lines.push(
        `| \`${entry.scenarioId}\` | ${entry.repeatIndex} | ${baseLabel} | ${candLabel} | ${entry.status} |`
      )
    }
  }

  return lines.join('\n')
}

function isMissingFileError(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
}

/**
 * Atomically appends one validated Causal Intervention Graph ledger entry in JSONL format
 * (`O_APPEND` single-line write after creating parent directories).
 */
async function appendCigLedgerEntry(filePath: string, entry: CigLedgerEntry): Promise<void> {
  const validated = CigLedgerEntrySchema.parse(entry)
  await mkdir(dirname(filePath), { recursive: true })
  const line = `${JSON.stringify(validated)}\n`
  await appendFile(filePath, line, { encoding: 'utf8', flag: 'a' })
}

/** Reads and validates all Causal Intervention Graph ledger entries from a JSONL file. */
async function readCigLedger(filePath: string): Promise<CigLedgerEntry[]> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error) {
    if (error instanceof Error && isMissingFileError(error)) return []
    throw error
  }
  const entries: CigLedgerEntry[] = []
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    entries.push(CigLedgerEntrySchema.parse(JSON.parse(trimmed)))
  }
  return entries
}

export type {
  CigLedgerEntry,
  CigLedgerMetricsSummary,
  CigLedgerOutcome,
  EvalAttributionSummary,
  EvalAttributionTier,
  EvalDiffOptions,
  EvalDiffPairStatus,
  EvalDiffTrialEntry,
  EvalRecommendedAction,
  EvalReportDiff,
  EvalSelectionOptimismAssessment
}
export {
  ATTRIBUTION_BY_FAILURE_CATEGORY,
  appendCigLedgerEntry,
  CigLedgerEntrySchema,
  CigLedgerMetricsSummarySchema,
  classifyFailureAttribution,
  compareEvalReports,
  formatEvalDiffMarkdown,
  hasConsistentOutcome,
  readCigLedger,
  summarizeAttribution
}
