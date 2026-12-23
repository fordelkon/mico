import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import * as z from 'zod'
import type { EvalFailureCategory, EvalTrialResult, PairedEvalReport } from './types'

type EvalAttributionTier =
  'passed' | 'process_control' | 'process_evidence' | 'content' | 'infrastructure'

type EvalRecommendedAction =
  'all_passed' | 'fix_harness_process' | 'content_ceiling' | 'fix_infrastructure'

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

interface EvalAttributionSummary {
  readonly totalTrials: number
  readonly evaluableTrials: number
  readonly deliveredTrials: number
  readonly counts: Readonly<Record<EvalAttributionTier, number>>
  readonly rates: Readonly<Record<EvalAttributionTier, number>>
  /** Solve rate over non-infrastructure trials: S = d * q. */
  readonly solveRate: number
  /** Effective delivery rate d: fraction of non-infra trials not lost to process failures. */
  readonly effectiveDeliveryRate: number
  /** Conditional quality q: pass rate among effectively delivered trials (0 when deliveredTrials is 0). */
  readonly conditionalQuality: number
  readonly recommendedAction: EvalRecommendedAction
}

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
  readonly matchedPairs: number
  readonly unmatchedBaselineTrials: number
  readonly unmatchedCandidateTrials: number
  readonly fixedScenarios: readonly string[]
  readonly regressedScenarios: readonly string[]
  readonly newlyLuckyScenarios: readonly string[]
  readonly unchangedPass: readonly string[]
  readonly unchangedFail: readonly string[]
  readonly baselineSolveRate: number
  readonly candidateSolveRate: number
  readonly solveRateDelta: number
  readonly tokenRatio: number | null
  readonly latencyRatio: number | null
  readonly costRatio: number | null
  readonly gatePassed: boolean
  readonly gateReasons: readonly string[]
  readonly selectionOptimism: EvalSelectionOptimismAssessment
  readonly baselineAttribution: EvalAttributionSummary
  readonly candidateAttribution: EvalAttributionSummary
  readonly entries: readonly EvalDiffTrialEntry[]
}

type CigLedgerOutcome = 'accepted' | 'rejected' | 'inconclusive'

