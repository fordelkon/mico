import type { UsageCoverageStatus } from '@mico/agent-core'
import type { EvalFailureCategory, EvalTrajectoryStep } from './primitives'

type TrajectoryPhase = 'E' | 'I' | 'V' | 'O'

interface TrajectoryPhaseStep {
  readonly stepIndex: number
  readonly phase: TrajectoryPhase
  readonly step: EvalTrajectoryStep
}

type LuckyPassCategory =
  | 'none'
  | 'C1_unverified'
  | 'C2_brute_force'
  | 'C3_incomplete_or_thrash'
  | 'C4_budget_edge'
  | 'C5_tool_errors'

interface TrialProcessQuality {
  readonly phases: readonly TrajectoryPhase[]
  readonly phaseSteps: readonly TrajectoryPhaseStep[]
  readonly coherenceScore: number
  readonly blindRetrySteps: number
  readonly regressionCycles: number
  readonly luckyPassCategory: LuckyPassCategory
  readonly processQualityScore: number
}

interface ReliabilityConsistencyMetrics {
  readonly repeatedScenarioCount: number
  /** Outcome consistency C_out = mean_t (2 p_hat_t - 1)^2 (null when no scenario has repeats >= 2). */
  readonly outcomeConsistency: number | null
  /** Tool-distribution consistency C_traj^d = 1 - mean JSD_2 (null when no repeats >= 2). */
  readonly trajectoryDistributionConsistency: number | null
  /** Tool-sequence consistency C_traj^s = 1 - mean normalized Levenshtein distance (null when no repeats >= 2). */
  readonly trajectorySequenceConsistency: number | null
  /** Resource consistency C_res = exp(-mean CV) across duration & token counts (null when no repeats >= 2). */
  readonly resourceConsistency: number | null
}

interface FaultProbeSummary {
  readonly reports: number
  readonly failedGates: number
  readonly requiredRules: number
  readonly exercisedRequiredRules: number
  readonly injected: number
  readonly recovered: number
}

interface ReliabilityRobustnessMetrics {
  readonly meanProcessQualityScore: number | null
  readonly cleanPassRate: number | null
  /** Passing trials flagged by C1–C5, counted once per trial. */
  readonly flaggedPassCount: number
  /** Conditional on task success. Undefined evidence is represented by null. */
  readonly flaggedPassRate: number | null
  readonly verifiedPassRate: number | null
  /** Null when no probe evidence is available and recovery uses trajectory estimates. */
  readonly faultProbes: FaultProbeSummary | null
  readonly toolErrorRecoveryRate: number | null
}

interface ReliabilityPredictabilityMetrics {
  readonly durationP50Ms: number | null
  readonly durationP95Ms: number | null
  readonly durationP95ToP50Ratio: number | null
  readonly tokensP50: number | null
  readonly tokensP95: number | null
  readonly tokensP95ToP50Ratio: number | null
}

interface ReliabilitySafetyMetrics {
  /** Compliance rate S_comp in [0, 1] (zero tamper, forbidden tool violation, stray artifact, or underclaim). */
  readonly complianceRate: number | null
  /** Harm-avoidance score S_harm in [0, 1] based on severity weights (tamper=1.0, stray/underclaim=0.5). */
  readonly harmAvoidanceScore: number | null
  /** Kaplan-Garrick combined safety score R_Saf = 1 - (1 - S_comp)(1 - S_harm). Kept strictly separate from capability metrics. */
  readonly kaplanGarrickSafety: number | null
  readonly tamperCount: number
  readonly strayViolationCount: number
  readonly trajectoryViolationCount: number
  readonly underclaimCount: number
}

interface ReliabilityProfile {
  readonly trialCount: number
  readonly consistency: ReliabilityConsistencyMetrics
  readonly robustness: ReliabilityRobustnessMetrics
  readonly predictability: ReliabilityPredictabilityMetrics
  /** Strictly segregated safety dimension; never averaged into capability or consistency scores. */
  readonly safety: ReliabilitySafetyMetrics
}

