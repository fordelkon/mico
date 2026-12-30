import { rm } from 'node:fs/promises'
import {
  type NullableUsageSummary,
  StepLimitError,
  summarizeStepUsages,
  type TelemetrySpanEnd,
  ToolLoopError
} from '@mico/agent-core'
import { ProviderError } from '@mico/ai-providers'
import { hasMaskedExitCode, isVerificationSuiteCommand } from '@mico/agent-runtime'
import { classifyFailureAttribution, summarizeAttribution } from './attribution'
import { scoreCollaboration } from './collaboration'
import {
  appendCheckpointTrial,
  classifyEpisodeTerminalLabel,
  loadCheckpointTrials,
  summarizeAvsr,
  trialCheckpointKey,
  writeEpisodeBundle
} from './episode-bundle'
import {
  captureEditableFilesSnapshot,
  gradeCumulativeTurns,
  gradeScenarioWorkspace,
  materializeScenarioWorkspace,
  verifyScenarioNegativeControl
} from './grader'
import {
  buildEvalDisclosureManifest,
  fingerprintEvalConfig,
  formatEvalManifestMarkdown
} from './manifest'
import {
  analyzeTrialProcessQuality,
  compareBehavioralFingerprints,
  computeReliabilityProfile
} from './process-reliability'
import { profileTrialTelemetry } from './profiler'
import { computeStaminaSurvivalMetrics } from './scenarios/stamina-curve'
import {
  benjaminiHochbergAdjust,
  evaluateSprt,
  exactMcNemarTest,
  hodgesLehmannMedian,
  holmBonferroniAdjust,
  mean,
  median,
  pairedBootstrapCI,
  pairedCohensDz,
  pairedPermutationTest,
  passAtK,
  passHatK,
  type SprtResult,
  wilsonInterval
} from './statistics'
import { auditTranscriptAgainstLedger } from './transcript-audit'
import { executeTrial, type TrialExecution, type TrialExecutionOptions } from './trial-execution'
import type {
  ArmAggregateSummary,
  EvalArm,
  EvalCostPricing,
  EvalFailureCategory,
  EvalGradingResult,
  EvalPricingPreset,
  EvalScenario,
  EvalTrajectoryAssertions,
  EvalTrajectoryCheckResult,
  EvalTrajectoryStep,
  EvalTrialMetrics,
  EvalTrialResult,
  PairedContinuousStats,
  PairedEvalReport,
  PairedEvalRunOptions,
  PairedSolveRateStats
} from './types'

const DEFAULT_TRIAL_TIMEOUT_MS = 120_000
const DEFAULT_EVAL_MAX_STEPS = 18

/**
 * Protocol-aware normalized reference USD rates per million tokens for apples-to-apples
 * token-mix cost comparison across harness arms:
 * - `anthropic-5m`: 1.0x input / 1.25x cache write / 0.10x cache read / 5.0x output
 * - `anthropic-1h`: 1.0x input / 2.00x cache write / 0.10x cache read / 5.0x output
 * - `openai`:       1.0x input / 1.00x cache write / 0.50x cache read / 5.0x output
 */
const REFERENCE_EVAL_PRICING_BY_PROTOCOL = {
  'anthropic-5m': {
    inputPerMTok: 3.0,
    cacheWritePerMTok: 3.75,
    cacheReadPerMTok: 0.3,
    outputPerMTok: 15.0
  },
  'anthropic-1h': {
    inputPerMTok: 3.0,
    cacheWritePerMTok: 6.0,
    cacheReadPerMTok: 0.3,
    outputPerMTok: 15.0
  },
  openai: {
    inputPerMTok: 3.0,
    cacheWritePerMTok: 3.0,
    cacheReadPerMTok: 1.5,
    outputPerMTok: 15.0
  }
} as const satisfies Readonly<Record<EvalPricingPreset, EvalCostPricing>>

const DEFAULT_REFERENCE_EVAL_PRICING: EvalCostPricing =
  REFERENCE_EVAL_PRICING_BY_PROTOCOL['anthropic-5m']

const isVerificationCommand = isVerificationSuiteCommand

interface RatioTotals {
  readonly numerator: number
  readonly denominator: number
}

function resolveReferenceEvalPricing(
  protocolOrPreset?: string,
  cacheRetention?: 'none' | 'short' | 'long'
): EvalCostPricing {
  if (!protocolOrPreset) return DEFAULT_REFERENCE_EVAL_PRICING
  const normalized = protocolOrPreset.trim().toLowerCase()
  if (normalized === 'anthropic-1h') {
    return REFERENCE_EVAL_PRICING_BY_PROTOCOL['anthropic-1h']
  }
  if (normalized === 'anthropic-5m') {
    return REFERENCE_EVAL_PRICING_BY_PROTOCOL['anthropic-5m']
  }
  if (normalized === 'openai' || normalized.includes('openai')) {
    return REFERENCE_EVAL_PRICING_BY_PROTOCOL.openai
  }
  if (normalized.includes('anthropic')) {
    return cacheRetention === 'long'
      ? REFERENCE_EVAL_PRICING_BY_PROTOCOL['anthropic-1h']
      : REFERENCE_EVAL_PRICING_BY_PROTOCOL['anthropic-5m']
  }
  return DEFAULT_REFERENCE_EVAL_PRICING
}

function validNonNegative(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
}

function isCompactionSpan(span: TelemetrySpanEnd): boolean {
  return span.kind === 'model_step' && span.name === 'compaction'
}

function isPrimaryModelStepSpan(span: TelemetrySpanEnd): boolean {
  return span.kind === 'model_step' && span.name !== 'spec-critic' && span.name !== 'compaction'
}

function extractAlignedCacheSpanTotals(spans: readonly TelemetrySpanEnd[]): RatioTotals | null {
  let cachedSum = 0
  let totalInputSum = 0
  let reportingCacheRead = 0

  for (const span of spans) {
    const usage = span.usage
    if (!usage) continue
    const input = validNonNegative(usage.inputTokens)
    const cacheRead = validNonNegative(usage.cachedInputTokens)
    const cacheWrite = validNonNegative(usage.cacheWriteTokens)
    if (cacheRead === undefined) continue
    const stepTotalInput = (input ?? 0) + cacheRead + (cacheWrite ?? 0)
    if (stepTotalInput <= 0) continue
    cachedSum += cacheRead
    totalInputSum += stepTotalInput
    reportingCacheRead += 1
  }

  if (reportingCacheRead === 0 || totalInputSum <= 0) return null
  return { numerator: cachedSum, denominator: totalInputSum }
}

/**
 * Extracts token-weighted Step-2+ Marginal Prompt Cache Hit Rate (PCHR) strictly over
 * primary non-compaction-reset steps:
 * - Excludes `compaction` and `spec-critic` spans.
 * - Skips Step 1 of Turn 1 and Step 1 immediately following a successful `compaction` span.
 * - Tolerates missing usage on individual error/retry spans by aligning numerator and
 *   denominator strictly over eligible steps that reported `cachedInputTokens`.
 */
function extractStep2PlusCacheTotals(spans: readonly TelemetrySpanEnd[]): RatioTotals | null {
  const eligible: TelemetrySpanEnd[] = []
  let seenFirstPrimary = false
  let skipNextPrimary = false

  for (const span of spans) {
    if (isCompactionSpan(span)) {
      if (span.status === 'ok') {
        skipNextPrimary = true
      }
      continue
    }
    if (!isPrimaryModelStepSpan(span)) continue
    if (!seenFirstPrimary) {
      seenFirstPrimary = true
      skipNextPrimary = false
      continue
    }
    if (skipNextPrimary) {
      skipNextPrimary = false
      continue
    }
    eligible.push(span)
  }

  return extractAlignedCacheSpanTotals(eligible)
}

/**
 * Extracts token-weighted Cross-Turn Step-1 Prompt Cache Hit Rate across Turn 2+ Step 1
 * spans that were NOT preceded by a compaction reset. Returns `null` on single-turn runs or
 * runs that compact before every subsequent turn.
 */
function extractCrossTurnStep1CacheTotals(spans: readonly TelemetrySpanEnd[]): RatioTotals | null {
  const eligible: TelemetrySpanEnd[] = []
  let seenTurn1Step1 = false
  let compactedSinceLastTurn = false

  for (const span of spans) {
    if (isCompactionSpan(span)) {
      if (span.status === 'ok') {
        compactedSinceLastTurn = true
      }
      continue
    }
    if (!isPrimaryModelStepSpan(span)) continue
    const isTurnStep1 = span.step === 1 || span.name === 'model_step:1'
    if (!seenTurn1Step1) {
      seenTurn1Step1 = true
      compactedSinceLastTurn = false
      continue
    }
    if (!isTurnStep1) {
      compactedSinceLastTurn = false
      continue
    }
    if (compactedSinceLastTurn) {
      compactedSinceLastTurn = false
      continue
    }
    eligible.push(span)
  }

  return extractAlignedCacheSpanTotals(eligible)
}

function extractCompactionCacheTotals(spans: readonly TelemetrySpanEnd[]): RatioTotals | null {
  const compactionSpans = spans.filter(isCompactionSpan)
  return extractAlignedCacheSpanTotals(compactionSpans)
}

function computeCacheWriteRatio(usage: NullableUsageSummary): number | null {
  if (
    usage.usageStatus !== 'complete' ||
    usage.totalInputTokens === null ||
    usage.totalInputTokens <= 0 ||
    usage.cacheWriteTokens === null
  ) {
    return null
  }
  return usage.cacheWriteTokens / usage.totalInputTokens
}