interface CigLedgerMetricsSummary {
  readonly solveRateDelta: number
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
  solveRateDelta: z.number().finite(),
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
  if (totalFailures === 0) {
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
): number | null {
  let baselineSum = 0
  let candidateSum = 0
  let validPairs = 0

  for (const [baselineTrial, candidateTrial] of pairs) {
    const baseVal = extract(baselineTrial)
    const candVal = extract(candidateTrial)
    if (baseVal === null || candVal === null) continue
    if (!Number.isFinite(baseVal) || !Number.isFinite(candVal)) continue
    baselineSum += baseVal
    candidateSum += candVal
    validPairs += 1
  }

  if (validPairs === 0 || baselineSum <= 0) return null
  return candidateSum / baselineSum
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

/**
 * Compares a baseline paired eval report against a candidate run on matched
 * `(scenarioId, repeatIndex)` trials, enforces the efficiency gate, and quantifies
 * Selection Optimism noise bounds.
 */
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

  const baselineArmId = arm === 'armA' ? baseline.armA.armId : baseline.armB.armId
  const candidateArmId = arm === 'armA' ? candidate.armA.armId : candidate.armB.armId

  const baselineTrials = baseline.trials.filter((trial) => trial.armId === baselineArmId)
  const candidateTrials = candidate.trials.filter((trial) => trial.armId === candidateArmId)

  const candidateByKey = new Map<string, EvalTrialResult>()
  for (const trial of candidateTrials) {
    candidateByKey.set(`${trial.scenarioId}::${trial.repeatIndex}`, trial)
  }

  const matchedPairs: Array<readonly [EvalTrialResult, EvalTrialResult]> = []
  const matchedKeys = new Set<string>()
  for (const baseTrial of baselineTrials) {
    const key = `${baseTrial.scenarioId}::${baseTrial.repeatIndex}`
    const candTrial = candidateByKey.get(key)
    if (!candTrial) continue
    matchedPairs.push([baseTrial, candTrial])
    matchedKeys.add(key)
  }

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

  const entries: EvalDiffTrialEntry[] = []
  let baselinePassed = 0
  let candidatePassed = 0

  for (const [baseTrial, candTrial] of matchedPairs) {
    matchedScenarioSet.add(baseTrial.scenarioId)
    if (baseTrial.passed) baselinePassed += 1
    if (candTrial.passed) candidatePassed += 1

    const newlyLucky = !baseTrial.metrics.luckyPass && candTrial.metrics.luckyPass
    if (newlyLucky) pushUnique(newlyLuckyScenarios, luckySeen, baseTrial.scenarioId)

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
  const solveRateDelta = candidateSolveRate - baselineSolveRate

  const tokenRatio = computePairedRatio(matchedPairs, (trial) =>
    trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.totalTokens : null
  )
  const latencyRatio = computePairedRatio(matchedPairs, (trial) => trial.metrics.durationMs)
  const costRatio = computePairedRatio(matchedPairs, (trial) => trial.metrics.estimatedCostUsd)

  const gateReasons: string[] = []
  if (regressedScenarios.length > 0) {
    gateReasons.push(
      `Regressed ${regressedScenarios.length} scenario(s): ${regressedScenarios.join(', ')}`
    )
  }
  if (
    tokenRatio !== null &&
    tokenRatio > maxTokenMultiplier &&
    solveRateDelta < minGainForCostIncrease
  ) {
    gateReasons.push(
      `Token ratio ${tokenRatio.toFixed(2)}x exceeded ${maxTokenMultiplier.toFixed(2)}x while solve-rate delta (${(solveRateDelta * 100).toFixed(1)} pp) stayed below +${(minGainForCostIncrease * 100).toFixed(1)} pp.`
    )
  }
  if (
    latencyRatio !== null &&
    latencyRatio > maxLatencyMultiplier &&
    solveRateDelta < minGainForLatencyIncrease
  ) {
    gateReasons.push(
      `Latency ratio ${latencyRatio.toFixed(2)}x exceeded ${maxLatencyMultiplier.toFixed(2)}x while solve-rate delta (${(solveRateDelta * 100).toFixed(1)} pp) stayed below +${(minGainForLatencyIncrease * 100).toFixed(1)} pp.`
    )
  }

  const minRepeats = Math.min(baseline.repeats, candidate.repeats)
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
    baselineArmId,
    candidateArmId,
    matchedPairs: matchedPairs.length,
    unmatchedBaselineTrials: baselineTrials.length - matchedPairs.length,
    unmatchedCandidateTrials: candidateTrials.length - matchedKeys.size,
    fixedScenarios,
    regressedScenarios,
    newlyLuckyScenarios,
    unchangedPass,
    unchangedFail,
    baselineSolveRate,
    candidateSolveRate,
    solveRateDelta,
    tokenRatio,
    latencyRatio,
    costRatio,
    gatePassed: gateReasons.length === 0,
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
  const verdict = diff.gatePassed ? 'PASS' : 'FAIL'
  const lines: string[] = [
    `# Eval Regression Diff (${diff.arm}: \`${diff.baselineArmId}\` -> \`${diff.candidateArmId}\`)`,
    '',
    `- **Efficiency Gate**: **${verdict}**`,
    `- **Matched Pairs**: ${diff.matchedPairs} (unmatched baseline=${diff.unmatchedBaselineTrials}, candidate=${diff.unmatchedCandidateTrials})`,
    `- **Solve Rate**: ${formatPercent(diff.baselineSolveRate)} -> ${formatPercent(diff.candidateSolveRate)} (${formatSignedPp(diff.solveRateDelta)})`,
    `- **Resource Ratios**: tokens=${formatRatio(diff.tokenRatio)} · latency=${formatRatio(diff.latencyRatio)} · cost=${formatRatio(diff.costRatio)}`,
    `- **Attribution (S = d * q)**: baseline d=${formatPercent(diff.baselineAttribution.effectiveDeliveryRate)} q=${formatPercent(diff.baselineAttribution.conditionalQuality)} -> candidate d=${formatPercent(diff.candidateAttribution.effectiveDeliveryRate)} q=${formatPercent(diff.candidateAttribution.conditionalQuality)} (action: \`${diff.candidateAttribution.recommendedAction}\`)`,
    `- **Selection Optimism**: ${diff.selectionOptimism.advisory}`
  ]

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
  readCigLedger,
  summarizeAttribution
}
