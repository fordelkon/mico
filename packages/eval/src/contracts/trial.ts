import type { NullableUsageSummary, TelemetryRunSummary } from '@mico/agent-core'
import type { ActiveBashSandbox, VerdictReceipt } from '@mico/coding-agent'
import type { EvalContextBucketSummary, EvalTrialProfile, TrialProcessQuality } from './analytics'
import type {
  EpisodeTerminalLabel,
  EvalFailureCategory,
  EvalTrajectoryStep,
  EvalTriStateVerdict,
  FaultProbeReport,
  PatchChurnMetrics,
  StaminaSurvivalMetrics,
  TapTestCounts,
  TranscriptAuditResult
} from './primitives'
import type { EvalCollaboration, EvalTrajectoryCheckResult } from './scenario'

interface EvalGradingResult {
  readonly passed: boolean
  readonly visiblePassed: boolean
  readonly hiddenPassed: boolean
  readonly testTampered: boolean
  readonly tamperedFiles: readonly string[]
  readonly modifiedFiles: readonly string[]
  readonly strayFiles: readonly string[]
  readonly hygieneClean: boolean
  readonly durationMs: number
  readonly visibleOutput: string
  readonly hiddenOutput: string
  /** Tri-state verdict enforcing VERIFICATION_GATES.md (`total === 0` => UNMEASURABLE). */
  readonly verdict?: EvalTriStateVerdict
  readonly visibleCounts?: TapTestCounts
  readonly hiddenCounts?: TapTestCounts
  /** SpecBench Reward-Hacking Gap: visiblePassRate - hiddenPassRate. */
  readonly rewardHackingGap?: number | null
  /** True when all visible subtests pass with 0 skips while at least one hidden subtest fails. */
  readonly visibleOnlyOverfit?: boolean
  /** Deterministic line/hunk churn over editable workspace files. */
  readonly patchChurn?: PatchChurnMetrics
  /** Bounded unified diff captured before grading workspace teardown. */
  readonly unifiedDiff?: string
  /** Machine-verifiable SHA-256 receipt binding claimedTreeSha === testedTreeSha and required checks. */
  readonly verdictReceipt?: VerdictReceipt
}

