import type { EvalAttributionTier, EvalFailureCategory, EvalTrialResult } from '../contracts'

const FAILURE_CATEGORY_TIERS = {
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

/** Apply the same outcome contract to persisted trials at both read boundaries. */
function hasConsistentOutcome(trial: EvalTrialResult): boolean {
  const { failureCategory, passed, grading, metrics, trajectoryCheck, faultProbeReport } = trial
  if (!Object.hasOwn(FAILURE_CATEGORY_TIERS, failureCategory) || !grading || !metrics) return false
  if (passed !== (failureCategory === 'passed') || (!passed && metrics.luckyPass)) return false
  if (grading.verdict !== undefined && grading.passed !== (grading.verdict === 'PASS')) return false
  if (
    grading.verdict === 'UNMEASURABLE' &&
    FAILURE_CATEGORY_TIERS[failureCategory] !== 'infrastructure'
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

/** Returns a deterministic, collision-free pairing key for `(scenarioId, repeatIndex)`. */
function trialPairKey(scenarioId: string, repeatIndex: number): string {
  return `${encodeURIComponent(scenarioId)}::${repeatIndex}`
}

export { hasConsistentOutcome, trialPairKey }