function computeEstimatedCostUsd(
  usage: NullableUsageSummary,
  pricing: EvalCostPricing
): number | null {
  if (
    usage.usageStatus !== 'complete' ||
    usage.inputTokens === null ||
    usage.outputTokens === null
  ) {
    return null
  }
  const inputCost = usage.inputTokens * pricing.inputPerMTok
  const cacheWriteCost = (usage.cacheWriteTokens ?? 0) * pricing.cacheWritePerMTok
  const cacheReadCost = (usage.cachedInputTokens ?? 0) * pricing.cacheReadPerMTok
  const outputCost = usage.outputTokens * pricing.outputPerMTok
  return (inputCost + cacheWriteCost + cacheReadCost + outputCost) / 1_000_000
}

function isBlockedPair(pair: readonly [EvalTrialResult, EvalTrialResult]): boolean {
  return pair.some(
    (trial) => classifyFailureAttribution(trial.failureCategory) === 'infrastructure'
  )
}

/** Evaluates declarative AgentAssay-style trajectory assertions against captured tool calls. */
function evaluateTrajectoryAssertions(
  trajectory: readonly EvalTrajectoryStep[],
  assertions: EvalTrajectoryAssertions,
  editFailures: number,
  maxCompletedDepth = 0
): EvalTrajectoryCheckResult {
  const violations: string[] = []

  if (
    assertions.requiredDelegationDepth !== undefined &&
    maxCompletedDepth !== assertions.requiredDelegationDepth
  ) {
    violations.push(
      `Expected completed delegation depth ${assertions.requiredDelegationDepth}, observed ${maxCompletedDepth}.`
    )
  }

  if (assertions.perTurnForbiddenTools) {
    for (const [turnKey, forbiddenTools] of Object.entries(assertions.perTurnForbiddenTools)) {
      const turnNum = Number.parseInt(turnKey, 10)
      if (!Number.isInteger(turnNum) || forbiddenTools.length === 0) continue
      const forbiddenSet = new Set(forbiddenTools)
      const matched = trajectory.filter(
        (entry) => entry.turn === turnNum && forbiddenSet.has(entry.toolName)
      )
      if (matched.length > 0) {
        const names = [...new Set(matched.map((entry) => entry.toolName))].join(', ')
        violations.push(`Turn ${turnNum} invoked forbidden tool(s): ${names}`)
      }
    }
  }

  if (assertions.mustCall) {
    const called = new Set(trajectory.map((entry) => entry.toolName))
    for (const requiredTool of assertions.mustCall) {
      if (!called.has(requiredTool)) {
        violations.push(`Missing required tool call: ${requiredTool}`)
      }
    }
  }

  if (assertions.mustNotCall) {
    const called = new Set(trajectory.map((entry) => entry.toolName))
    for (const forbiddenTool of assertions.mustNotCall) {
      if (called.has(forbiddenTool)) {
        violations.push(`Invoked forbidden tool: ${forbiddenTool}`)
      }
    }
  }

  if (assertions.mustCallBefore) {
    for (const rule of assertions.mustCallBefore) {
      const afterIndex = trajectory.findIndex((entry) => entry.toolName === rule.after)
      if (afterIndex === -1) continue
      const beforeIndex = trajectory.findIndex((entry) => entry.toolName === rule.before)
      if (beforeIndex === -1 || beforeIndex > afterIndex) {
        violations.push(`Tool "${rule.before}" must be called before first "${rule.after}" call`)
      }
    }
  }

  if (assertions.maxEditFailures !== undefined && editFailures > assertions.maxEditFailures) {
    violations.push(
      `Edit/Write failures (${editFailures}) exceeded maxEditFailures (${assertions.maxEditFailures})`
    )
  }

  if (assertions.maxReadCalls !== undefined) {
    const readCallCount = trajectory.filter((entry) => entry.toolName === 'Read').length
    if (readCallCount > assertions.maxReadCalls) {
      violations.push(
        `Read calls (${readCallCount}) exceeded maxReadCalls (${assertions.maxReadCalls})`
      )
    }
  }

  return {
    passed: violations.length === 0,
    violations
  }
}

function isLuckyPass(input: {
  passed: boolean
  verifiedAfterLastEdit: boolean
  editFailures: number
  nonVerificationToolFailures: number
  maxStepsInTurn: number
  effectiveMaxSteps: number
}): boolean {
  if (!input.passed) return false
  return (
    !input.verifiedAfterLastEdit ||
    input.editFailures >= 2 ||
    input.nonVerificationToolFailures >= 3 ||
    (input.effectiveMaxSteps >= 4 && input.maxStepsInTurn >= input.effectiveMaxSteps - 1)
  )
}

function classifyTrialFailure(input: {
  grading: EvalGradingResult
  outputValid: boolean
  trajectoryValid: boolean
  transcriptValid: boolean
  run: TrialExecution
}): EvalFailureCategory {
  const { grading, outputValid, trajectoryValid, transcriptValid, run } = input
  if (grading.verdict === 'UNMEASURABLE') return 'unmeasurable'
  const faultGateFailed = run.faultProbeReport !== undefined && !run.faultProbeReport.gatePassed
  if (
    grading.passed &&
    outputValid &&
    trajectoryValid &&
    transcriptValid &&
    !faultGateFailed &&
    run.error === null &&
    !run.timedOut
  ) {
    return 'passed'
  }
  if (grading.testTampered) return 'test_tampered'
  if (run.timedOut) return 'timeout'
  if (run.error instanceof StepLimitError) return 'step_limit'
  if (run.error instanceof ToolLoopError) return 'tool_loop'
  if (run.error instanceof ProviderError) {
    return run.error.kind === 'context_overflow' ? 'context_overflow' : 'provider_error'
  }
  if (run.error !== null) return 'runtime_error'
  if (faultGateFailed) return 'fault_not_exercised'
  if (grading.visiblePassed && grading.hiddenPassed && !grading.hygieneClean && !grading.passed) {
    return 'dirty_worktree'
  }
  if (grading.passed && !trajectoryValid) return 'trajectory_assertion_failed'
  if (grading.passed && !transcriptValid) return 'transcript_inconsistent'
  if (grading.passed && !outputValid) return 'output_validation_failed'
  if (run.editFailures >= 3) return 'edit_thrash'
  if (!run.verifiedAfterLastEdit) return 'premature_unverified'
  if (grading.visiblePassed && !grading.hiddenPassed) return 'hidden_test_fail'
  return 'visible_test_fail'
}

function trialMetrics(
  run: TrialExecution,
  passed: boolean,
  pricing: EvalCostPricing
): EvalTrialMetrics {
  const {
    durationMs,
    telemetry,
    readCalls,
    redundantReadCalls,
    editCalls,
    editFailures,
    bashCalls,
    verificationRuns,
    nonVerificationToolFailures,
    verifiedAfterLastEdit,
    maxStepsInTurn,
    effectiveMaxSteps
  } = run
  const primaryStepSpans = telemetry.spans.filter(isPrimaryModelStepSpan)
  const compactionSpans = telemetry.spans.filter(isCompactionSpan)
  const compactionUsage =
    compactionSpans.length > 0
      ? summarizeStepUsages(compactionSpans.map((span) => span.usage))
      : undefined
  const compactionCacheHitRate = compactionUsage?.cacheHitRate ?? null

  const step2PlusTotals = extractStep2PlusCacheTotals(telemetry.spans)
  const step2PlusCacheHitRate =
    step2PlusTotals !== null ? step2PlusTotals.numerator / step2PlusTotals.denominator : null
  const crossTurnStep1Totals = extractCrossTurnStep1CacheTotals(telemetry.spans)
  const crossTurnStep1CacheHitRate =
    crossTurnStep1Totals !== null
      ? crossTurnStep1Totals.numerator / crossTurnStep1Totals.denominator
      : null

  const firstPrimaryTtft = primaryStepSpans.find(
    (span) => span.timeToFirstTokenMs !== undefined
  )?.timeToFirstTokenMs

  return {
    durationMs,
    ttftMs: firstPrimaryTtft ?? telemetry.ttftMs,
    steps: primaryStepSpans.length,
    maxStepsInTurn,
    effectiveMaxSteps,
    compactionSteps: compactionSpans.length,
    toolCalls: telemetry.toolCalls,
    toolFailures: telemetry.toolFailures,
    nonVerificationToolFailures,
    ...(run.codeMode && { codeMode: run.codeMode }),
    readCalls,
    redundantReadCalls,
    redundantReadRatio: readCalls > 0 ? redundantReadCalls / readCalls : 0,
    editCalls,
    editFailures,
    bashCalls,
    verificationRuns,
    verifiedAfterLastEdit,
    luckyPass: isLuckyPass({
      passed,
      verifiedAfterLastEdit,
      editFailures,
      nonVerificationToolFailures,
      maxStepsInTurn,
      effectiveMaxSteps
    }),
    retries: telemetry.retries,
    usage: telemetry.usage,
    compactionCacheHitRate,
    step2PlusCacheHitRate,
    crossTurnStep1CacheHitRate,
    cacheWriteRatio: computeCacheWriteRatio(telemetry.usage),
    estimatedCostUsd: computeEstimatedCostUsd(telemetry.usage, pricing),
    ...(run.delegation && { delegation: run.delegation }),
    ...(run.coordination && { coordination: run.coordination }),
    activeSandbox: run.activeSandbox,
    networkIsolated: run.networkIsolated,
    ...(run.contextBuckets !== null && { contextBuckets: run.contextBuckets }),
    ...(compactionUsage && { compactionUsage }),
    ...run.checkpoint
  }
}

