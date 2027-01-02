import type {
  EvalAttributionSummary,
  EvalAttributionTier,
  EvalFailureCategory,
  EvalRecommendedAction,
  EvalTrialResult
} from '../contracts'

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

export {
  ATTRIBUTION_BY_FAILURE_CATEGORY,
  classifyFailureAttribution,
  type EvalAttributionSummary,
  type EvalAttributionTier,
  type EvalRecommendedAction,
  summarizeAttribution
}
