import type { ChatProvider } from '@mico/ai-providers'
import type { BehavioralDriftReport, ReliabilityProfile } from './analytics'
import type { EvalDisclosureManifest } from './manifest'
import type {
  AvsrSummary,
  ConfidenceInterval,
  EvalAttributionSummary,
  EvalCostPricing,
  EvalFailureCategory,
  SprtResult
} from './primitives'
import type { EvalArm, EvalScenario } from './scenario'
import type { EvalTrialResult } from './trial'

interface PairedContinuousStats {
  readonly metric: string
  readonly unit: string
  readonly pairCount: number
  readonly armAMean: number | null
  readonly armBMean: number | null
  readonly meanDelta: number | null
  readonly medianDelta: number | null
  readonly hodgesLehmannDelta: number | null
  readonly cohensDz: number | null
  readonly meanDeltaCi95: ConfidenceInterval | null
  readonly medianDeltaCi95: ConfidenceInterval | null
  readonly permutationPValue: number | null
  /** Step-down Holm-Bonferroni FWER-adjusted p-value across reported continuous endpoints. */
  readonly holmAdjustedPValue?: number | null
  /** Step-up Benjamini-Hochberg FDR-adjusted q-value across reported continuous endpoints. */
  readonly bhQValue?: number | null
}

interface PairedSolveRateStats {
  readonly totalPairs: number
  /** Number of independent scenarios contributing >= 1 valid pair (unit of inference). */
  readonly scenarioCount: number
  readonly blockedPairs: number
  readonly blockedScenarioIds: readonly string[]
  readonly armAPasses: number
  readonly armBPasses: number
  readonly armARate: number | null
  readonly armBRate: number | null
  readonly armAWilsonCi95: ConfidenceInterval | null
  readonly armBWilsonCi95: ConfidenceInterval | null
  readonly deltaRate: number | null
  readonly deltaBootstrapCi95: ConfidenceInterval | null
  /** Both arms passed every scored repeat. */
  readonly concordantPass: number
  /** Both arms failed every scored repeat. */
  readonly concordantFail: number
  readonly mixedTies?: number
  /** Arm B passed (or outperformed Arm A at scenario level when repeats >= 2). */
  readonly armBWins: number
  /** Arm A passed (or outperformed Arm B at scenario level when repeats >= 2). */
  readonly armAWins: number
  readonly exactMcNemarPValue: number | null
  readonly solveRatePermutationPValue?: number | null
}

interface ArmAggregateSummary {
  /** All attempts, including blocked pairs and any resumed records. */
  readonly attempts?: {
    readonly count: number
    readonly completeUsageTrials: number
    readonly totalTokens: number | null
    readonly estimatedCostUsd: number | null
    readonly infrastructureFailures: Readonly<Partial<Record<EvalFailureCategory, number>>>
  }
  readonly armId: string
  readonly label: string
  readonly trials: number
  readonly blockedTrials: number
  readonly passed: number
  readonly passRate: number | null
  readonly visiblePassRate: number | null
  readonly hiddenPassRate: number | null
  readonly tamperCount: number
  readonly cleanHygieneRate: number | null
  readonly verifiedAfterEditRate: number | null
  readonly luckyPassCount: number
  readonly luckyPassRate: number | null
  readonly completeUsageTrials: number
  readonly usageCoverageRate: number | null
  readonly meanDurationMs: number | null
  readonly medianDurationMs: number | null
  readonly meanSteps: number | null
  readonly meanToolCalls: number | null
  readonly meanEditFailures: number | null
  readonly meanRedundantReadRatio: number | null
  readonly meanTotalTokens: number | null
  readonly meanUncachedInputTokens: number | null
  readonly meanCachedInputTokens: number | null
  readonly meanCacheWriteTokens: number | null
  readonly meanOutputTokens: number | null
  readonly meanCacheHitRate: number | null
  readonly cohortCacheHitRate: number | null
  readonly cohortStep2PlusCacheHitRate: number | null
  readonly cohortCrossTurnStep1CacheHitRate: number | null
  readonly cohortCompactionCacheHitRate: number | null
  readonly cohortCacheWriteRatio: number | null
  readonly meanEstimatedCostUsd: number | null
  readonly costPerSolvedUsd: number | null
  readonly passAtK?: Readonly<Record<string, number>>
  readonly passHatK?: Readonly<Record<string, number>>
  readonly passKScenarioCounts?: Readonly<Record<string, number>>
  readonly failureBreakdown: Readonly<Record<string, number>>
  /** Mean SpecBench Reward-Hacking Gap across valid trials with measurable visible+hidden counts. */
  readonly meanRewardHackingGap?: number | null
  /** Fraction of valid trials passing all visible tests while failing hidden tests. */
  readonly visibleOnlyOverfitRate?: number | null
  /** Mean edited line churn (added + removed) across valid trials. */
  readonly meanPatchChurnLines?: number | null
  readonly unmeasurableCount?: number
  readonly transcriptInconsistentCount?: number
  /** Process vs Content vs Infrastructure failure attribution and S = d * q decomposition. */
  readonly attribution?: EvalAttributionSummary
  /** 4-dimension reliability panel with strictly segregated Kaplan-Garrick safety metrics. */
  readonly reliabilityProfile?: ReliabilityProfile
  /** 5-label Autonomous Verified Success Rate summary. */
  readonly avsr?: AvsrSummary
}