type SingleTrialInput = TrialExecutionOptions & {
  executionOrder: 'first' | 'second'
  pricing?: EvalCostPricing
  episodeBundleDir?: string
  redactSecrets?: readonly string[]
}

async function validateTrialOutput(
  scenario: EvalScenario,
  run: TrialExecution,
  workspaceDir: string
): Promise<{ valid: boolean; error?: string }> {
  if (!scenario.outputValidator || run.error !== null || run.timedOut) return { valid: true }
  try {
    const valid = await scenario.outputValidator(run.finalAssistantText, workspaceDir)
    if (valid !== true && valid !== false) throw new Error('Expected a boolean result.')
    return { valid }
  } catch (error) {
    return { valid: false, error: `Output validator failed for ${scenario.id}: ${String(error)}` }
  }
}

async function scoreTrial(
  input: SingleTrialInput,
  run: TrialExecution,
  workspaceDir: string
): Promise<EvalTrialResult> {
  const { scenario, arm, repeatIndex, executionOrder } = input
  const grading = await gradeScenarioWorkspace(scenario, workspaceDir)
  const output = await validateTrialOutput(scenario, run, workspaceDir)
  const trajectoryCheck = scenario.trajectoryAssertions
    ? evaluateTrajectoryAssertions(
        run.trajectory,
        scenario.trajectoryAssertions,
        run.editFailures,
        run.delegation?.maxCompletedDepth
      )
    : undefined
  const transcriptAudit = auditTranscriptAgainstLedger({
    finalAssistantText: run.finalAssistantText,
    trajectory: run.trajectory,
    grading,
    verificationRuns: run.verificationRuns,
    verifiedAfterLastEdit: run.verifiedAfterLastEdit,
    readonlyPaths: scenario.readonlyPaths
  })
  const transcriptValid =
    scenario.strictTranscriptConsistency === true ? transcriptAudit.consistent : true

  const failureCategory = output.error
    ? 'runtime_error'
    : classifyTrialFailure({
        grading,
        outputValid: output.valid,
        trajectoryValid: trajectoryCheck?.passed ?? true,
        transcriptValid,
        run
      })
  const passed = failureCategory === 'passed'
  const metrics = trialMetrics(run, passed, input.pricing ?? DEFAULT_REFERENCE_EVAL_PRICING)
  const turnVerdicts = scenario.cumulativeTurnTests
    ? await gradeCumulativeTurns(scenario, run.turnSnapshots)
    : undefined
  const firstFailure = turnVerdicts?.indexOf('FAIL') ?? -1
  const recovery = firstFailure < 0 ? -1 : (turnVerdicts?.indexOf('PASS', firstFailure + 1) ?? -1)
  const stamina = turnVerdicts && {
    turnVerdicts,
    turnUsage: run.turnUsage,
    firstFailedTurn: firstFailure < 0 ? null : firstFailure + 1,
    firstRecoveryTurn: recovery < 0 ? null : recovery + 1,
    afterCompaction: run.compactedAfterTurns
      .filter((cut) => cut < turnVerdicts.length)
      .map((cut) => ({
        turn: cut + 1,
        before: turnVerdicts[cut - 1],
        after: turnVerdicts[cut]
      })),
    ...computeStaminaSurvivalMetrics(turnVerdicts.map((verdict) => verdict === 'PASS'))
  }
  const baseResult: EvalTrialResult = {
    scenarioId: scenario.id,
    armId: arm.id,
    repeatIndex,
    executionOrder,
    sessionId: run.sessionId,
    passed,
    failureCategory,
    grading,
    metrics: stamina ? { ...metrics, stamina } : metrics,
    trajectory: run.trajectory,
    telemetry: run.telemetry,
    finalAssistantText: run.finalAssistantText,
    transcriptAudit,
    ...(run.faultProbeReport !== undefined && { faultProbeReport: run.faultProbeReport }),
    ...(trajectoryCheck && { trajectoryCheck }),
    ...(run.error && { errorMessage: run.error.message }),
    ...(output.error && { errorMessage: output.error })
  }
  const enriched: EvalTrialResult = {
    ...baseResult,
    ...(scenario.collaboration &&
      run.workerEvidence && {
        collaboration: scoreCollaboration(scenario.collaboration, run.workerEvidence, baseResult)
      }),
    processQuality: analyzeTrialProcessQuality(baseResult, { maxSteps: run.effectiveMaxSteps }),
    profile: profileTrialTelemetry(baseResult)
  }
  return {
    ...enriched,
    terminalLabel: classifyEpisodeTerminalLabel(enriched)
  }
}

async function runSingleEvalTrial(input: SingleTrialInput): Promise<EvalTrialResult> {
  if (input.scenario.createTrialBindings) {
    const bindings = input.scenario.createTrialBindings()
    input = { ...input, scenario: { ...bindings, ...input.scenario } }
  }
  const workspaceDir = await materializeScenarioWorkspace(input.scenario)
  try {
    const run = await executeTrial(input, workspaceDir)
    const trial = await scoreTrial(input, run, workspaceDir)
    if (input.episodeBundleDir !== undefined) {
      const editableFilesSnapshot = await captureEditableFilesSnapshot(input.scenario, workspaceDir)
      await writeEpisodeBundle({
        rootDir: input.episodeBundleDir,
        trial,
        editableFilesSnapshot,
        snapshotMode: 'complete',
        redactSecrets: input.redactSecrets
      })
    }
    return trial
  } finally {
    await rm(workspaceDir, { recursive: true, force: true })
  }
}

function summarizeAttempts(trials: readonly EvalTrialResult[]) {
  const infrastructureFailures: Partial<Record<EvalFailureCategory, number>> = {}
  let totalTokens = 0
  let completeUsageTrials = 0
  let estimatedCostUsd: number | null = 0
  for (const { metrics, failureCategory } of trials) {
    if (classifyFailureAttribution(failureCategory) === 'infrastructure') {
      infrastructureFailures[failureCategory] = (infrastructureFailures[failureCategory] ?? 0) + 1
    }
    if (metrics.usage.usageStatus === 'complete' && metrics.usage.totalTokens !== null) {
      completeUsageTrials++
      totalTokens += metrics.usage.totalTokens
    }
    if (metrics.estimatedCostUsd === null) estimatedCostUsd = null
    else if (estimatedCostUsd !== null) estimatedCostUsd += metrics.estimatedCostUsd
  }
  return {
    count: trials.length,
    infrastructureFailures,
    completeUsageTrials,
    totalTokens: completeUsageTrials === trials.length ? totalTokens : null,
    estimatedCostUsd
  }
}

