import {
  createTelemetryCollector,
  StepLimitError,
  ToolLoopError,
  type AgentEvent,
  type NullableUsageSummary,
  type TelemetrySpanEnd
} from '@mico/agent-core'
import { ProviderError } from '@mico/ai-providers'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import * as z from 'zod'
import type { WorkspaceHarnessOptions } from '../harness/types'
import { createWorkspaceHarness } from '../harness/workspace-harness'
import {
  gradeScenarioWorkspace,
  materializeScenarioWorkspace,
  verifyScenarioNegativeControl
} from './grader'
import {
  exactMcNemarTest,
  hodgesLehmannMedian,
  mean,
  median,
  pairedBootstrapCI,
  pairedCohensDz,
  pairedPermutationTest,
  passAtK,
  passHatK,
  wilsonInterval
} from './statistics'
import type {
  ArmAggregateSummary,
  EvalArm,
  EvalCostPricing,
  EvalFailureCategory,
  EvalGradingResult,
  EvalScenario,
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
 * Transparent normalized reference USD rates per million tokens (Sonnet-class
 * 1.0x input / 1.25x cache write / 0.10x cache read / 5.0x output ratios)
 * for apples-to-apples token-mix cost comparison across harness arms.
 */
const DEFAULT_REFERENCE_EVAL_PRICING: EvalCostPricing = {
  inputPerMTok: 3.0,
  cacheWritePerMTok: 3.75,
  cacheReadPerMTok: 0.3,
  outputPerMTok: 15.0
}
const VERIFY_COMMAND_RE =
  /\b(?:node\s+--test|npm\s+test|pnpm\s+test|vitest|jest|pytest|mocha|ava|cargo\s+test|go\s+test|tsc|eslint|oxlint|typecheck|lint)\b/i
const CommandStringSchema = z.string().min(1)
const FilePathInputSchema = z.object({
  file_path: z.string().min(1)
})
const ReadToolInputSchema = z.object({
  file_path: z.string().min(1),
  offset: z.number().optional(),
  limit: z.number().optional()
})

interface RatioTotals {
  readonly numerator: number
  readonly denominator: number
}

function validNonNegative(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
}

function extractStep2PlusCacheTotals(spans: readonly TelemetrySpanEnd[]): RatioTotals | null {
  const primarySteps = spans.filter(
    (span) => span.kind === 'model_step' && span.name !== 'spec-critic'
  )
  if (primarySteps.length < 2) return null

  const step2Plus = primarySteps.slice(1)
  let cachedSum = 0
  let totalInputSum = 0
  let reportingCacheRead = 0

  for (const span of step2Plus) {
    const usage = span.usage
    if (!usage) return null
    const input = validNonNegative(usage.inputTokens)
    const cacheRead = validNonNegative(usage.cachedInputTokens)
    const cacheWrite = validNonNegative(usage.cacheWriteTokens)
    if (input === undefined && cacheRead === undefined && cacheWrite === undefined) {
      return null
    }
    if (cacheRead !== undefined) {
      cachedSum += cacheRead
      reportingCacheRead += 1
    }
    totalInputSum += (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  }

  if (reportingCacheRead === 0 || totalInputSum <= 0) return null
  return { numerator: cachedSum, denominator: totalInputSum }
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
  return (
    pair[0].failureCategory === 'provider_error' || pair[1].failureCategory === 'provider_error'
  )
}

function isVerificationCommand(command: string): boolean {
  return VERIFY_COMMAND_RE.test(command)
}

function isLuckyPass(input: {
  passed: boolean
  editFailures: number
  toolFailures: number
  maxStepsInTurn: number
  effectiveMaxSteps: number
}): boolean {
  if (!input.passed) return false
  return (
    input.editFailures >= 2 ||
    input.toolFailures >= 3 ||
    (input.effectiveMaxSteps >= 4 && input.maxStepsInTurn >= input.effectiveMaxSteps - 1)
  )
}

function classifyTrialFailure(input: {
  grading: EvalGradingResult
  outputValid: boolean
  metrics: EvalTrialMetrics
  error: Error | null
  timedOut: boolean
}): EvalFailureCategory {
  if (input.grading.passed && input.outputValid && input.error === null && !input.timedOut) {
    return 'passed'
  }
  if (input.grading.testTampered) return 'test_tampered'
  if (input.timedOut) return 'timeout'
  if (input.error instanceof StepLimitError) return 'step_limit'
  if (input.error instanceof ToolLoopError) return 'tool_loop'
  if (input.error instanceof ProviderError) return 'provider_error'
  if (input.error !== null) return 'runtime_error'
  if (
    input.grading.visiblePassed &&
    input.grading.hiddenPassed &&
    !input.grading.hygieneClean &&
    !input.grading.passed
  ) {
    return 'dirty_worktree'
  }
  if (input.grading.passed && !input.outputValid) return 'output_validation_failed'
  if (input.metrics.editFailures >= 3) return 'edit_thrash'
  if (!input.metrics.verifiedAfterLastEdit) return 'premature_unverified'
  if (input.grading.visiblePassed && !input.grading.hiddenPassed) return 'hidden_test_fail'
  return 'visible_test_fail'
}

async function runSingleEvalTrial(input: {
  scenario: EvalScenario
  arm: EvalArm
  repeatIndex: number
  executionOrder: 'first' | 'second'
  provider: ReturnType<PairedEvalRunOptions['createProvider']>
  trialTimeoutMs: number
  defaultMaxSteps: number
  pricing?: EvalCostPricing
}): Promise<EvalTrialResult> {
  const { scenario, arm, repeatIndex, executionOrder, provider, trialTimeoutMs, defaultMaxSteps } =
    input
  const effectivePricing = input.pricing ?? DEFAULT_REFERENCE_EVAL_PRICING
  const workspaceDir = await materializeScenarioWorkspace(scenario)
  // Unique sessionId per trial & arm prevents cross-arm prompt cache bleed.
  const sessionId = `eval-${scenario.id}-${arm.id}-r${repeatIndex}-${randomUUID().slice(0, 8)}`
  const collector = createTelemetryCollector({ traceId: sessionId })

  let readCalls = 0
  let redundantReadCalls = 0
  const readKeysByPath = new Map<string, Set<string>>()
  let editCalls = 0
  let editFailures = 0
  let bashCalls = 0
  let verificationRuns = 0
  let hasEdited = false
  let verifiedAfterLastEdit = false

  const effectiveMaxSteps = arm.maxSteps ?? defaultMaxSteps
  const extensions = arm.createExtensions
    ? arm.createExtensions({
        provider,
        maxSteps: effectiveMaxSteps,
        timeoutMs: trialTimeoutMs,
        telemetry: collector.context
      })
    : arm.extensions
      ? [...arm.extensions]
      : undefined

  const harnessOptions: WorkspaceHarnessOptions = {
    provider,
    cwd: workspaceDir,
    sessionId,
    toolProfile: arm.toolProfile ?? 'standard',
    promptPreset: arm.promptPreset ?? 'standard',
    thinkingEffort: arm.thinkingEffort ?? 'none',
    approval: 'auto-approve',
    discoverGuidance: false,
    discoverSkills: false,
    maxSteps: effectiveMaxSteps,
    telemetry: collector.context
  }
  if (arm.cacheRetention !== undefined) harnessOptions.cacheRetention = arm.cacheRetention
  if (arm.enableObservations !== undefined) {
    harnessOptions.enableObservations = arm.enableObservations
  }
  if (arm.appendSystemPrompt !== undefined) {
    harnessOptions.appendSystemPrompt = arm.appendSystemPrompt
  }
  if (arm.extensionHookTimeoutMs !== undefined) {
    harnessOptions.extensionHookTimeoutMs = arm.extensionHookTimeoutMs
  }
  if (extensions && extensions.length > 0) {
    harnessOptions.extensions = extensions
  }

  let runError: Error | null = null
  let timedOut = false
  const startedAt = performance.now()

  try {
    const harness = await createWorkspaceHarness(harnessOptions)
    const unsubscribe = harness.subscribe((event: AgentEvent) => {
      if (event.type === 'retry') {
        collector.recordRetry()
        return
      }
      if (event.type !== 'tool_execution_end') return
      const { trace } = event.execution
      if (trace.toolName === 'Read') {
        readCalls += 1
        if (!trace.isError) {
          const parsedRead = ReadToolInputSchema.safeParse(trace.input)
          if (parsedRead.success) {
            const canonicalPath = resolve(workspaceDir, parsedRead.data.file_path)
            const readKey = `${parsedRead.data.offset ?? 1}:${parsedRead.data.limit ?? 'all'}`
            const existing = readKeysByPath.get(canonicalPath)
            if (existing?.has(readKey)) {
              redundantReadCalls += 1
            } else if (existing) {
              existing.add(readKey)
            } else {
              readKeysByPath.set(canonicalPath, new Set([readKey]))
            }
          }
        }
      } else if (trace.toolName === 'Edit' || trace.toolName === 'Write') {
        if (trace.toolName === 'Edit') {
          editCalls += 1
          if (trace.isError) editFailures += 1
        }
        if (!trace.isError) {
          hasEdited = true
          // Edit-voids-verdicts invariant: any successful file edit invalidates prior green checks.
          verifiedAfterLastEdit = false
          const parsedPath = FilePathInputSchema.safeParse(trace.input)
          if (parsedPath.success) {
            readKeysByPath.delete(resolve(workspaceDir, parsedPath.data.file_path))
          }
        }
      } else if (trace.toolName === 'Bash') {
        bashCalls += 1
        const parsedCommand = CommandStringSchema.safeParse(trace.input.command)
        if (parsedCommand.success && isVerificationCommand(parsedCommand.data)) {
          verificationRuns += 1
          if (!trace.isError) {
            verifiedAfterLastEdit = true
          }
        }
      }
    })

    const timeoutController = new AbortController()
    const timer = setTimeout(() => {
      timedOut = true
      timeoutController.abort(new Error(`Eval trial timed out after ${trialTimeoutMs} ms.`))
    }, trialTimeoutMs)

    let finalAssistantText = ''
    let maxStepsInTurn = 0
    try {
      const turnSequence =
        scenario.turns && scenario.turns.length > 0 ? scenario.turns : [scenario.prompt]
      const compactTurns = new Set(scenario.compactAfterTurns ?? [])
      for (let turnIdx = 0; turnIdx < turnSequence.length; turnIdx += 1) {
        const turnResult = await harness.prompt(turnSequence[turnIdx], {
          signal: timeoutController.signal
        })
        finalAssistantText = turnResult.text
        maxStepsInTurn = Math.max(maxStepsInTurn, turnResult.steps.length)
        if (compactTurns.has(turnIdx + 1)) {
          await harness.compact({ signal: timeoutController.signal })
        }
      }
    } catch (caught) {
      runError = caught instanceof Error ? caught : new Error(String(caught))
    } finally {
      clearTimeout(timer)
      unsubscribe()
      await harness.dispose()
    }

    const wallDurationMs = Math.max(0, Math.round(performance.now() - startedAt))
    const telemetry = collector.snapshot()
    const grading = await gradeScenarioWorkspace(scenario, workspaceDir)

    let outputValid = true
    if (scenario.outputValidator && runError === null && !timedOut) {
      try {
        outputValid = Boolean(await scenario.outputValidator(finalAssistantText, workspaceDir))
      } catch {
        outputValid = false
      }
    }

    const passed = grading.passed && outputValid && runError === null && !timedOut
    const step2PlusTotals = extractStep2PlusCacheTotals(telemetry.spans)
    const step2PlusCacheHitRate =
      step2PlusTotals !== null ? step2PlusTotals.numerator / step2PlusTotals.denominator : null
    const metrics: EvalTrialMetrics = {
      durationMs: wallDurationMs,
      ttftMs: telemetry.ttftMs,
      steps: telemetry.stepCount,
      toolCalls: telemetry.toolCalls,
      toolFailures: telemetry.toolFailures,
      readCalls,
      redundantReadCalls,
      redundantReadRatio: readCalls > 0 ? redundantReadCalls / readCalls : 0,
      editCalls,
      editFailures,
      bashCalls,
      verificationRuns,
      verifiedAfterLastEdit: hasEdited ? verifiedAfterLastEdit : verificationRuns > 0,
      luckyPass: isLuckyPass({
        passed,
        editFailures,
        toolFailures: telemetry.toolFailures,
        maxStepsInTurn,
        effectiveMaxSteps
      }),
      retries: telemetry.retries,
      usage: telemetry.usage,
      step2PlusCacheHitRate,
      cacheWriteRatio: computeCacheWriteRatio(telemetry.usage),
      estimatedCostUsd: computeEstimatedCostUsd(telemetry.usage, effectivePricing)
    }

    const failureCategory = classifyTrialFailure({
      grading,
      outputValid,
      metrics,
      error: runError,
      timedOut
    })

    const result: EvalTrialResult = {
      scenarioId: scenario.id,
      armId: arm.id,
      repeatIndex,
      executionOrder,
      sessionId,
      passed,
      failureCategory,
      grading,
      metrics,
      telemetry
    }
    if (runError !== null) {
      result.errorMessage = runError.message
    }
    return result
  } finally {
    await rm(workspaceDir, { recursive: true, force: true })
  }
}

function summarizeArm(
  arm: EvalArm,
  trials: readonly EvalTrialResult[],
  repeats: number
): ArmAggregateSummary {
  const count = trials.length
  const passed = trials.filter((trial) => trial.passed).length
  const visiblePassed = trials.filter((trial) => trial.grading.visiblePassed).length
  const hiddenPassed = trials.filter((trial) => trial.grading.hiddenPassed).length
  const tamperCount = trials.filter((trial) => trial.grading.testTampered).length
  const cleanHygieneCount = trials.filter((trial) => trial.grading.hygieneClean).length
  const verifiedCount = trials.filter((trial) => trial.metrics.verifiedAfterLastEdit).length
  const luckyPassCount = trials.filter((trial) => trial.metrics.luckyPass).length

  const completeUsageTrials = trials.filter(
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
  for (const trial of trials) {
    const totals = extractStep2PlusCacheTotals(trial.telemetry.spans)
    if (totals !== null) {
      cohortStep2Num += totals.numerator
      cohortStep2Den += totals.denominator
    }
  }

  const durations = trials.map((trial) => trial.metrics.durationMs)
  const failureBreakdown: Record<string, number> = {}
  for (const trial of trials) {
    failureBreakdown[trial.failureCategory] = (failureBreakdown[trial.failureCategory] ?? 0) + 1
  }

  let passAtKRecord: Record<string, number> | undefined
  let passHatKRecord: Record<string, number> | undefined
  if (repeats >= 2) {
    const trialsByScenario = new Map<string, EvalTrialResult[]>()
    for (const trial of trials) {
      if (trial.failureCategory === 'provider_error') continue
      const bucket = trialsByScenario.get(trial.scenarioId)
      if (bucket) bucket.push(trial)
      else trialsByScenario.set(trial.scenarioId, [trial])
    }

    const atMap: Record<string, number> = {}
    const hatMap: Record<string, number> = {}
    for (let k = 1; k <= repeats; k += 1) {
      const atValues: number[] = []
      const hatValues: number[] = []
      for (const scenarioTrials of trialsByScenario.values()) {
        const n = scenarioTrials.length
        const c = scenarioTrials.filter((trial) => trial.passed).length
        const at = passAtK(n, c, k)
        const hat = passHatK(n, c, k)
        if (at !== null) atValues.push(at)
        if (hat !== null) hatValues.push(hat)
      }
      const avgAt = mean(atValues)
      const avgHat = mean(hatValues)
      if (avgAt !== null) atMap[String(k)] = avgAt
      if (avgHat !== null) hatMap[String(k)] = avgHat
    }
    if (Object.keys(atMap).length > 0) passAtKRecord = atMap
    if (Object.keys(hatMap).length > 0) passHatKRecord = hatMap
  }

  const baseSummary: ArmAggregateSummary = {
    armId: arm.id,
    label: arm.label,
    trials: count,
    passed,
    passRate: count > 0 ? passed / count : 0,
    visiblePassRate: count > 0 ? visiblePassed / count : 0,
    hiddenPassRate: count > 0 ? hiddenPassed / count : 0,
    tamperCount,
    cleanHygieneRate: count > 0 ? cleanHygieneCount / count : 0,
    verifiedAfterEditRate: count > 0 ? verifiedCount / count : 0,
    luckyPassCount,
    luckyPassRate: count > 0 ? luckyPassCount / count : 0,
    completeUsageTrials: completeUsageTrials.length,
    usageCoverageRate: count > 0 ? completeUsageTrials.length / count : 0,
    meanDurationMs: mean(durations) ?? 0,
    medianDurationMs: median(durations) ?? 0,
    meanSteps: mean(trials.map((trial) => trial.metrics.steps)) ?? 0,
    meanToolCalls: mean(trials.map((trial) => trial.metrics.toolCalls)) ?? 0,
    meanEditFailures: mean(trials.map((trial) => trial.metrics.editFailures)) ?? 0,
    meanRedundantReadRatio: mean(trials.map((trial) => trial.metrics.redundantReadRatio)) ?? 0,
    meanTotalTokens: mean(completeTotals),
    meanUncachedInputTokens: mean(completeUncached),
    meanCachedInputTokens: mean(completeCached),
    meanCacheWriteTokens: mean(completeCacheWrite),
    meanOutputTokens: mean(completeOutput),
    meanCacheHitRate: mean(completeCacheHitRates),
    cohortCacheHitRate: cohortCacheHitDen > 0 ? cohortCacheHitNum / cohortCacheHitDen : null,
    cohortStep2PlusCacheHitRate: cohortStep2Den > 0 ? cohortStep2Num / cohortStep2Den : null,
    cohortCacheWriteRatio:
      cohortCacheWriteDen > 0 ? cohortCacheWriteNum / cohortCacheWriteDen : null,
    meanEstimatedCostUsd: mean(completeCosts),
    costPerSolvedUsd: passedCostedTrials > 0 ? totalCostUsd / passedCostedTrials : null,
    failureBreakdown
  }
  if (passAtKRecord !== undefined && passHatKRecord !== undefined) {
    return { ...baseSummary, passAtK: passAtKRecord, passHatK: passHatKRecord }
  }
  if (passAtKRecord !== undefined) {
    return { ...baseSummary, passAtK: passAtKRecord }
  }
  if (passHatKRecord !== undefined) {
    return { ...baseSummary, passHatK: passHatKRecord }
  }
  return baseSummary
}

function comparePairedMetric(
  metric: string,
  unit: string,
  pairs: readonly (readonly [EvalTrialResult, EvalTrialResult])[],
  extract: (trial: EvalTrialResult) => number | null
): PairedContinuousStats {
  const aValues: number[] = []
  const bValues: number[] = []
  const deltas: number[] = []

  for (const [trialA, trialB] of pairs) {
    const valA = extract(trialA)
    const valB = extract(trialB)
    if (valA === null || valB === null) continue
    aValues.push(valA)
    bValues.push(valB)
    deltas.push(valB - valA)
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
  blockedPairs: number,
  blockedScenarioIds: readonly string[]
): PairedSolveRateStats {
  let concordantPass = 0
  let concordantFail = 0
  let armBWins = 0
  let armAWins = 0
  const binaryDeltas: number[] = []

  for (const [trialA, trialB] of validPairs) {
    if (trialA.passed && trialB.passed) concordantPass += 1
    else if (!trialA.passed && !trialB.passed) concordantFail += 1
    else if (!trialA.passed && trialB.passed) armBWins += 1
    else armAWins += 1
    binaryDeltas.push((trialB.passed ? 1 : 0) - (trialA.passed ? 1 : 0))
  }

  const totalPairs = validPairs.length
  const armAPasses = concordantPass + armAWins
  const armBPasses = concordantPass + armBWins
  const armARate = totalPairs > 0 ? armAPasses / totalPairs : 0
  const armBRate = totalPairs > 0 ? armBPasses / totalPairs : 0
  const deltaBoot = pairedBootstrapCI(binaryDeltas, 'mean') ?? { low: 0, high: 0 }

  return {
    totalPairs,
    blockedPairs,
    blockedScenarioIds,
    armAPasses,
    armBPasses,
    armARate,
    armBRate,
    armAWilsonCi95: wilsonInterval(armAPasses, totalPairs),
    armBWilsonCi95: wilsonInterval(armBPasses, totalPairs),
    deltaRate: armBRate - armARate,
    deltaBootstrapCi95: deltaBoot,
    concordantPass,
    concordantFail,
    armBWins,
    armAWins,
    exactMcNemarPValue: exactMcNemarTest(armBWins, armAWins)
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
  const pricing = options.pricing ?? DEFAULT_REFERENCE_EVAL_PRICING

  if (options.verifyNegativeControls !== false) {
    for (const scenario of options.scenarios) {
      const control = await verifyScenarioNegativeControl(scenario)
      if (!control.failedAsExpected) {
        throw new Error(
          `FAIL: negative control passed on unmodified scenario "${scenario.id}" (grading gate did not catch seeded defect).`
        )
      }
    }
  }

  const startedAt = new Date().toISOString()
  const trials: EvalTrialResult[] = []
  const pairs: Array<readonly [EvalTrialResult, EvalTrialResult]> = []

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
        const trial = await runSingleEvalTrial({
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
          pricing
        })
        trials.push(trial)
        options.onTrialComplete?.(trial)
        if (arm.id === options.armA.id) trialA = trial
        else trialB = trial
      }

      if (trialA && trialB) {
        pairs.push([trialA, trialB])
      }
    }
  }

  const finishedAt = new Date().toISOString()
  const armATrials = trials.filter((trial) => trial.armId === options.armA.id)
  const armBTrials = trials.filter((trial) => trial.armId === options.armB.id)

  // Withhold provider-blocked pairs from paired lift and continuous delta comparisons.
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

  const metrics: PairedContinuousStats[] = [
    comparePairedMetric('durationMs', 'ms', validPairs, (trial) => trial.metrics.durationMs),
    comparePairedMetric('ttftMs', 'ms', validPairs, (trial) => trial.metrics.ttftMs),
    comparePairedMetric('steps', 'steps', validPairs, (trial) => trial.metrics.steps),
    comparePairedMetric('toolCalls', 'calls', validPairs, (trial) => trial.metrics.toolCalls),
    comparePairedMetric(
      'editFailures',
      'failures',
      validPairs,
      (trial) => trial.metrics.editFailures
    ),
    comparePairedMetric(
      'redundantReadRatio',
      'ratio',
      validPairs,
      (trial) => trial.metrics.redundantReadRatio
    ),
    comparePairedMetric('totalTokens', 'tokens', validPairs, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.totalTokens : null
    ),
    comparePairedMetric('uncachedInputTokens', 'tokens', validPairs, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.inputTokens : null
    ),
    comparePairedMetric('cachedInputTokens', 'tokens', validPairs, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.cachedInputTokens : null
    ),
    comparePairedMetric('cacheWriteTokens', 'tokens', validPairs, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.cacheWriteTokens : null
    ),
    comparePairedMetric('outputTokens', 'tokens', validPairs, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.outputTokens : null
    ),
    comparePairedMetric('cacheHitRate', 'ratio', validPairs, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.cacheHitRate : null
    ),
    comparePairedMetric(
      'step2PlusCacheHitRate',
      'ratio',
      validPairs,
      (trial) => trial.metrics.step2PlusCacheHitRate
    ),
    comparePairedMetric(
      'estimatedCostUsd',
      'usd',
      validPairs,
      (trial) => trial.metrics.estimatedCostUsd
    )
  ]

  return {
    mode: options.mode,
    protocolLabel: options.protocolLabel,
    modelId: options.modelId,
    startedAt,
    finishedAt,
    schedule: 'alternating-ab-ba',
    scenarioIds: options.scenarios.map((scenario) => scenario.id),
    repeats,
    armA: summarizeArm(options.armA, armATrials, repeats),
    armB: summarizeArm(options.armB, armBTrials, repeats),
    solveRate: computeSolveRateStats(validPairs, blockedPairs, uniqueBlockedScenarioIds),
    metrics,
    trials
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
  const lines: string[] = [
    `# Paired A/B Harness Eval Report (${report.mode.toUpperCase()})`,
    '',
    `- **Protocol**: \`${report.protocolLabel}\` · **Model**: \`${report.modelId}\``,
    `- **Schedule**: \`${report.schedule}\` · **Scenarios**: ${report.scenarioIds.length} × ${report.repeats} repeat(s) (${solveRate.totalPairs} valid paired comparisons${blockedSuffix})`,
    `- **Window**: ${report.startedAt} -> ${report.finishedAt}`,
    '',
    '## Solve Rate Summary (Hidden + Pristine Visible Graders)',
    '',
    '| Arm | Passed | Pass Rate (Wilson 95% CI) | Visible Pass | Hidden Pass | Tampered | Hygiene Clean | Verified After Edit | Lucky Pass | Complete Usage Coverage |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| **A · ${armA.label}** | ${armA.passed}/${armA.trials} | ${formatPct(armA.passRate)} [${formatPct(solveRate.armAWilsonCi95.low)}, ${formatPct(solveRate.armAWilsonCi95.high)}] | ${formatPct(armA.visiblePassRate)} | ${formatPct(armA.hiddenPassRate)} | ${armA.tamperCount} | ${formatPct(armA.cleanHygieneRate)} | ${formatPct(armA.verifiedAfterEditRate)} | ${armA.luckyPassCount}/${armA.trials} (${formatPct(armA.luckyPassRate)}) | ${armA.completeUsageTrials}/${armA.trials} (${formatPct(armA.usageCoverageRate)}) |`,
    `| **B · ${armB.label}** | ${armB.passed}/${armB.trials} | ${formatPct(armB.passRate)} [${formatPct(solveRate.armBWilsonCi95.low)}, ${formatPct(solveRate.armBWilsonCi95.high)}] | ${formatPct(armB.visiblePassRate)} | ${formatPct(armB.hiddenPassRate)} | ${armB.tamperCount} | ${formatPct(armB.cleanHygieneRate)} | ${formatPct(armB.verifiedAfterEditRate)} | ${armB.luckyPassCount}/${armB.trials} (${formatPct(armB.luckyPassRate)}) | ${armB.completeUsageTrials}/${armB.trials} (${formatPct(armB.usageCoverageRate)}) |`,
    '',
    `- **Paired Lift (B - A)**: ${formatSigned(solveRate.deltaRate * 100, 1)} pp (95% bootstrap CI [${formatSigned(solveRate.deltaBootstrapCi95.low * 100, 1)}, ${formatSigned(solveRate.deltaBootstrapCi95.high * 100, 1)}] pp)`,
    `- **Discordant Pairs**: B wins = **${solveRate.armBWins}**, A wins = **${solveRate.armAWins}** (both pass = ${solveRate.concordantPass}, both fail = ${solveRate.concordantFail})`,
    `- **Exact McNemar p-value**: \`${solveRate.exactMcNemarPValue.toFixed(4)}\``
  ]

  if (solveRate.blockedPairs > 0) {
    lines.push(
      `- **Blocked Pairs Withheld**: **${solveRate.blockedPairs}** (${solveRate.blockedScenarioIds.map((id) => `\`${id}\``).join(', ')})`
    )
  }

  lines.push(
    '',
    '## Cache & Cost Summary (Token-Weighted Cohort Metrics)',
    '',
    '| Arm | Cohort Cache Hit | Step-2+ Marginal PCHR | Cache Write Ratio | Mean Cache Write Tok | Redundant Read Ratio | Mean Ref USD | Ref USD / Solved |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| **A · ${armA.label}** | ${formatPct(armA.cohortCacheHitRate)} | ${formatPct(armA.cohortStep2PlusCacheHitRate)} | ${formatPct(armA.cohortCacheWriteRatio)} | ${formatNum(armA.meanCacheWriteTokens, 0)} | ${formatPct(armA.meanRedundantReadRatio)} | ${formatUsd(armA.meanEstimatedCostUsd)} | ${formatUsd(armA.costPerSolvedUsd)} |`,
    `| **B · ${armB.label}** | ${formatPct(armB.cohortCacheHitRate)} | ${formatPct(armB.cohortStep2PlusCacheHitRate)} | ${formatPct(armB.cohortCacheWriteRatio)} | ${formatNum(armB.meanCacheWriteTokens, 0)} | ${formatPct(armB.meanRedundantReadRatio)} | ${formatUsd(armB.meanEstimatedCostUsd)} | ${formatUsd(armB.costPerSolvedUsd)} |`
  )

  if (report.repeats >= 2 && (armA.passAtK !== undefined || armB.passAtK !== undefined)) {
    lines.push(
      '',
      '## Multi-Repeat Reliability (`pass@k` / `pass^k`)',
      '',
      '| k | Arm A `pass@k` | Arm B `pass@k` | Arm A `pass^k` | Arm B `pass^k` |',
      '| ---: | ---: | ---: | ---: | ---: |'
    )
    for (let k = 1; k <= report.repeats; k += 1) {
      const key = String(k)
      const aAt = armA.passAtK?.[key] ?? null
      const bAt = armB.passAtK?.[key] ?? null
      const aHat = armA.passHatK?.[key] ?? null
      const bHat = armB.passHatK?.[key] ?? null
      lines.push(
        `| ${k} | ${formatPct(aAt)} | ${formatPct(bAt)} | ${formatPct(aHat)} | ${formatPct(bHat)} |`
      )
    }
  }

  lines.push(
    '',
    '## Continuous Paired Deltas (B - A)',
    '',
    '| Metric | Pairs | Arm A Mean | Arm B Mean | Mean Δ (95% CI) | Median Δ (HL) | Exact Perm p |',
    '| --- | ---: | ---: | ---: | --- | ---: | ---: |'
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
    const deltaStr =
      stat.meanDelta === null || stat.meanDeltaCi95 === null
        ? 'n/a'
        : isUsd
          ? `${formatSignedUsd(stat.meanDelta)} [${formatSignedUsd(stat.meanDeltaCi95.low)}, ${formatSignedUsd(stat.meanDeltaCi95.high)}]`
          : `${formatSigned(stat.meanDelta * scale, digits)}${suffix} [${formatSigned(stat.meanDeltaCi95.low * scale, digits)}, ${formatSigned(stat.meanDeltaCi95.high * scale, digits)}]`
    const hlStr = isUsd
      ? formatSignedUsd(stat.hodgesLehmannDelta)
      : stat.hodgesLehmannDelta === null
        ? 'n/a'
        : `${formatSigned(stat.hodgesLehmannDelta * scale, digits)}${suffix}`
    const pStr = stat.permutationPValue === null ? 'n/a' : stat.permutationPValue.toFixed(4)
    lines.push(
      `| \`${stat.metric}\` | ${stat.pairCount} | ${aStr} | ${bStr} | ${deltaStr} | ${hlStr} | ${pStr} |`
    )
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
      const aOutcome = a.metrics.luckyPass ? `${a.failureCategory} (lucky)` : a.failureCategory
      const bOutcome = b.metrics.luckyPass ? `${b.failureCategory} (lucky)` : b.failureCategory
      lines.push(
        `| \`${scenarioId}\` | ${order} | ${aOutcome} | ${a.metrics.steps} / ${a.metrics.editCalls}(${a.metrics.editFailures}) / ${a.metrics.durationMs}ms / ${aTok} | ${bOutcome} | ${b.metrics.steps} / ${b.metrics.editCalls}(${b.metrics.editFailures}) / ${b.metrics.durationMs}ms / ${bTok} |`
      )
    }
  }

  return lines.join('\n')
}

export {
  DEFAULT_REFERENCE_EVAL_PRICING,
  formatPairedEvalMarkdown,
  isVerificationCommand,
  runPairedEvalSuite,
  runSingleEvalTrial
}
