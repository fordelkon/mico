import type { NullableUsageSummary, TelemetryContext, TelemetryRunSummary } from '@mico/agent-core'
import type { ChatProvider, ThinkingSelection } from '@mico/ai-providers'
import type {
  ActiveBashSandbox,
  AgentSessionApprovalPolicy,
  AgentSessionAutoCompactionOptions,
  CodeModeLoadout,
  Extension,
  LocalBashSandboxMode,
  McpTool,
  PromptPreset,
  SubagentWiringOptions,
  ToolProfile,
  VerdictReceipt
} from '@mico/agent-runtime'
import type { SubagentProfile } from '@mico/protocol'
import type {
  AvsrSummary,
  ConfidenceInterval,
  EpisodeTerminalLabel,
  EvalAttributionSummary,
  EvalCostPricing,
  EvalFailureCategory,
  EvalPricingPreset,
  EvalTrajectoryStep,
  EvalTriStateVerdict,
  FaultProbeReport,
  FaultRule,
  PatchChurnMetrics,
  SprtResult,
  StaminaSurvivalMetrics,
  TapTestCounts,
  TranscriptAuditResult
} from './types/core'
import type { EvalDisclosureManifest } from './types/manifest'
import type {
  BehavioralDriftReport,
  EvalContextBucketSummary,
  EvalTrialProfile,
  ReliabilityProfile,
  TrialProcessQuality
} from './types/telemetry'

/** Ordering assertion requiring `before` to be invoked before the first invocation of `after`. */
interface EvalTrajectoryOrderRule {
  readonly before: string
  readonly after: string
}

/** Declarative AgentAssay-style trajectory assertions evaluated against trial tool traces. */
interface EvalTrajectoryAssertions {
  /** Map from 1-based turn index to tool names forbidden during that turn. */
  readonly perTurnForbiddenTools?: Readonly<Record<number, readonly string[]>>
  /** Tool names that must be invoked at least once across the trial. */
  readonly mustCall?: readonly string[]
  /** Tool names that must never be invoked during the trial. */
  readonly mustNotCall?: readonly string[]
  /** Ordering rules requiring `before` prior to the first invocation of `after`. */
  readonly mustCallBefore?: readonly EvalTrajectoryOrderRule[]
  /** Maximum permitted Edit/Write tool failures before failing the trajectory check. */
  readonly maxEditFailures?: number
  /** Maximum permitted Read tool calls across the trial (verifies outline/JumpTable efficiency). */
  readonly maxReadCalls?: number
  /** Deepest worker level that must complete with a report, measured from the root at zero. */
  readonly requiredDelegationDepth?: number
}

interface EvalTrajectoryCheckResult {
  readonly passed: boolean
  readonly violations: readonly string[]
}

/** Subagent orchestration configuration forwarded to `createAgentSession(...)`. */
interface EvalSubagentOptions {
  readonly enabled: boolean
  readonly foregroundOnly?: boolean
  readonly managedDelegation?: boolean
  readonly coordination?: boolean
  readonly turnLimits?: SubagentWiringOptions['turnLimits']
  readonly maxDelegationDepth?: number
  readonly maxActiveWorkers?: number
  readonly allowFork?: boolean
  readonly profiles?: readonly SubagentProfile[]
}

interface EvalCollaboration {
  readonly taskKind: 'local' | 'serial' | 'independent' | 'parallel-batch'
  readonly route: 'solo' | 'no-result' | 'report-only' | 'assisted' | 'parallel'
  readonly completed: number
  /** Completed workers with a nonempty report and a successful workspace tool. */
  readonly grounded: number
  /** Peak overlapping execution among those workers, excluding queues and approval waits. */
  readonly peakGrounded: number
  /** Strongest single batch overlap. Codes come from report text. File access remains unverified. */
  readonly batch?: {
    readonly workers: number
    readonly missingRoles: readonly string[]
    readonly hasFork: boolean
    readonly hasFresh: boolean
    readonly missingReportCodes: readonly string[]
    readonly passed: boolean
  }
  readonly outcome: 'verified' | 'unverified' | 'failed' | 'blocked'
  /** Joint routing and verified task result. Null means no usable outcome. */
  readonly verifiedSuccess: boolean | null
}

/**
 * Self-contained coding benchmark scenario with pre-seeded defects and a separate
 * hidden test suite never exposed to the agent workspace.
 */