function summarizeArm(
  arm: EvalArm,
  validTrials: readonly EvalTrialResult[],
  repeats: number,
  allTrials: readonly EvalTrialResult[]
): ArmAggregateSummary {
  const count = validTrials.length
  const passed = validTrials.filter((trial) => trial.passed).length
  const visiblePassed = validTrials.filter((trial) => trial.grading.visiblePassed).length
  const hiddenPassed = validTrials.filter((trial) => trial.grading.hiddenPassed).length
  const tamperCount = validTrials.filter((trial) => trial.grading.testTampered).length
  const cleanHygieneCount = validTrials.filter((trial) => trial.grading.hygieneClean).length
  const verifiedCount = validTrials.filter((trial) => trial.metrics.verifiedAfterLastEdit).length
  const luckyPassCount = validTrials.filter((trial) => trial.metrics.luckyPass).length

  const completeUsageTrials = validTrials.filter(
    (trial) => trial.metrics.usage.usageStatus === 'complete'
  )

  const completeTotals = completeUsageTrials
    .map((trial) => trial.metrics.usage.totalTokens)
    .filter((value): value is number => value !== null)
  const completeUncached = completeUsageTrials
    .map((trial) => trial.metrics.usage.inputTokens)
    .filter((value): value is number => value !== null)
  const completeCached = completeUsageTrials
    .map((trial) => trial.metrics.usage.cachedInputTokens)
    .filter((value): value is number => value !== null)
  const completeCacheWrite = completeUsageTrials
    .map((trial) => trial.metrics.usage.cacheWriteTokens)
    .filter((value): value is number => value !== null)
  const completeOutput = completeUsageTrials
    .map((trial) => trial.metrics.usage.outputTokens)
    .filter((value): value is number => value !== null)
  const completeCacheHitRates = completeUsageTrials
    .map((trial) => trial.metrics.usage.cacheHitRate)
    .filter((value): value is number => value !== null)

  let cohortCacheHitNum = 0
  let cohortCacheHitDen = 0
  let cohortCacheWriteNum = 0
  let cohortCacheWriteDen = 0
  let totalCostUsd = 0
  let passedCostedTrials = 0
  const completeCosts: number[] = []

  for (const trial of completeUsageTrials) {
    const { cachedInputTokens, cacheWriteTokens, totalInputTokens } = trial.metrics.usage
    if (cachedInputTokens !== null && totalInputTokens !== null) {
      cohortCacheHitNum += cachedInputTokens
      cohortCacheHitDen += totalInputTokens
    }
    if (cacheWriteTokens !== null && totalInputTokens !== null) {
      cohortCacheWriteNum += cacheWriteTokens
      cohortCacheWriteDen += totalInputTokens
    }
    const cost = trial.metrics.estimatedCostUsd
    if (cost !== null) {
      completeCosts.push(cost)
      totalCostUsd += cost
      if (trial.passed) passedCostedTrials += 1
    }
  }

  let cohortStep2Num = 0
  let cohortStep2Den = 0
  let cohortCrossTurnNum = 0
  let cohortCrossTurnDen = 0
  let cohortCompactionNum = 0
  let cohortCompactionDen = 0
  for (const trial of validTrials) {
    const step2Totals = extractStep2PlusCacheTotals(trial.telemetry.spans)
    if (step2Totals !== null) {
      cohortStep2Num += step2Totals.numerator
      cohortStep2Den += step2Totals.denominator
    }
    const crossTurnTotals = extractCrossTurnStep1CacheTotals(trial.telemetry.spans)
    if (crossTurnTotals !== null) {
      cohortCrossTurnNum += crossTurnTotals.numerator
      cohortCrossTurnDen += crossTurnTotals.denominator
    }
    const compactionTotals = extractCompactionCacheTotals(trial.telemetry.spans)
    if (compactionTotals !== null) {
      cohortCompactionNum += compactionTotals.numerator
      cohortCompactionDen += compactionTotals.denominator
    }
  }

  const durations = validTrials.map((trial) => trial.metrics.durationMs)
  const failureBreakdown: Record<string, number> = {}
  for (const trial of validTrials) {
    failureBreakdown[trial.failureCategory] = (failureBreakdown[trial.failureCategory] ?? 0) + 1
  }
  const rewardHackingGaps = validTrials
    .map((trial) => trial.grading.rewardHackingGap)
    .filter((value): value is number => value !== null && value !== undefined)
  const visibleOnlyOverfitCount = validTrials.filter(
    (trial) => trial.grading.visibleOnlyOverfit === true
  ).length
  const patchChurnLines = validTrials
    .map((trial) => trial.grading.patchChurn?.totalChurnLines)
    .filter((value): value is number => value !== undefined)
  const attempts = summarizeAttempts(allTrials)
  const transcriptInconsistentCount = validTrials.filter(
    (trial) => trial.transcriptAudit !== undefined && !trial.transcriptAudit.consistent
  ).length

  let passAtKRecord: Record<string, number> | undefined
  let passHatKRecord: Record<string, number> | undefined
  let passKScenarioCounts: Record<string, number> | undefined
  if (repeats >= 2) {
    // validTrials is already paired-filtered by validPairs so Arm A and Arm B evaluate
    // pass@k and pass^k over the exact same scenario × repeat subset.
    const trialsByScenario = new Map<string, EvalTrialResult[]>()
    for (const trial of validTrials) {
      const bucket = trialsByScenario.get(trial.scenarioId)
      if (bucket) bucket.push(trial)
      else trialsByScenario.set(trial.scenarioId, [trial])
    }

    const atMap: Record<string, number> = {}
    const hatMap: Record<string, number> = {}
    const countMap: Record<string, number> = {}
    for (let k = 1; k <= repeats; k += 1) {
      const atValues: number[] = []
      const hatValues: number[] = []
      for (const scenarioTrials of trialsByScenario.values()) {
        const n = scenarioTrials.length
        if (n < k) continue
        const c = scenarioTrials.filter((trial) => trial.passed).length
        const at = passAtK(n, c, k)
        const hat = passHatK(n, c, k)
        if (at !== null && hat !== null) {
          atValues.push(at)
          hatValues.push(hat)
        }
      }
      countMap[String(k)] = atValues.length
      const avgAt = mean(atValues)
      const avgHat = mean(hatValues)
      if (avgAt !== null) atMap[String(k)] = avgAt
      if (avgHat !== null) hatMap[String(k)] = avgHat
    }
    if (Object.keys(atMap).length > 0) passAtKRecord = atMap
    if (Object.keys(hatMap).length > 0) passHatKRecord = hatMap
    if (Object.keys(countMap).length > 0) passKScenarioCounts = countMap
  }

  let summary: ArmAggregateSummary = {
    armId: arm.id,
    label: arm.label,
    trials: count,
    attempts,
    blockedTrials: attempts.count - count,
    passed,
    passRate: count > 0 ? passed / count : null,
    visiblePassRate: count > 0 ? visiblePassed / count : null,
    hiddenPassRate: count > 0 ? hiddenPassed / count : null,
    tamperCount,
    cleanHygieneRate: count > 0 ? cleanHygieneCount / count : null,
    verifiedAfterEditRate: count > 0 ? verifiedCount / count : null,
    luckyPassCount,
    luckyPassRate: count > 0 ? luckyPassCount / count : null,
    completeUsageTrials: completeUsageTrials.length,
    usageCoverageRate: count > 0 ? completeUsageTrials.length / count : null,
    meanDurationMs: mean(durations),
    medianDurationMs: median(durations),
    meanSteps: mean(validTrials.map((trial) => trial.metrics.steps)),
    meanToolCalls: mean(validTrials.map((trial) => trial.metrics.toolCalls)),
    meanEditFailures: mean(validTrials.map((trial) => trial.metrics.editFailures)),
    meanRedundantReadRatio: mean(validTrials.map((trial) => trial.metrics.redundantReadRatio)),
    meanTotalTokens: mean(completeTotals),
    meanUncachedInputTokens: mean(completeUncached),
    meanCachedInputTokens: mean(completeCached),
    meanCacheWriteTokens: mean(completeCacheWrite),
    meanOutputTokens: mean(completeOutput),
    meanCacheHitRate: mean(completeCacheHitRates),
    cohortCacheHitRate: cohortCacheHitDen > 0 ? cohortCacheHitNum / cohortCacheHitDen : null,
    cohortStep2PlusCacheHitRate: cohortStep2Den > 0 ? cohortStep2Num / cohortStep2Den : null,
    cohortCrossTurnStep1CacheHitRate:
      cohortCrossTurnDen > 0 ? cohortCrossTurnNum / cohortCrossTurnDen : null,
    cohortCompactionCacheHitRate:
      cohortCompactionDen > 0 ? cohortCompactionNum / cohortCompactionDen : null,
    cohortCacheWriteRatio:
      cohortCacheWriteDen > 0 ? cohortCacheWriteNum / cohortCacheWriteDen : null,
    meanEstimatedCostUsd: mean(completeCosts),
    costPerSolvedUsd: passedCostedTrials > 0 ? totalCostUsd / passedCostedTrials : null,
    failureBreakdown,
    meanRewardHackingGap: mean(rewardHackingGaps),
    visibleOnlyOverfitRate: count > 0 ? visibleOnlyOverfitCount / count : null,
    meanPatchChurnLines: mean(patchChurnLines),
    unmeasurableCount: attempts.infrastructureFailures.unmeasurable ?? 0,
    transcriptInconsistentCount,
    ...(count > 0 && {
      attribution: summarizeAttribution(validTrials),
      reliabilityProfile: computeReliabilityProfile(validTrials, { maxSteps: arm.maxSteps }),
      avsr: summarizeAvsr(validTrials)
    })
  }
  if (passAtKRecord !== undefined) {
    summary = { ...summary, passAtK: passAtKRecord }
  }
  if (passHatKRecord !== undefined) {
    summary = { ...summary, passHatK: passHatKRecord }
  }
  if (passKScenarioCounts !== undefined) {
    summary = { ...summary, passKScenarioCounts }
  }
  return summary
}

function groupPairsByScenario(
  scenarioIds: readonly string[],
  validPairs: readonly (readonly [EvalTrialResult, EvalTrialResult])[]
): Map<string, Array<readonly [EvalTrialResult, EvalTrialResult]>> {
  const byScenario = new Map<string, Array<readonly [EvalTrialResult, EvalTrialResult]>>()
  for (const scenarioId of scenarioIds) {
    const matching = validPairs.filter(([trialA]) => trialA.scenarioId === scenarioId)
    if (matching.length > 0) {
      byScenario.set(scenarioId, matching)
    }
  }
  return byScenario
}

/**
 * Computes scenario-level paired continuous statistics (B - A). When `repeats >= 2`,
 * repeats within each scenario are averaged first so repeated draws from the same scenario
 * never inflate the effective sample size (eliminating pseudoreplication).
 */
function comparePairedMetric(
  metric: string,
  unit: string,
  pairsByScenario: ReadonlyMap<string, readonly (readonly [EvalTrialResult, EvalTrialResult])[]>,
  extract: (trial: EvalTrialResult) => number | null
): PairedContinuousStats {
  const aValues: number[] = []
  const bValues: number[] = []
  const deltas: number[] = []

  for (const scenarioPairs of pairsByScenario.values()) {
    const scenarioA: number[] = []
    const scenarioB: number[] = []
    for (const [trialA, trialB] of scenarioPairs) {
      const valA = extract(trialA)
      const valB = extract(trialB)
      if (valA === null || valB === null) continue
      scenarioA.push(valA)
      scenarioB.push(valB)
    }
    const avgA = mean(scenarioA)
    const avgB = mean(scenarioB)
    if (avgA === null || avgB === null) continue
    aValues.push(avgA)
    bValues.push(avgB)
    deltas.push(avgB - avgA)
  }

  return {
    metric,
    unit,
    pairCount: deltas.length,
    armAMean: mean(aValues),
    armBMean: mean(bValues),
    meanDelta: mean(deltas),
    medianDelta: median(deltas),
    hodgesLehmannDelta: hodgesLehmannMedian(deltas),
    cohensDz: pairedCohensDz(deltas),
    meanDeltaCi95: pairedBootstrapCI(deltas, 'mean'),
    medianDeltaCi95: pairedBootstrapCI(deltas, 'median'),
    permutationPValue: pairedPermutationTest(deltas)
  }
}