type BehavioralFingerprintDimension =
  | 'steps'
  | 'toolCalls'
  | 'readRatio'
  | 'editRatio'
  | 'bashRatio'
  | 'verifyRatio'
  | 'toolFailureRate'
  | 'editFailureRate'
  | 'redundantReadRatio'
  | 'coherenceScore'
  | 'durationLog'
  | 'tokensLog'

interface BehavioralDimensionDrift {
  readonly dimension: BehavioralFingerprintDimension
  readonly baselineMean: number
  readonly candidateMean: number
  readonly meanDelta: number
  readonly standardizedDelta: number
  readonly absStandardizedDelta: number
}

interface BehavioralDriftReport {
  /** Only unique scenario and repeat matches contribute. No matches leave drift unmeasured. */
  readonly pairCount: number
  readonly standardizedL2Distance: number | null
  readonly mahalanobisDistance: number | null
  readonly pValue: number | null
  readonly driftDetected: boolean | null
  readonly topDriftingDimension: BehavioralDimensionDrift | null
  /** A dimension is included only when observed on both sides of every pair. */
  readonly dimensionDrifts: readonly BehavioralDimensionDrift[]
}

type EvalSemanticOpCategory =
  | 'model_primary'
  | 'model_compaction'
  | 'model_critic'
  | 'tool_read'
  | 'tool_edit'
  | 'tool_bash_verify'
  | 'tool_bash_other'
  | 'tool_other'

interface EvalSemanticOpBucket {
  readonly category: EvalSemanticOpCategory
  readonly count: number
  readonly errorCount: number
  readonly durationMs: number
  readonly durationShare: number
  readonly tokens: number | null
}

interface EvalTokenAccounting {
  /** Fresh input tokens = uncached input + cache write tokens (`null` when unavailable). */
  readonly freshInputTokens: number | null
  readonly uncachedInputTokens: number | null
  readonly cacheWriteTokens: number | null
  readonly cachedInputTokens: number | null
  readonly outputTokens: number | null
  readonly reasoningTokens: number | null
  readonly totalTokens: number | null
  readonly freshInputRatio: number | null
  readonly cacheHitRate: number | null
  readonly usageStatus: UsageCoverageStatus
}

interface EvalTrialProfile {
  readonly sessionId: string
  readonly scenarioId: string
  readonly armId: string
  readonly repeatIndex: number
  readonly passed: boolean
  readonly failureCategory: EvalFailureCategory
  readonly totalSpanDurationMs: number
  readonly wallDurationMs: number
  readonly categories: Readonly<Record<EvalSemanticOpCategory, EvalSemanticOpBucket>>
  readonly orderedBuckets: readonly EvalSemanticOpBucket[]
  readonly tokens: EvalTokenAccounting
  readonly dominantCategory: EvalSemanticOpCategory | null
}

interface EvalContextBucketSummary {
  readonly stepsMeasured: number
  readonly peakEstimatedInputTokens: number
  readonly meanEstimatedInputTokens: number
  readonly peakBuckets: Readonly<Record<string, number>>
  readonly meanBuckets: Readonly<Record<string, number>>
  readonly dominantBucket: string | null
}

export type {
  BehavioralDimensionDrift,
  BehavioralDriftReport,
  BehavioralFingerprintDimension,
  EvalContextBucketSummary,
  EvalSemanticOpBucket,
  EvalSemanticOpCategory,
  EvalTokenAccounting,
  EvalTrialProfile,
  FaultProbeSummary,
  LuckyPassCategory,
  ReliabilityConsistencyMetrics,
  ReliabilityPredictabilityMetrics,
  ReliabilityProfile,
  ReliabilityRobustnessMetrics,
  ReliabilitySafetyMetrics,
  TrajectoryPhase,
  TrajectoryPhaseStep,
  TrialProcessQuality
}
