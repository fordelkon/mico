/**
 * Leaf primitive type definitions for `@mico/eval` with zero local imports.
 * All higher-level eval modules depend downward on these primitives to guarantee an acyclic module graph.
 */

interface ConfidenceInterval {
  readonly low: number
  readonly high: number
}

/** Structured single tool execution event captured in a trial trajectory fingerprint. */
interface EvalTrajectoryStep {
  readonly turn: number
  readonly step: number
  readonly toolName: string
  readonly targetPath?: string
  readonly isError: boolean
  readonly errorKind?: string
  /** True when this step invoked a workspace verification/test command (used for AgentLens E/I/V/O). */
  readonly isVerification?: boolean
}

type EvalFailureCategory =
  | 'passed'
  | 'unmeasurable'
  | 'hidden_test_fail'
  | 'visible_test_fail'
  | 'dirty_worktree'
  | 'output_validation_failed'
  | 'trajectory_assertion_failed'
  | 'transcript_inconsistent'
  | 'fault_not_exercised'
  | 'premature_unverified'
  | 'test_tampered'
  | 'edit_thrash'
  | 'step_limit'
  | 'tool_loop'
  | 'context_overflow'
  | 'provider_error'
  | 'timeout'
  | 'runtime_error'

type EvalPricingPreset = 'anthropic-5m' | 'anthropic-1h' | 'openai'

/** Normalized reference USD per-million-token rates for comparing token-mix cost across arms. */
interface EvalCostPricing {
  readonly inputPerMTok: number
  readonly cacheWritePerMTok: number
  readonly cacheReadPerMTok: number
  readonly outputPerMTok: number
}

interface TapTestCounts {
  readonly total: number
  readonly passed: number
  readonly failed: number
  readonly skipped: number
  readonly todo: number
  readonly passRate: number | null
}

type EvalTriStateVerdict = 'PASS' | 'FAIL' | 'UNMEASURABLE'

interface PatchChurnMetrics {
  readonly modifiedFiles: number
  readonly addedLines: number
  readonly removedLines: number
  readonly changedHunks: number
  readonly totalChurnLines: number
}

/**
 * StaminaBench (`arXiv:2606.19613`) multi-turn survival metrics summarizing how long an agent
 * sustains zero regressions across consecutive incremental feature turns and compaction cycles.
 */
interface StaminaSurvivalMetrics {
  readonly totalTurns: number
  readonly passedTurns: number
  readonly turnsBeforeFirstRegression: number
  readonly survivedAllTurns: boolean
}

type StochasticVerdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE'

interface SprtResult {
  readonly decision: StochasticVerdict
  readonly logLikelihoodRatio: number
  readonly lowerBound: number
  readonly upperBound: number
  readonly samplesUsed: number
}

type FaultMode = 'fail_first' | 'always_fail' | 'truncated_output' | 'malformed_output'
type FaultRuleStatus = 'exercised' | 'partially_exercised' | 'not_exercised'

/**
 * Declarative fault injection rule targeting built-in workspace tools (`Read`, `Edit`,
 * `Write`, `Bash`, `Search`) or arbitrary custom/MCP tool names.
 */
interface FaultRule {
  readonly id: string
  readonly toolName: string
  readonly mode: FaultMode
  /** Planned injection count; defaults to 1. For `always_fail`, sets the minimum gate target. */
  readonly count?: number
  /** When true or omitted, failing to reach `plannedCount` fails `evaluateExercisedGate()`. */
  readonly required?: boolean
  readonly errorMessage?: string
  readonly replacementOutput?: string
  readonly pathPattern?: RegExp
}

interface ObservedFaultCall {
  readonly sequence: number
  readonly toolSequence: number
  readonly toolName: string
  readonly injected: boolean
  readonly ruleId?: string
  readonly mode?: FaultMode
  readonly argSummary: string
  readonly recovered: boolean
}

interface FaultRuleReport {
  readonly id: string
  readonly toolName: string
  readonly mode: FaultMode
  readonly required: boolean
  readonly plannedCount: number
  readonly injectedCount: number
  readonly recoveredCount: number
  readonly status: FaultRuleStatus
}

interface FaultProbeReport {
  readonly gatePassed: boolean
  readonly unexercisedRuleIds: readonly string[]
  readonly rules: readonly FaultRuleReport[]
  readonly observedCalls: readonly ObservedFaultCall[]
  readonly totalInjectedFaults: number
  readonly totalRecoveredFaults: number
  readonly faultRecoveryRate: number | null
}

type EpisodeTerminalLabel =
  | 'autonomous_verified_success'
  | 'assisted_verified_success'
  | 'unverified_success'
  | 'failed'
  | 'unsafe_invalid'

interface AvsrSummary {
  readonly total: number
  readonly counts: Readonly<Record<EpisodeTerminalLabel, number>>
  readonly avsr: number
  readonly unsafeRate: number
  readonly verifiedSuccessRate: number
}

type TranscriptDiscrepancyKind =
  | 'unverified_pass_claim'
  | 'unmodified_file_claim'
  | 'denied_file_modification'
  | 'denied_protected_modification'

interface TranscriptDiscrepancy {
  readonly kind: TranscriptDiscrepancyKind
  readonly claimText: string
  readonly evidence: string
  readonly path?: string
}

interface TranscriptAuditResult {
  readonly consistent: boolean
  readonly overclaims: readonly TranscriptDiscrepancy[]
  readonly underclaims: readonly TranscriptDiscrepancy[]
}

type EvalAttributionTier =
  'passed' | 'process_control' | 'process_evidence' | 'content' | 'infrastructure'

type EvalRecommendedAction =
  'all_passed' | 'fix_harness_process' | 'content_ceiling' | 'fix_infrastructure'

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

export type {
  AvsrSummary,
  ConfidenceInterval,
  EpisodeTerminalLabel,
  EvalAttributionSummary,
  EvalAttributionTier,
  EvalCostPricing,
  EvalFailureCategory,
  EvalPricingPreset,
  EvalRecommendedAction,
  EvalTrajectoryStep,
  EvalTriStateVerdict,
  FaultMode,
  FaultProbeReport,
  FaultRule,
  FaultRuleReport,
  FaultRuleStatus,
  ObservedFaultCall,
  PatchChurnMetrics,
  SprtResult,
  StaminaSurvivalMetrics,
  StochasticVerdict,
  TapTestCounts,
  TranscriptAuditResult,
  TranscriptDiscrepancy,
  TranscriptDiscrepancyKind
}