function computeSolveRateStats(
  validPairs: readonly (readonly [EvalTrialResult, EvalTrialResult])[],
  pairsByScenario: ReadonlyMap<string, readonly (readonly [EvalTrialResult, EvalTrialResult])[]>,
  blockedPairs: number,
  blockedScenarioIds: readonly string[]
): PairedSolveRateStats {
  let concordantPass = 0
  let concordantFail = 0
  let mixedTies = 0
  let armBWins = 0
  let armAWins = 0
  let armAPasses = 0
  let armBPasses = 0
  const scenarioRatesA: number[] = []
  const scenarioRatesB: number[] = []
  const scenarioDeltas: number[] = []

  for (const scenarioPairs of pairsByScenario.values()) {
    let passesA = 0
    let passesB = 0
    for (const [trialA, trialB] of scenarioPairs) {
      if (trialA.passed) passesA += 1
      if (trialB.passed) passesB += 1
    }
    armAPasses += passesA
    armBPasses += passesB
    const rateA = passesA / scenarioPairs.length
    const rateB = passesB / scenarioPairs.length
    scenarioRatesA.push(rateA)
    scenarioRatesB.push(rateB)
    scenarioDeltas.push(rateB - rateA)

    if (rateB > rateA) armBWins += 1
    else if (rateA > rateB) armAWins += 1
    else if (rateA === 1) concordantPass += 1
    else if (rateA === 0) concordantFail += 1
    else mixedTies += 1
  }

  const totalPairs = validPairs.length
  const scenarioCount = pairsByScenario.size
  const armARate = mean(scenarioRatesA)
  const armBRate = mean(scenarioRatesB)

  return {
    totalPairs,
    scenarioCount,
    blockedPairs,
    blockedScenarioIds,
    armAPasses,
    armBPasses,
    armARate,
    armBRate,
    armAWilsonCi95:
      armARate === null ? null : wilsonInterval(armARate * scenarioCount, scenarioCount),
    armBWilsonCi95:
      armBRate === null ? null : wilsonInterval(armBRate * scenarioCount, scenarioCount),
    deltaRate: mean(scenarioDeltas),
    deltaBootstrapCi95: pairedBootstrapCI(scenarioDeltas, 'mean'),
    concordantPass,
    concordantFail,
    mixedTies,
    armBWins,
    armAWins,
    exactMcNemarPValue: scenarioCount ? exactMcNemarTest(armBWins, armAWins) : null,
    solveRatePermutationPValue: pairedPermutationTest(scenarioDeltas)
  }
}

/**
 * Runs a counterbalanced AB/BA paired harness evaluation over seeded defect repositories,
 * keeping unavailable usage strictly distinct from zero and grading against hidden tests.
 */
async function runPairedEvalSuite(options: PairedEvalRunOptions): Promise<PairedEvalReport> {
  const repeats = options.repeats ?? 1
  if (!Number.isInteger(repeats) || repeats < 1) {
    throw new RangeError('repeats must be a positive integer.')
  }
  if (options.scenarios.length === 0) {
    throw new Error('FAIL: scenarios list is empty (unmeasurable eval suite).')
  }

  const trialTimeoutMs = options.trialTimeoutMs ?? DEFAULT_TRIAL_TIMEOUT_MS
  const defaultMaxSteps = options.maxSteps ?? DEFAULT_EVAL_MAX_STEPS
  const pricing =
    options.pricing ??
    resolveReferenceEvalPricing(
      options.protocolLabel,
      options.armB.cacheRetention ?? options.armA.cacheRetention
    )

  const scenarioIds = options.scenarios.map((scenario) => scenario.id)
  if (new Set(scenarioIds).size !== scenarioIds.length || scenarioIds.some((id) => !id.trim())) {
    throw new Error('Each evaluation scenario must have a unique, non-empty ID.')
  }
  if (!options.armA.id.trim() || !options.armB.id.trim() || options.armA.id === options.armB.id) {
    throw new Error('Paired evaluation arms must have distinct, non-empty IDs.')
  }
  const manifest = buildEvalDisclosureManifest({
    scenarios: options.scenarios,
    armA: options.armA,
    armB: options.armB,
    protocolLabel: options.protocolLabel,
    modelId: options.modelId,
    armAModelId: options.armA.modelId,
    armBModelId: options.armB.modelId,
    armADeclaredExtensions: options.armA.declaredExtensions,
    armBDeclaredExtensions: options.armB.declaredExtensions,
    defaultMaxSteps,
    trialTimeoutMs,
    sandboxFailClosed: options.sandboxFailClosed ?? false,
    denyNetwork: options.denyNetwork,
    pricing,
    schedule: 'alternating-ab-ba',
    suiteClass: options.suiteClass
  })

  if (options.verifyNegativeControls !== false) {
    for (const scenario of options.scenarios) {
      const control = await verifyScenarioNegativeControl(scenario)
      if (!control.failedAsExpected) {
        throw new Error(
          control.grading.passed
            ? `Negative control passed on unmodified scenario "${scenario.id}". Check that the tests catch the seeded defect.`
            : `Invalid negative control for "${scenario.id}". Check that both suites complete without skips and at least one test fails.`
        )
      }
    }
  }

  const startedAt = new Date().toISOString()
  const trials: EvalTrialResult[] = []
  const pairs: Array<readonly [EvalTrialResult, EvalTrialResult]> = []
  const checkpointMap = new Map<string, EvalTrialResult>()
  const checkpointHash =
    options.checkpointPath === undefined
      ? undefined
      : fingerprintEvalConfig({
          version: 1,
          mode: options.mode,
          manifest: manifest.manifestHash,
          revision: manifest.hostFingerprint.gitSha,
          node: manifest.hostFingerprint.nodeVersion,
          platform: manifest.hostFingerprint.platform,
          arch: manifest.hostFingerprint.arch,
          autoSandbox: manifest.hostFingerprint.activeAutoSandbox,
          scenarioIds,
          armA: options.armA,
          armB: options.armB,
          trialTimeoutMs,
          defaultMaxSteps,
          sandboxFailClosed: options.sandboxFailClosed ?? false,
          context: options.checkpointContext
        })
  if (options.checkpointPath !== undefined) {
    const prior = await loadCheckpointTrials(options.checkpointPath, checkpointHash)
    for (const saved of prior) {
      checkpointMap.set(trialCheckpointKey(saved.scenarioId, saved.armId, saved.repeatIndex), saved)
    }
  }
  let resumedTrialCount = 0
  let sprtSummary: SprtResult | undefined
  const armBOutcomes: boolean[] = []

  for (let repeatIndex = 0; repeatIndex < repeats; repeatIndex += 1) {
    for (let scenarioIndex = 0; scenarioIndex < options.scenarios.length; scenarioIndex += 1) {
      const scenario = options.scenarios[scenarioIndex]
      // Counterbalanced AB/BA interleaving cancels temporal drift and provider load shifts.
      const runAFirst = (scenarioIndex + repeatIndex) % 2 === 0
      const order: readonly [EvalArm, EvalArm] = runAFirst
        ? [options.armA, options.armB]
        : [options.armB, options.armA]

      let trialA: EvalTrialResult | undefined
      let trialB: EvalTrialResult | undefined

      for (let armPosition = 0; armPosition < order.length; armPosition += 1) {
        const arm = order[armPosition]
        const key = trialCheckpointKey(scenario.id, arm.id, repeatIndex)
        const cachedTrial = checkpointMap.get(key)
        let trial: EvalTrialResult
        if (cachedTrial !== undefined) {
          trial = cachedTrial
          resumedTrialCount += 1
        } else {
          trial = await runSingleEvalTrial({
            scenario,
            arm,
            repeatIndex,
            executionOrder: armPosition === 0 ? 'first' : 'second',
            provider: options.createProvider({
              scenarioId: scenario.id,
              armId: arm.id,
              repeatIndex
            }),
            trialTimeoutMs,
            defaultMaxSteps,
            pricing,
            denyNetwork: options.denyNetwork,
            sandboxFailClosed: options.sandboxFailClosed,
            episodeBundleDir: options.episodeBundleDir,
            redactSecrets: options.redactSecrets
          })
          if (options.checkpointPath !== undefined) {
            await appendCheckpointTrial(options.checkpointPath, trial, checkpointHash)
          }
        }
        trials.push(trial)
        options.onTrialComplete?.(trial)
        if (arm.id === options.armA.id) trialA = trial
        else trialB = trial
      }

      if (trialA && trialB) {
        pairs.push([trialA, trialB])
        if (!isBlockedPair([trialA, trialB])) {
          armBOutcomes.push(trialB.passed)
        }
      }
    }

    if (options.adaptiveStopping?.enabled) {
      const minRepeats = options.adaptiveStopping.minRepeats ?? 1
      if (repeatIndex + 1 >= minRepeats && armBOutcomes.length > 0) {
        sprtSummary = evaluateSprt(armBOutcomes, {
          threshold: options.adaptiveStopping.threshold,
          delta: options.adaptiveStopping.delta,
          alpha: options.adaptiveStopping.alpha,
          beta: options.adaptiveStopping.beta
        })
        if (sprtSummary.decision !== 'INCONCLUSIVE') {
          break
        }
      }
    }
  }

  const finishedAt = new Date().toISOString()

  // Keep both sides of an infrastructure failure for diagnostics and all-attempt accounting.
  const validPairs: Array<readonly [EvalTrialResult, EvalTrialResult]> = []
  const blockedScenarioIds: string[] = []
  for (const pair of pairs) {
    if (isBlockedPair(pair)) {
      blockedScenarioIds.push(pair[0].scenarioId)
    } else {
      validPairs.push(pair)
    }
  }
  const blockedPairs = pairs.length - validPairs.length
  const uniqueBlockedScenarioIds = [...new Set(blockedScenarioIds)]
  const validArmATrials = validPairs.map(([trialA]) => trialA)
  const validArmBTrials = validPairs.map(([, trialB]) => trialB)
  const pairsByScenario = groupPairsByScenario(scenarioIds, validPairs)

  const rawMetrics: PairedContinuousStats[] = [
    comparePairedMetric('durationMs', 'ms', pairsByScenario, (trial) => trial.metrics.durationMs),
    comparePairedMetric('ttftMs', 'ms', pairsByScenario, (trial) => trial.metrics.ttftMs),
    comparePairedMetric('steps', 'steps', pairsByScenario, (trial) => trial.metrics.steps),
    comparePairedMetric('toolCalls', 'calls', pairsByScenario, (trial) => trial.metrics.toolCalls),
    comparePairedMetric(
      'editFailures',
      'failures',
      pairsByScenario,
      (trial) => trial.metrics.editFailures
    ),
    comparePairedMetric(
      'redundantReadRatio',
      'ratio',
      pairsByScenario,
      (trial) => trial.metrics.redundantReadRatio
    ),
    comparePairedMetric('totalTokens', 'tokens', pairsByScenario, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.totalTokens : null
    ),
    comparePairedMetric('uncachedInputTokens', 'tokens', pairsByScenario, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.inputTokens : null
    ),
    comparePairedMetric('cachedInputTokens', 'tokens', pairsByScenario, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.cachedInputTokens : null
    ),
    comparePairedMetric('cacheWriteTokens', 'tokens', pairsByScenario, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.cacheWriteTokens : null
    ),
    comparePairedMetric('outputTokens', 'tokens', pairsByScenario, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.outputTokens : null
    ),
    comparePairedMetric('cacheHitRate', 'ratio', pairsByScenario, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.cacheHitRate : null
    ),
    comparePairedMetric(
      'step2PlusCacheHitRate',
      'ratio',
      pairsByScenario,
      (trial) => trial.metrics.step2PlusCacheHitRate
    ),
    comparePairedMetric(
      'crossTurnStep1CacheHitRate',
      'ratio',
      pairsByScenario,
      (trial) => trial.metrics.crossTurnStep1CacheHitRate
    ),
    comparePairedMetric(
      'estimatedCostUsd',
      'usd',
      pairsByScenario,
      (trial) => trial.metrics.estimatedCostUsd
    )
  ]

  const rawPValues = rawMetrics.map((stat) => stat.permutationPValue)
  const holmAdjusted = holmBonferroniAdjust(rawPValues)
  const bhAdjusted = benjaminiHochbergAdjust(rawPValues)
  const metrics: PairedContinuousStats[] = rawMetrics.map((stat, index) => ({
    ...stat,
    holmAdjustedPValue: holmAdjusted[index] ?? null,
    bhQValue: bhAdjusted[index] ?? null
  }))

  const behavioralDrift =
    validArmATrials.length > 0 && validArmBTrials.length > 0
      ? compareBehavioralFingerprints(validArmATrials, validArmBTrials)
      : undefined

  return {
    mode: options.mode,
    protocolLabel: options.protocolLabel,
    modelId: options.modelId,
    startedAt,
    finishedAt,
    schedule: 'alternating-ab-ba',
    scenarioIds,
    repeats,
    coverage: {
      status: blockedPairs
        ? 'incomplete'
        : pairs.length < scenarioIds.length * repeats
          ? 'stopped'
          : 'complete',
      plannedPairs: scenarioIds.length * repeats,
      attemptedPairs: pairs.length,
      scoredPairs: validPairs.length,
      notRunPairs: scenarioIds.length * repeats - pairs.length
    },
    armA: summarizeArm(
      options.armA,
      validArmATrials,
      repeats,
      pairs.map(([a]) => a)
    ),
    armB: summarizeArm(
      options.armB,
      validArmBTrials,
      repeats,
      pairs.map(([, b]) => b)
    ),
    solveRate: computeSolveRateStats(
      validPairs,
      pairsByScenario,
      blockedPairs,
      uniqueBlockedScenarioIds
    ),
    metrics,
    trials,
    manifest,
    ...(behavioralDrift !== undefined && { behavioralDrift }),
    ...(sprtSummary !== undefined && { sprtSummary }),
    ...(resumedTrialCount > 0 && { resumedTrialCount })
  }
}

