import { rm } from 'node:fs/promises'
import {
  type NullableUsageSummary,
  StepLimitError,
  summarizeStepUsages,
  type TelemetrySpanEnd,
  ToolLoopError
} from '@mico/agent-core'
import { ProviderError } from '@mico/ai-providers'
import type {
  EvalCostPricing,
  EvalFailureCategory,
  EvalGradingResult,
  EvalScenario,
  EvalTrialMetrics,
  EvalTrialResult
} from '../contracts'
import { writeEpisodeBundle } from '../evidence/episode-bundle'
import { classifyEpisodeTerminalLabel } from '../evidence/outcome-taxonomy'
import { scoreCollaboration } from '../execution/subagent-telemetry'
import {
  executeTrial,
  type TrialExecution,
  type TrialExecutionOptions
} from '../execution/trial-execution'
import { gradeCumulativeTurns, gradeScenarioWorkspace } from '../grading/grader'
import { computeStaminaSurvivalMetrics } from '../grading/stamina'
import { auditTranscriptAgainstLedger } from '../grading/transcript-audit'
import { captureEditableFilesSnapshot, materializeScenarioWorkspace } from '../grading/workspace'
import { analyzeTrialProcessQuality, isTrialLuckyPass } from '../reliability/process-quality'
import { validNonNegative } from '../shared/math'
import { computeEstimatedCostUsd, DEFAULT_REFERENCE_EVAL_PRICING } from '../shared/pricing'
import { isCompactionSpan, isPrimaryModelStepSpan } from '../shared/tools'
import { profileTrialTelemetry } from '../telemetry/span-profiler'
import { evaluateTrajectoryAssertions } from './trajectory-assertions'

interface RatioTotals {
  readonly numerator: number
  readonly denominator: number
}

type SingleTrialInput = TrialExecutionOptions & {
  executionOrder: 'first' | 'second'
  pricing?: EvalCostPricing
  episodeBundleDir?: string
  redactSecrets?: readonly string[]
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
    luckyPass: isTrialLuckyPass({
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

export {
  classifyTrialFailure,
  computeCacheWriteRatio,
  extractAlignedCacheSpanTotals,
  extractCompactionCacheTotals,
  extractCrossTurnStep1CacheTotals,
  extractStep2PlusCacheTotals,
  type RatioTotals,
  runSingleEvalTrial,
  type SingleTrialInput,
  scoreTrial,
  trialMetrics,
  validateTrialOutput
}