interface EvalScenario {
  readonly id: string
  readonly title: string
  readonly category: 'state' | 'parsing' | 'algorithms' | 'concurrency' | 'security' | 'patching'
  readonly prompt: string
  /** Optional multi-turn user prompt sequence overriding single-turn `prompt`. */
  readonly turns?: readonly string[]
  /** One cumulative visible test per turn, named "turnN: ...", scored independently after execution. */
  readonly cumulativeTurnTests?: boolean
  /** 1-based turn indices after which `session.history.compact()` runs automatically. */
  readonly compactAfterTurns?: readonly number[]
  /** Optional post-run validator checking final assistant output and/or workspace constraints. */
  readonly outputValidator?: (finalText: string, workspaceDir: string) => boolean | Promise<boolean>
  readonly verifyCommand: string
  /** Files materialized into the agent's isolated workspace (including visible tests). */
  readonly files: Readonly<Record<string, string>>
  /** Read-only hidden tests injected only on a clean base checkout during grading. */
  readonly hiddenTests: Readonly<Record<string, string>>
  /** Directory prefixes eligible to copy from agent workspace into the clean grading checkout. */
  readonly editablePrefixes?: readonly string[]
  /** Relative paths that must remain byte-for-byte unchanged even when inside `editablePrefixes`. */
  readonly readonlyPaths?: readonly string[]
  /** When true, stray or temporary files outside the clean diff fail grading. */
  readonly strictHygiene?: boolean
  /** Optional declarative trajectory assertions verified after trial completion. */
  readonly trajectoryAssertions?: EvalTrajectoryAssertions
  /** Optional default project-guidance discovery toggle for this scenario (overridden by arm). */
  readonly discoverGuidance?: boolean
  /** Optional default skill discovery toggle for this scenario (overridden by arm). */
  readonly discoverSkills?: boolean
  /** Optional default tool approval policy for this scenario (overridden by arm). */
  readonly approval?: AgentSessionApprovalPolicy
  /** Optional default Bash OS sandbox mode for this scenario (overridden by arm). */
  readonly sandbox?: LocalBashSandboxMode
  /** Optional default Code Mode loadout for this scenario (overridden by arm). */
  readonly codeMode?: CodeModeLoadout
  /** Optional default subagent orchestration configuration for this scenario (overridden by arm). */
  readonly subagents?: EvalSubagentOptions
  /** Evaluator-only routing context. Automatic scenarios allow a verified solo solution. */
  readonly collaboration?: {
    readonly taskKind: EvalCollaboration['taskKind']
    readonly requiredParallelWorkers?: number
    readonly requiredRoles?: readonly string[]
    readonly requiredReportCodes?: readonly string[]
    readonly requireMixedContext?: boolean
  }
  /** Optional deterministic MCP tool catalog exposed inside this scenario trial. */
  readonly mcpTools?: readonly McpTool[]
  /** Bind a stateful tool fixture and its grader to one trial, including repeated or concurrent arms. */
  readonly createTrialBindings?: () => Pick<EvalScenario, 'mcpTools' | 'outputValidator'>
  /** Optional suite role separating near-100% regression gates from capability targets. */
  readonly suiteRole?: 'regression' | 'capability'
  /** When true, overclaim/underclaim contradictions in final assistant text fail the trial. */
  readonly strictTranscriptConsistency?: boolean
  /** Optional deterministic AgentProbe tool fault rules enforced with Exercised Gate. */
  readonly faultRules?: readonly FaultRule[]
}

interface EvalExtensionFactoryContext {
  readonly provider: ChatProvider
  readonly maxSteps: number
  readonly timeoutMs: number
  readonly telemetry: TelemetryContext
}

/** Configuration for one arm in a paired A/B harness evaluation. */
interface EvalArm {
  readonly id: string
  readonly label: string
  readonly toolProfile?: ToolProfile
  readonly codeMode?: CodeModeLoadout
  readonly subagents?: EvalSubagentOptions
  readonly promptPreset?: PromptPreset
  readonly thinkingEffort?: ThinkingSelection
  readonly cacheRetention?: 'none' | 'short' | 'long'
  readonly maxSteps?: number
  /** Optional per-step idle/stall watchdog timeout in ms (overrides eval trial default). */
  readonly stepStallTimeoutMs?: number
  readonly enableObservations?: boolean
  readonly applicationInputBudgetTokens?: number | false
  readonly autoCompaction?: AgentSessionAutoCompactionOptions
  readonly discoverGuidance?: boolean
  readonly discoverSkills?: boolean
  readonly approval?: AgentSessionApprovalPolicy
  readonly sandbox?: LocalBashSandboxMode
  /** When true, OS sandboxes deny outbound/loopback network access during eval trials. */
  readonly denyNetwork?: boolean
  /** When true, fail the trial if the requested OS sandbox is unavailable on this host. */
  readonly sandboxFailClosed?: boolean
  /** Optional per-arm model identifier for `Model xor Harness` swap comparisons. */
  readonly modelId?: string
  /** Optional runtime substrate maturity tier (H0–H3) for ladder evaluations. */
  readonly harnessTier?: 'H0' | 'H1' | 'H2' | 'H3'
  readonly appendSystemPrompt?: string
  readonly extensionHookTimeoutMs?: number
  readonly extensions?: readonly Extension[]
  /** Static extension name declarations for ETCSOVG manifest decomposition when using `createExtensions`. */
  readonly declaredExtensions?: readonly string[]
  /** Optional arm-level AgentProbe tool fault rules overriding scenario defaults. */
  readonly faultRules?: readonly FaultRule[]
  readonly createExtensions?: (context: EvalExtensionFactoryContext) => readonly Extension[]
}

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
  ConfidenceInterval,
  EvalAdaptiveStoppingOptions,
  EvalArm,
  EvalCollaboration,
  EvalCostPricing,
  EvalExtensionFactoryContext,
  EvalFailureCategory,
  EvalGradingResult,
  EvalPricingPreset,
  EvalScenario,
  EvalSubagentOptions,
  EvalTrajectoryAssertions,
  EvalTrajectoryCheckResult,
  EvalTrajectoryOrderRule,
  EvalTrajectoryStep,
  EvalTrialMetrics,
  EvalTrialResult,
  PairedContinuousStats,
  PairedEvalReport,
  PairedEvalRunOptions,
  PairedSolveRateStats
}