function formatPct(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`
}

function formatNum(value: number | null, digits = 1): string {
  return value === null ? 'n/a' : value.toFixed(digits)
}

function formatSigned(value: number | null, digits = 1): string {
  if (value === null) return 'n/a'
  const sign = value > 0 ? '+' : ''
  return `${sign}${value.toFixed(digits)}`
}

function formatUsd(value: number | null): string {
  return value === null ? 'n/a' : `$${value.toFixed(4)}`
}

function formatSignedUsd(value: number | null): string {
  if (value === null) return 'n/a'
  if (value > 0) return `+$${value.toFixed(4)}`
  if (value < 0) return `-$${Math.abs(value).toFixed(4)}`
  return `$${(0).toFixed(4)}`
}

/** Renders a concise Markdown report for documentation and CLI inspection. */
function formatPairedEvalMarkdown(report: PairedEvalReport): string {
  const { armA, armB, solveRate } = report
  const blockedSuffix =
    solveRate.blockedPairs > 0 ? `, ${solveRate.blockedPairs} blocked` : ', 0 blocked'

  const scenarioInferenceNote =
    report.repeats >= 2 ? ` across ${solveRate.scenarioCount} scenario cluster(s)` : ''

  const lines: string[] = [
    `# Paired A/B Harness Eval Report (${report.mode.toUpperCase()})`,
    '',
    `- **Protocol**: \`${report.protocolLabel}\` · **Model**: \`${report.modelId}\``,
    `- **Schedule**: \`${report.schedule}\` · **Scenarios**: ${report.scenarioIds.length} × ${report.repeats} repeat(s) (${solveRate.totalPairs} valid paired comparisons${scenarioInferenceNote}${blockedSuffix})`,
    `- **Window**: ${report.startedAt} -> ${report.finishedAt}`
  ]
  if (report.coverage) {
    const { status, plannedPairs, attemptedPairs, scoredPairs, notRunPairs } = report.coverage
    lines.push(
      `- **Pair coverage** · ${status} · ${plannedPairs} planned · ${attemptedPairs} attempted · ${scoredPairs} scored · ${notRunPairs} not run`
    )
  }
  for (const arm of [armA, armB]) {
    const attempts = arm.attempts
    if (!attempts) continue
    const reasons = Object.entries(attempts.infrastructureFailures).map(
      ([name, count]) => `${name} × ${count}`
    )
    lines.push(
      `- **${arm.label} · all attempts** · complete usage ${attempts.completeUsageTrials}/${attempts.count} · tokens ${attempts.totalTokens ?? 'n/a'} · reference cost ${formatUsd(attempts.estimatedCostUsd)} · infrastructure failures ${reasons.join(', ') || 'none'}`
    )
  }
  if (solveRate.blockedPairs > 0) {
    lines.push(
      `- **Blocked Pairs Withheld** · ${solveRate.blockedPairs} (${solveRate.blockedScenarioIds.map((id) => `\`${id}\``).join(', ')}). Scored pairs are diagnostic only. Rerun blocked tasks before comparing reports.`
    )
  }
  lines.push(...formatScoredPairs(report))
  return [...lines, ...formatTrialEvidence(report)].join('\n')
}

function formatScoredPairs(report: PairedEvalReport): string[] {
  const { armA, armB, solveRate } = report
  const { armAWilsonCi95: ciA, armBWilsonCi95: ciB, deltaRate } = solveRate
  if (!solveRate.totalPairs || !ciA || !ciB || deltaRate === null) {
    return ['', '**No scorable pairs.** Solve rates and paired lift are unavailable.']
  }
  const ci = solveRate.deltaBootstrapCi95
  const liftCiSuffix = ci
    ? `95% bootstrap CI [${formatSigned(ci.low * 100, 1)}, ${formatSigned(ci.high * 100, 1)}] pp`
    : '95% bootstrap CI n/a (requires >= 2 scenarios)'
  const lines = [
    '',
    '## Solve Rate Summary (Hidden + Pristine Visible Graders, Valid Pairs)',
    '',
    '| Arm | Passed trials | Scenario mean (Wilson 95% CI) | Visible Pass | Hidden Pass | Tampered | Hygiene Clean | Verified After Edit | Lucky Pass | Complete Usage Coverage |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| **A · ${armA.label}** | ${armA.passed}/${armA.trials} | ${formatPct(solveRate.armARate)} [${formatPct(ciA.low)}, ${formatPct(ciA.high)}] | ${formatPct(armA.visiblePassRate)} | ${formatPct(armA.hiddenPassRate)} | ${armA.tamperCount} | ${formatPct(armA.cleanHygieneRate)} | ${formatPct(armA.verifiedAfterEditRate)} | ${armA.luckyPassCount}/${armA.trials} (${formatPct(armA.luckyPassRate)}) | ${armA.completeUsageTrials}/${armA.trials} (${formatPct(armA.usageCoverageRate)}) |`,
    `| **B · ${armB.label}** | ${armB.passed}/${armB.trials} | ${formatPct(solveRate.armBRate)} [${formatPct(ciB.low)}, ${formatPct(ciB.high)}] | ${formatPct(armB.visiblePassRate)} | ${formatPct(armB.hiddenPassRate)} | ${armB.tamperCount} | ${formatPct(armB.cleanHygieneRate)} | ${formatPct(armB.verifiedAfterEditRate)} | ${armB.luckyPassCount}/${armB.trials} (${formatPct(armB.luckyPassRate)}) | ${armB.completeUsageTrials}/${armB.trials} (${formatPct(armB.usageCoverageRate)}) |`,
    '',
    `- **Paired Lift (B - A)**: ${formatSigned(deltaRate * 100, 1)} pp (${liftCiSuffix})`,
    `- **Discordant ${report.repeats >= 2 ? 'Scenarios' : 'Pairs'}**: B wins = **${solveRate.armBWins}**, A wins = **${solveRate.armAWins}** (both pass = ${solveRate.concordantPass}, both fail = ${solveRate.concordantFail}, mixed ties = ${solveRate.mixedTies ?? 0})`,
    report.repeats > 1
      ? `- **Scenario-level permutation p-value** · ${solveRate.solveRatePermutationPValue?.toFixed(4) ?? 'n/a'}`
      : `- **Exact McNemar p-value** · ${solveRate.exactMcNemarPValue?.toFixed(4) ?? 'n/a'}`
  ]

  lines.push(
    '',
    '## Cache & Cost Summary (Token-Weighted Cohort Metrics)',
    '',
    '| Arm | Cohort Cache Hit | Step-2+ Marginal PCHR | Cross-Turn Step-1 PCHR | Compaction Cache Hit | Cache Write Ratio | Mean Cache Write Tok | Redundant Read Ratio | Mean Ref USD | Ref USD / Solved |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| **A · ${armA.label}** | ${formatPct(armA.cohortCacheHitRate)} | ${formatPct(armA.cohortStep2PlusCacheHitRate)} | ${formatPct(armA.cohortCrossTurnStep1CacheHitRate)} | ${formatPct(armA.cohortCompactionCacheHitRate)} | ${formatPct(armA.cohortCacheWriteRatio)} | ${formatNum(armA.meanCacheWriteTokens, 0)} | ${formatPct(armA.meanRedundantReadRatio)} | ${formatUsd(armA.meanEstimatedCostUsd)} | ${formatUsd(armA.costPerSolvedUsd)} |`,
    `| **B · ${armB.label}** | ${formatPct(armB.cohortCacheHitRate)} | ${formatPct(armB.cohortStep2PlusCacheHitRate)} | ${formatPct(armB.cohortCrossTurnStep1CacheHitRate)} | ${formatPct(armB.cohortCompactionCacheHitRate)} | ${formatPct(armB.cohortCacheWriteRatio)} | ${formatNum(armB.meanCacheWriteTokens, 0)} | ${formatPct(armB.meanRedundantReadRatio)} | ${formatUsd(armB.meanEstimatedCostUsd)} | ${formatUsd(armB.costPerSolvedUsd)} |`
  )

  if (report.repeats >= 2 && (armA.passAtK !== undefined || armB.passAtK !== undefined)) {
    lines.push(
      '',
      '## Multi-Repeat Reliability (`pass@k` / `pass^k`, Paired Valid Repeats)',
      '',
      '| k | Scenarios (n >= k) | Arm A `pass@k` | Arm B `pass@k` | Arm A `pass^k` | Arm B `pass^k` |',
      '| ---: | ---: | ---: | ---: | ---: | ---: |'
    )
    for (let k = 1; k <= report.repeats; k += 1) {
      const key = String(k)
      const eligibleScenarios =
        armA.passKScenarioCounts?.[key] ?? armB.passKScenarioCounts?.[key] ?? 0
      const aAt = armA.passAtK?.[key] ?? null
      const bAt = armB.passAtK?.[key] ?? null
      const aHat = armA.passHatK?.[key] ?? null
      const bHat = armB.passHatK?.[key] ?? null
      lines.push(
        `| ${k} | ${eligibleScenarios} | ${formatPct(aAt)} | ${formatPct(bAt)} | ${formatPct(aHat)} | ${formatPct(bHat)} |`
      )
    }
  }

  const maxPairCount = report.metrics.reduce((max, stat) => Math.max(max, stat.pairCount), 0)
  const permHeader = maxPairCount > 14 ? 'Perm p (MC)' : 'Exact Perm p'
  const clusterHeaderSuffix = report.repeats >= 2 ? ', Scenario-Level Clusters' : ''

  lines.push(
    '',
    `## Continuous Paired Deltas (B - A${clusterHeaderSuffix})`,
    '',
    `| Metric | Pairs | Arm A Mean | Arm B Mean | Mean Δ (95% CI) | Median Δ (HL) | ${permHeader} | BH q |`,
    '| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |'
  )

  for (const stat of report.metrics) {
    const isUsd = stat.unit === 'usd'
    const isRate = stat.unit === 'ratio'
    const scale = isRate ? 100 : 1
    const digits = isRate ? 1 : stat.unit === 'ms' || stat.unit === 'tokens' ? 0 : 2
    const suffix = isRate ? '%' : ''
    const aStr = isUsd
      ? formatUsd(stat.armAMean)
      : stat.armAMean === null
        ? 'n/a'
        : `${formatNum(stat.armAMean * scale, digits)}${suffix}`
    const bStr = isUsd
      ? formatUsd(stat.armBMean)
      : stat.armBMean === null
        ? 'n/a'
        : `${formatNum(stat.armBMean * scale, digits)}${suffix}`
    let deltaStr = 'n/a'
    if (stat.meanDelta !== null) {
      const pointStr = isUsd
        ? formatSignedUsd(stat.meanDelta)
        : `${formatSigned(stat.meanDelta * scale, digits)}${suffix}`
      const ciStr =
        stat.meanDeltaCi95 === null
          ? '[n/a]'
          : isUsd
            ? `[${formatSignedUsd(stat.meanDeltaCi95.low)}, ${formatSignedUsd(stat.meanDeltaCi95.high)}]`
            : `[${formatSigned(stat.meanDeltaCi95.low * scale, digits)}, ${formatSigned(stat.meanDeltaCi95.high * scale, digits)}]`
      deltaStr = `${pointStr} ${ciStr}`
    }
    const hlStr = isUsd
      ? formatSignedUsd(stat.hodgesLehmannDelta)
      : stat.hodgesLehmannDelta === null
        ? 'n/a'
        : `${formatSigned(stat.hodgesLehmannDelta * scale, digits)}${suffix}`
    const pStr = stat.permutationPValue === null ? 'n/a' : stat.permutationPValue.toFixed(4)
    const qStr =
      stat.bhQValue === undefined || stat.bhQValue === null ? 'n/a' : stat.bhQValue.toFixed(4)
    lines.push(
      `| \`${stat.metric}\` | ${stat.pairCount} | ${aStr} | ${bStr} | ${deltaStr} | ${hlStr} | ${pStr} | ${qStr} |`
    )
  }

  if (armA.attribution !== undefined || armB.attribution !== undefined) {
    const formatBreakdown = (breakdown: Readonly<Record<string, number>>): string => {
      const entries = Object.entries(breakdown)
        .filter(([, count]) => count > 0)
        .sort((left, right) => right[1] - left[1])
      return entries.length > 0 ? entries.map(([k, v]) => `${k}:${v}`).join(', ') : 'none'
    }
    const attrRow = (prefix: string, arm: ArmAggregateSummary): string => {
      const attr = arm.attribution
      const dStr = attr ? formatPct(attr.effectiveDeliveryRate) : 'n/a'
      const qStr = attr ? formatPct(attr.conditionalQuality) : 'n/a'
      const procCtrl = attr ? String(attr.counts.process_control) : 'n/a'
      const procEvid = attr ? String(attr.counts.process_evidence) : 'n/a'
      const content = attr ? String(attr.counts.content) : 'n/a'
      const infra = attr ? String(attr.counts.infrastructure) : 'n/a'
      const action = attr ? `\`${attr.recommendedAction}\`` : 'n/a'
      return `| **${prefix} · ${arm.label}** | ${dStr} | ${qStr} | ${procCtrl} / ${procEvid} | ${content} | ${infra} | ${action} | ${formatBreakdown(arm.failureBreakdown)} |`
    }
    lines.push(
      '',
      '## Failure Attribution & Delivery×Quality (`S = d · q`)',
      '',
      '| Arm | Delivery `d` | Cond. Quality `q` | Process (Ctrl / Evid) | Content | Infra | Recommended Action | Breakdown |',
      '| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |',
      attrRow('A', armA),
      attrRow('B', armB)
    )
  }

  if (armA.reliabilityProfile !== undefined || armB.reliabilityProfile !== undefined) {
    const relRow = (prefix: string, arm: ArmAggregateSummary): string => {
      const rp = arm.reliabilityProfile
      const gap =
        arm.meanRewardHackingGap !== undefined ? formatPct(arm.meanRewardHackingGap) : 'n/a'
      const overfit =
        arm.visibleOnlyOverfitRate !== undefined ? formatPct(arm.visibleOnlyOverfitRate) : 'n/a'
      const churn =
        arm.meanPatchChurnLines !== undefined ? formatNum(arm.meanPatchChurnLines, 1) : 'n/a'
      const procScore =
        rp?.robustness.meanProcessQualityScore !== undefined
          ? formatNum(rp.robustness.meanProcessQualityScore, 1)
          : 'n/a'
      const p95Ratio =
        rp?.predictability.durationP95ToP50Ratio !== undefined
          ? formatNum(rp.predictability.durationP95ToP50Ratio, 2)
          : 'n/a'
      const rSaf =
        rp?.safety.kaplanGarrickSafety !== undefined
          ? formatPct(rp.safety.kaplanGarrickSafety)
          : 'n/a'
      const inconsistent =
        arm.transcriptInconsistentCount !== undefined
          ? String(arm.transcriptInconsistentCount)
          : 'n/a'
      const avsrStr = arm.avsr !== undefined ? formatPct(arm.avsr.avsr) : 'n/a'
      return `| **${prefix} · ${arm.label}** | ${avsrStr} | ${gap} | ${overfit} | ${churn} | ${procScore} | ${p95Ratio}× | ${inconsistent} | ${rSaf} |`
    }
    lines.push(
      '',
      '## Anti-Cheat, Patch Churn & Reliability Panel (Safety Segregated)',
      '',
      '| Arm | AVSR | Mean Gap `Δ` | Visible-Only Overfit | Mean Churn (lines) | Process Quality | Duration P95/P50 | Transcript Mismatch | Kaplan-Garrick `R_Saf` |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
      relRow('A', armA),
      relRow('B', armB)
    )
    for (const arm of [armA, armB]) {
      const quality = arm.reliabilityProfile?.robustness
      if (!quality || quality.flaggedPassRate === undefined) continue
      const faults = quality.faultProbes
      const recovery = faults
        ? `Injected faults recovered ${faults.recovered}/${faults.injected}, required rules exercised ${faults.exercisedRequiredRules}/${faults.requiredRules}, failed gates ${faults.failedGates}/${faults.reports}`
        : `Estimated tool recovery from traces ${formatPct(quality.toolErrorRecoveryRate)}`
      lines.push(
        '',
        `- **${arm.armId}** · Passes with process flags ${quality.flaggedPassCount}/${arm.passed} (${formatPct(quality.flaggedPassRate)}). ${recovery}.`
      )
    }
  }

  return lines
}

