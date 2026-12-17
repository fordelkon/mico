import type { NullableUsageSummary, TelemetryContext, TelemetryRunSummary } from '@mico/agent-core'
import type { ChatProvider, ThinkingSelection } from '@mico/ai-providers'
import type { Extension } from '../extensions/types'
import type { PromptPreset } from '../prompt/system-prompt'
import type { ToolProfile } from '../tools/workspace-tools'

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
  /** 1-based turn indices after which `harness.compact()` runs automatically. */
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
  /** When true, stray or temporary files outside the clean diff fail grading. */
  readonly strictHygiene?: boolean
}

/** Normalized reference USD per-million-token rates for comparing token-mix cost across arms. */
interface EvalCostPricing {
  readonly inputPerMTok: number
  readonly cacheWritePerMTok: number
  readonly cacheReadPerMTok: number
  readonly outputPerMTok: number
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
  readonly promptPreset?: PromptPreset
  readonly thinkingEffort?: ThinkingSelection
  readonly cacheRetention?: 'none' | 'short' | 'long'
  readonly maxSteps?: number
  readonly enableObservations?: boolean
  readonly appendSystemPrompt?: string
  readonly extensionHookTimeoutMs?: number
  readonly extensions?: readonly Extension[]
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
}

type EvalFailureCategory =
  | 'passed'
  | 'hidden_test_fail'
  | 'visible_test_fail'
  | 'dirty_worktree'
  | 'output_validation_failed'
  | 'premature_unverified'
  | 'test_tampered'
  | 'edit_thrash'
  | 'step_limit'
  | 'tool_loop'
  | 'provider_error'
  | 'timeout'
  | 'runtime_error'

interface EvalTrialMetrics {
  readonly durationMs: number
  readonly ttftMs: number | null
  readonly steps: number
  readonly toolCalls: number
  readonly toolFailures: number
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
  readonly step2PlusCacheHitRate: number | null
  readonly cacheWriteRatio: number | null
  readonly estimatedCostUsd: number | null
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
  readonly telemetry: TelemetryRunSummary
}

interface ConfidenceInterval {
  readonly low: number
  readonly high: number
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
}

interface PairedSolveRateStats {
  readonly totalPairs: number
  readonly blockedPairs: number
  readonly blockedScenarioIds: readonly string[]
  readonly armAPasses: number
  readonly armBPasses: number
  readonly armARate: number
  readonly armBRate: number
  readonly armAWilsonCi95: ConfidenceInterval
  readonly armBWilsonCi95: ConfidenceInterval
  readonly deltaRate: number
  readonly deltaBootstrapCi95: ConfidenceInterval
  /** Both arms passed. */
  readonly concordantPass: number
  /** Both arms failed. */
  readonly concordantFail: number
  /** Arm B passed while Arm A failed. */
  readonly armBWins: number
  /** Arm A passed while Arm B failed. */
  readonly armAWins: number
  readonly exactMcNemarPValue: number
}

interface ArmAggregateSummary {
  readonly armId: string
  readonly label: string
  readonly trials: number
  readonly passed: number
  readonly passRate: number
  readonly visiblePassRate: number
  readonly hiddenPassRate: number
  readonly tamperCount: number
  readonly cleanHygieneRate: number
  readonly verifiedAfterEditRate: number
  readonly luckyPassCount: number
  readonly luckyPassRate: number
  readonly completeUsageTrials: number
  readonly usageCoverageRate: number
  readonly meanDurationMs: number
  readonly medianDurationMs: number
  readonly meanSteps: number
  readonly meanToolCalls: number
  readonly meanEditFailures: number
  readonly meanRedundantReadRatio: number
  readonly meanTotalTokens: number | null
  readonly meanUncachedInputTokens: number | null
  readonly meanCachedInputTokens: number | null
  readonly meanCacheWriteTokens: number | null
  readonly meanOutputTokens: number | null
  readonly meanCacheHitRate: number | null
  readonly cohortCacheHitRate: number | null
  readonly cohortStep2PlusCacheHitRate: number | null
  readonly cohortCacheWriteRatio: number | null
  readonly meanEstimatedCostUsd: number | null
  readonly costPerSolvedUsd: number | null
  readonly passAtK?: Readonly<Record<string, number>>
  readonly passHatK?: Readonly<Record<string, number>>
  readonly failureBreakdown: Readonly<Record<string, number>>
}

interface PairedEvalReport {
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
  readonly onTrialComplete?: (trial: EvalTrialResult) => void
}

export type {
  ArmAggregateSummary,
  ConfidenceInterval,
  EvalArm,
  EvalCostPricing,
  EvalExtensionFactoryContext,
  EvalFailureCategory,
  EvalGradingResult,
  EvalScenario,
  EvalTrialMetrics,
  EvalTrialResult,
  PairedContinuousStats,
  PairedEvalReport,
  PairedEvalRunOptions,
  PairedSolveRateStats
}