interface PairedEvalReport {
  /** A stopped run completed the planned sequential test. Incomplete runs are diagnostic only. */
  readonly coverage?: {
    readonly status: 'complete' | 'stopped' | 'incomplete'
    readonly plannedPairs: number
    readonly attemptedPairs: number
    readonly scoredPairs: number
    readonly notRunPairs: number
  }
  readonly mode: 'offline' | 'live'
  readonly protocolLabel: string
  readonly modelId: string
  readonly startedAt: string
  readonly finishedAt: string
  readonly schedule: 'alternating-ab-ba'
  readonly scenarioIds: readonly string[]
  readonly repeats: number
  readonly armA: ArmAggregateSummary
  readonly armB: ArmAggregateSummary
  readonly solveRate: PairedSolveRateStats
  readonly metrics: readonly PairedContinuousStats[]
  readonly trials: readonly EvalTrialResult[]
  /** ETCSOVG 7-layer disclosure manifest and host noise fingerprint. */
  readonly manifest?: EvalDisclosureManifest
  /** Zero-cost AgentAssay 12-dimension behavioral drift comparison (Arm B vs Arm A). */
  readonly behavioralDrift?: BehavioralDriftReport
  /** Optional Wald SPRT adaptive early-stopping verdict over Arm B outcomes. */
  readonly sprtSummary?: SprtResult
  /** Number of completed trials reused from a `--resume` checkpoint file. */
  readonly resumedTrialCount?: number
}

interface EvalAdaptiveStoppingOptions {
  readonly enabled: boolean
  readonly threshold: number
  readonly delta: number
  readonly alpha?: number
  readonly beta?: number
  readonly minRepeats?: number
}

interface PairedEvalRunOptions {
  readonly mode: 'offline' | 'live'
  readonly protocolLabel: string
  readonly modelId: string
  readonly scenarios: readonly EvalScenario[]
  readonly armA: EvalArm
  readonly armB: EvalArm
  readonly createProvider: (context: {
    scenarioId: string
    armId: string
    repeatIndex: number
  }) => ChatProvider
  readonly repeats?: number
  readonly trialTimeoutMs?: number
  readonly maxSteps?: number
  readonly pricing?: EvalCostPricing
  readonly verifyNegativeControls?: boolean
  readonly suiteClass?: 'capability' | 'regression'
  readonly denyNetwork?: boolean
  readonly sandboxFailClosed?: boolean
  /** Optional JSONL checkpoint path enabling resumable runs across process restarts. */
  readonly checkpointPath?: string
  /** Stable identity for provider endpoints and other configuration captured by closures. */
  readonly checkpointContext?: string
  /** Optional directory where per-trial tamper-evident Episode Bundles are written. */
  readonly episodeBundleDir?: string
  /** Optional secret substrings redacted from Episode Bundles. */
  readonly redactSecrets?: readonly string[]
  /** Optional AgentAssay warm-start SPRT early stopping across repeats. */
  readonly adaptiveStopping?: EvalAdaptiveStoppingOptions
  readonly onTrialComplete?: (trial: EvalTrialResult) => void
}

export type {
  ArmAggregateSummary,
  EvalAdaptiveStoppingOptions,
  PairedContinuousStats,
  PairedEvalReport,
  PairedEvalRunOptions,
  PairedSolveRateStats
}