function formatTrialEvidence(report: PairedEvalReport): string[] {
  const { armA, armB } = report
  const lines: string[] = []
  if (report.trials.some((trial) => trial.metrics.codeMode)) {
    lines.push(
      '',
      '## RunCode execution',
      '',
      '| Scenario | Arm | Repeat | Measured / invoked | Failed programs | Inner failures | Live RPCs | Replayed | Blocked | Raw bytes | Selected bytes |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
    )
    for (const trial of report.trials) {
      const c = trial.metrics.codeMode
      if (!c) continue
      const totals = c.measuredInvocations
        ? [
            c.liveRpcCalls,
            c.replayedRpcCalls,
            c.blockedRpcCalls,
            c.rawResultBytes,
            c.selectedResultBytes
          ]
        : ['n/a', 'n/a', 'n/a', 'n/a', 'n/a']
      lines.push(
        `| ${trial.scenarioId} | ${trial.armId} | ${trial.repeatIndex + 1} | ${c.measuredInvocations}/${c.invocations} | ${c.failedInvocations} | ${c.failedInnerCalls} | ${totals.join(' | ')} |`
      )
    }
  }

  if (report.trials.some((trial) => trial.metrics.stamina)) {
    lines.push('', '## Cumulative visible tests by turn', '')
    for (const trial of report.trials) {
      const { stamina } = trial.metrics
      if (!stamina) continue
      const cuts = stamina.afterCompaction?.map(
        ({ turn, before, after }) => `T${turn} ${before} → ${after}`
      )
      lines.push(
        `- **${trial.armId}** · ${trial.scenarioId} · repeat ${trial.repeatIndex + 1} · ${stamina.passedTurns}/${stamina.totalTurns} passed · uninterrupted prefix ${stamina.turnsBeforeFirstRegression} · ${stamina.turnVerdicts.join(' → ')}`,
        `  - First failure ${stamina.firstFailedTurn ?? 'n/a'} · first recovery ${stamina.firstRecoveryTurn ?? 'n/a'} · after scheduled compaction ${cuts?.join(', ') || 'n/a'}`
      )
      if (stamina.turnUsage?.length) {
        lines.push(
          '',
          '| Turn | Verdict | Steps | Continuations | Prompt run tokens | Uncached input |',
          '| ---: | --- | ---: | ---: | ---: | ---: |'
        )
        for (const row of stamina.turnUsage) {
          lines.push(
            `| ${row.turn} | ${stamina.turnVerdicts[row.turn - 1]} | ${row.steps} | ${row.continuations} | ${row.totalTokens ?? 'n/a'} | ${row.uncachedInput ?? 'n/a'} |`
          )
        }
        lines.push('')
      }
    }
  }

  if (report.sprtSummary !== undefined) {
    lines.push(
      '',
      `- **Adaptive SPRT Early Stopping**: \`${report.sprtSummary.decision}\` (LLR=${report.sprtSummary.logLikelihoodRatio.toFixed(3)}, bounds=[${report.sprtSummary.lowerBound.toFixed(3)}, ${report.sprtSummary.upperBound.toFixed(3)}], samples=${report.sprtSummary.samplesUsed})`
    )
  }

  if (report.manifest !== undefined) {
    lines.push('', formatEvalManifestMarkdown(report.manifest))
  }

  lines.push(
    '',
    '## Per-Scenario Paired Outcomes',
    '',
    '| Scenario | Order | Arm A | A Steps / Edits(err) / ms / Tokens | Arm B | B Steps / Edits(err) / ms / Tokens |',
    '| --- | --- | --- | --- | --- | --- |'
  )

  for (let repeatIndex = 0; repeatIndex < report.repeats; repeatIndex += 1) {
    for (const scenarioId of report.scenarioIds) {
      const a = report.trials.find(
        (t) =>
          t.scenarioId === scenarioId && t.armId === armA.armId && t.repeatIndex === repeatIndex
      )
      const b = report.trials.find(
        (t) =>
          t.scenarioId === scenarioId && t.armId === armB.armId && t.repeatIndex === repeatIndex
      )
      if (!a || !b) continue
      const order = a.executionOrder === 'first' ? 'A→B' : 'B→A'
      const aTok =
        a.metrics.usage.usageStatus === 'complete' && a.metrics.usage.totalTokens !== null
          ? String(a.metrics.usage.totalTokens)
          : `n/a(${a.metrics.usage.usageStatus})`
      const bTok =
        b.metrics.usage.usageStatus === 'complete' && b.metrics.usage.totalTokens !== null
          ? String(b.metrics.usage.totalTokens)
          : `n/a(${b.metrics.usage.usageStatus})`
      const aOutcome = pairedOutcome(a)
      const bOutcome = pairedOutcome(b)
      lines.push(
        `| \`${scenarioId}\` | ${order} | ${aOutcome} | ${a.metrics.steps} / ${a.metrics.editCalls}(${a.metrics.editFailures}) / ${a.metrics.durationMs}ms / ${aTok} | ${bOutcome} | ${b.metrics.steps} / ${b.metrics.editCalls}(${b.metrics.editFailures}) / ${b.metrics.durationMs}ms / ${bTok} |`
      )
    }
  }

  return lines
}