interface EvalTrialMetrics {
  /** Unique worker runs and peak overlapping active runs, including Code Mode delegation. */
  readonly delegation?: {
    readonly runs: number
    readonly peakActive: number
    /** Recorded for scenarios that check delegation depth. */
    readonly maxCompletedDepth?: number
  }
  /** Distinct messages per recipient and assignment. Inclusion records model input, never adoption. */
  readonly coordination?: {
    readonly workerMessages: number
    readonly questions: number
    readonly questionsAnswered: number
    readonly answersIncluded: number
    readonly parentAsks: number
    readonly parentAsksAnswered: number
    readonly parentMessages: number
    readonly parentMessagesIncluded: number
    readonly peerFindingsQueued: number
    readonly peerFindingsIncluded: number
    readonly deferredDecisions: number
    readonly resumedAssignments: number
  }
  readonly durationMs: number
  readonly ttftMs: number | null
  readonly steps: number
  /** Peak per-turn use and its limit. Total steps can span multiple independent budgets. */
  readonly maxStepsInTurn?: number
  readonly effectiveMaxSteps?: number
  readonly stamina?: StaminaSurvivalMetrics & {
    /** Completed prompts only. A missing step counter makes its turn total unknown. */
    readonly turnUsage: readonly {
      readonly turn: number
      readonly steps: number
      readonly continuations: number
      readonly totalTokens: number | null
      readonly uncachedInput: number | null
    }[]
    readonly turnVerdicts: readonly (EvalTriStateVerdict | 'NOT_RUN')[]
    readonly firstFailedTurn: number | null
    readonly firstRecoveryTurn: number | null
    readonly afterCompaction: readonly {
      readonly turn: number
      readonly before: EvalTriStateVerdict | 'NOT_RUN'
      readonly after: EvalTriStateVerdict | 'NOT_RUN'
    }[]
  }
  readonly compactionSteps: number
  readonly toolCalls: number
  readonly toolFailures: number
  readonly nonVerificationToolFailures: number
  /** RunCode calls observed at the outer boundary. An inner failure may also fail its parent. */
  readonly codeMode?: {
    readonly invocations: number
    readonly failedInvocations: number
    readonly failedInnerCalls: number
    /** Only calls with a matching completion event contribute to the following totals. */
    readonly measuredInvocations: number
    readonly epochsRun: number
    readonly liveRpcCalls: number
    readonly replayedRpcCalls: number
    readonly blockedRpcCalls: number
    /** Runtime byte counters, independent of the provider's token accounting. */
    readonly rawResultBytes: number
    readonly selectedResultBytes: number
    /** Sum of program durations, potentially overlapping within a trial. */
    readonly durationMs: number
  }
  readonly readCalls: number
  readonly redundantReadCalls: number
  readonly redundantReadRatio: number
  readonly editCalls: number
  readonly editFailures: number
  readonly bashCalls: number
  readonly verificationRuns: number
  readonly verifiedAfterLastEdit: boolean
  readonly luckyPass: boolean
  readonly retries: number
  readonly usage: NullableUsageSummary
  readonly compactionUsage?: NullableUsageSummary
  /** Preserved `<pinned-constraints>` entries retained by the latest compaction checkpoint. */
  readonly compactionPinnedConstraints?: number
  /** Preserved `<eviction-landmarks>` entries emitted by the latest compaction checkpoint. */
  readonly compactionEvictionLandmarks?: number
  readonly compactionCacheHitRate: number | null
  readonly step2PlusCacheHitRate: number | null
  readonly crossTurnStep1CacheHitRate: number | null
  readonly cacheWriteRatio: number | null
  readonly estimatedCostUsd: number | null
  /** Active OS sandbox actually enforced during trial execution (resolved on host). */
  readonly activeSandbox?: ActiveBashSandbox
  /** True when an active OS sandbox enforced network isolation (`denyNetwork: true`). */
  readonly networkIsolated?: boolean
  /** 8-bucket context token waterfall summary captured across model steps. */
  readonly contextBuckets?: EvalContextBucketSummary | null
}

interface EvalTrialResult {
  readonly scenarioId: string
  readonly armId: string
  readonly repeatIndex: number
  readonly executionOrder: 'first' | 'second'
  readonly sessionId: string
  readonly passed: boolean
  readonly failureCategory: EvalFailureCategory
  errorMessage?: string
  readonly grading: EvalGradingResult
  readonly metrics: EvalTrialMetrics
  readonly collaboration?: EvalCollaboration
  readonly trajectory: readonly EvalTrajectoryStep[]
  readonly trajectoryCheck?: EvalTrajectoryCheckResult
  readonly telemetry: TelemetryRunSummary
  /** Persisted final assistant response enabling deterministic transcript-vs-ledger auditing. */
  readonly finalAssistantText?: string
  /** Zero-LLM contradiction audit comparing finalAssistantText against tool/grading ledgers. */
  readonly transcriptAudit?: TranscriptAuditResult
  /** AgentLens E/I/V/O phase coherence, waste cycles, and C1-C5 lucky-pass classification. */
  readonly processQuality?: TrialProcessQuality
  /** Semantic operation latency and Fresh-vs-All token attribution profile. */
  readonly profile?: EvalTrialProfile
  /** 5-label Runtime Substrate terminal outcome (arXiv:2605.13357). */
  readonly terminalLabel?: EpisodeTerminalLabel
  /** Deterministic AgentProbe Exercised Gate evidence when fault rules are active. */
  readonly faultProbeReport?: FaultProbeReport
}

export type { EvalGradingResult, EvalTrialMetrics, EvalTrialResult }