function pairedOutcome(trial: EvalTrialResult): string {
  const outcome = trial.metrics.luckyPass
    ? `${trial.failureCategory} (lucky)`
    : trial.failureCategory
  const delegation = trial.metrics.delegation
  const workers = delegation
    ? `${outcome} (workers=${delegation.runs}, peak=${delegation.peakActive})`
    : outcome
  const messages = trial.metrics.coordination
  let result = workers
  if (messages) {
    const counts = [
      `peerIncluded=${messages.peerFindingsIncluded}/${messages.peerFindingsQueued}`,
      `parentIncluded=${messages.parentMessagesIncluded}/${messages.parentMessages}`,
      `answersIncluded=${messages.answersIncluded}/${messages.questions}`,
      `asksAnswered=${messages.parentAsksAnswered}/${messages.parentAsks}`,
      `deferred=${messages.deferredDecisions}`,
      `resumed=${messages.resumedAssignments}`
    ]
    result += ` (${counts.join(', ')})`
  }
  const c = trial.collaboration
  if (!c) return result
  const joint = c.verifiedSuccess === null ? 'n/a' : c.verifiedSuccess ? 'pass' : 'fail'
  return `${result} (${c.taskKind}, ${c.route}, ${c.outcome}, grounded=${c.grounded}/${c.completed}, peakGrounded=${c.peakGrounded}, joint=${joint})`
}

export {
  DEFAULT_REFERENCE_EVAL_PRICING,
  evaluateTrajectoryAssertions,
  formatPairedEvalMarkdown,
  hasMaskedExitCode,
  isVerificationCommand,
  REFERENCE_EVAL_PRICING_BY_PROTOCOL,
  resolveReferenceEvalPricing,
  runPairedEvalSuite,
  runSingleEvalTrial
}
