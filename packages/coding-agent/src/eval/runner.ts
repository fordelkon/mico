import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import {
  type AgentEvent,
  createTelemetryCollector,
  type NullableUsageSummary,
  StepLimitError,
  summarizeStepUsages,
  type TelemetrySpanEnd,
  ToolLoopError
} from '@mico/agent-core'
import { ProviderError } from '@mico/ai-providers'
import * as z from 'zod'
import {
  parseEvictionLandmarksSection,
  parsePinnedConstraintsSection
} from '../context/compaction/cut-point'
import {
  hasMaskedExitCode,
  isVerificationSuiteCommand
} from '../extensions/builtin/verification-command'
import type { WorkspaceHarnessOptions } from '../harness/types'
import { createWorkspaceHarness } from '../harness/workspace'
import { createLocalBashOperations } from '../tools/operations'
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

const CommandStringSchema = z.string().min(1)
const FilePathInputSchema = z.object({
  file_path: z.string().min(1)
})
const ToolTargetPathSchema = z.object({
  file_path: z.string().min(1).optional(),
  path: z.string().min(1).optional()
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
  return (
    pair[0].failureCategory === 'provider_error' || pair[1].failureCategory === 'provider_error'
  )
}

function normalizeTrajectoryPath(workspaceDir: string, rawPath: string): string {
  const abs = resolve(workspaceDir, rawPath)
  const rel = relative(workspaceDir, abs).replaceAll('\\', '/')
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : rawPath.replaceAll('\\', '/')
}

/** Evaluates declarative AgentAssay-style trajectory assertions against captured tool calls. */
function evaluateTrajectoryAssertions(
  trajectory: readonly EvalTrajectoryStep[],
  assertions: EvalTrajectoryAssertions,
  editFailures: number
): EvalTrajectoryCheckResult {
  const violations: string[] = []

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
  metrics: EvalTrialMetrics
  error: Error | null
  timedOut: boolean
}): EvalFailureCategory {
  if (
    input.grading.passed &&
    input.outputValid &&
    input.trajectoryValid &&
    input.error === null &&
    !input.timedOut
  ) {
    return 'passed'
  }
  if (input.grading.testTampered) return 'test_tampered'
  if (input.timedOut) return 'timeout'
  if (input.error instanceof StepLimitError) return 'step_limit'
  if (input.error instanceof ToolLoopError) return 'tool_loop'
  if (input.error instanceof ProviderError) {
    return input.error.kind === 'context_overflow' ? 'context_overflow' : 'provider_error'
  }
  if (input.error !== null) return 'runtime_error'
  if (
    input.grading.visiblePassed &&
    input.grading.hiddenPassed &&
    !input.grading.hygieneClean &&
    !input.grading.passed
  ) {
    return 'dirty_worktree'
  }
  if (input.grading.passed && !input.trajectoryValid) return 'trajectory_assertion_failed'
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
  let nonVerificationToolFailures = 0
  let hasEdited = false
  let verifiedAfterLastEdit = false
  let currentTurn = 1
  let currentStep = 0
  const trajectory: EvalTrajectoryStep[] = []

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

  const discoverGuidance = arm.discoverGuidance ?? scenario.discoverGuidance ?? false
  const discoverSkills = arm.discoverSkills ?? scenario.discoverSkills ?? false
  const approval = arm.approval ?? scenario.approval ?? 'auto-approve'
  const sandbox = arm.sandbox ?? scenario.sandbox

  const harnessOptions: WorkspaceHarnessOptions = {
    provider,
    cwd: workspaceDir,
    sessionId,
    toolProfile: arm.toolProfile ?? 'standard',
    promptPreset: arm.promptPreset ?? 'standard',
    thinkingEffort: arm.thinkingEffort ?? 'none',
    approval,
    discoverGuidance,
    discoverSkills,
    maxSteps: effectiveMaxSteps,
    telemetry: collector.context
  }
  if (sandbox !== undefined && sandbox !== 'none') {
    harnessOptions.operations = {
      bash: createLocalBashOperations({ sandbox })
    }
  }
  if (arm.cacheRetention !== undefined) harnessOptions.cacheRetention = arm.cacheRetention
  if (arm.enableObservations !== undefined) {
    harnessOptions.enableObservations = arm.enableObservations
  }
  if (arm.applicationInputBudgetTokens !== undefined) {
    harnessOptions.applicationInputBudgetTokens = arm.applicationInputBudgetTokens
  }
  if (arm.autoCompaction !== undefined) {
    harnessOptions.autoCompaction = arm.autoCompaction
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
      if (event.type === 'step_start') {
        currentStep = event.step
        return
      }
      if (event.type !== 'tool_execution_end') return
      const { trace } = event.execution

      const parsedTarget = ToolTargetPathSchema.safeParse(trace.input)
      const rawTargetPath = parsedTarget.success
        ? (parsedTarget.data.file_path ?? parsedTarget.data.path)
        : undefined
      let stepRecord: EvalTrajectoryStep = {
        turn: currentTurn,
        step: Math.max(1, currentStep),
        toolName: trace.toolName,
        isError: trace.isError
      }
      if (rawTargetPath !== undefined) {
        stepRecord = {
          ...stepRecord,
          targetPath: normalizeTrajectoryPath(workspaceDir, rawTargetPath)
        }
      }
      if (trace.errorKind !== undefined) {
        stepRecord = { ...stepRecord, errorKind: trace.errorKind }
      }
      trajectory.push(stepRecord)

      let isNormalVerificationFailure = false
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
        editCalls += 1
        if (trace.isError) editFailures += 1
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
        const isVerify = parsedCommand.success && isVerificationCommand(parsedCommand.data)
        const masked = isVerify && hasMaskedExitCode(parsedCommand.data)
        if (isVerify && !masked) {
          verificationRuns += 1
          if (!trace.isError) {
            verifiedAfterLastEdit = true
          } else {
            isNormalVerificationFailure = true
          }
        }
      }

      if (trace.isError && !isNormalVerificationFailure) {
        nonVerificationToolFailures += 1
      }
    })

    const timeoutController = new AbortController()
    const timer = setTimeout(() => {
      timedOut = true
      timeoutController.abort(new Error(`Eval trial timed out after ${trialTimeoutMs} ms.`))
    }, trialTimeoutMs)

    let finalAssistantText = ''
    let maxStepsInTurn = 0
    let compactionPinnedConstraints: number | undefined
    let compactionEvictionLandmarks: number | undefined
    let manualCompactionCount = 0
    try {
      const turnSequence =
        scenario.turns && scenario.turns.length > 0 ? scenario.turns : [scenario.prompt]
      const compactTurns = new Set(scenario.compactAfterTurns ?? [])
      for (let turnIdx = 0; turnIdx < turnSequence.length; turnIdx += 1) {
        currentTurn = turnIdx + 1
        currentStep = 0
        const turnResult = await harness.prompt(turnSequence[turnIdx], {
          signal: timeoutController.signal
        })
        finalAssistantText = turnResult.text
        maxStepsInTurn = Math.max(maxStepsInTurn, turnResult.steps.length)
        if (compactTurns.has(turnIdx + 1)) {
          const compactResult = await harness.compact({ signal: timeoutController.signal })
          if (compactResult.compacted) {
            manualCompactionCount += 1
            compactionPinnedConstraints =
              compactResult.pinnedConstraints !== undefined
                ? compactResult.pinnedConstraints.length
                : compactResult.summary !== undefined
                  ? parsePinnedConstraintsSection(compactResult.summary).length
                  : 0
            compactionEvictionLandmarks =
              compactResult.summary !== undefined
                ? parseEvictionLandmarksSection(compactResult.summary).length
                : 0
          }
        }
      }
      // Also capture preservation facts when arm.autoCompaction ran additional checkpoints.
      const compactionEntries = harness
        .getTree()
        .getBranch()
        .filter((entry) => entry.type === 'compaction')
      if (compactionEntries.length > manualCompactionCount) {
        const latestCompaction = compactionEntries.at(-1)
        if (latestCompaction !== undefined) {
          compactionPinnedConstraints =
            latestCompaction.pinnedConstraints !== undefined
              ? latestCompaction.pinnedConstraints.length
              : parsePinnedConstraintsSection(latestCompaction.summary).length
          compactionEvictionLandmarks = parseEvictionLandmarksSection(
            latestCompaction.summary
          ).length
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

    const trajectoryCheck = scenario.trajectoryAssertions
      ? evaluateTrajectoryAssertions(trajectory, scenario.trajectoryAssertions, editFailures)
      : undefined
    const trajectoryValid = trajectoryCheck ? trajectoryCheck.passed : true

    const passed =
      grading.passed && outputValid && trajectoryValid && runError === null && !timedOut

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

    const effectiveVerifiedAfterLastEdit = hasEdited ? verifiedAfterLastEdit : verificationRuns > 0
    const firstPrimaryTtft = primaryStepSpans.find(
      (span) => span.timeToFirstTokenMs !== undefined
    )?.timeToFirstTokenMs

    const baseMetrics: EvalTrialMetrics = {
      durationMs: wallDurationMs,
      ttftMs: firstPrimaryTtft ?? telemetry.ttftMs,
      steps: primaryStepSpans.length,
      compactionSteps: compactionSpans.length,
      toolCalls: telemetry.toolCalls,
      toolFailures: telemetry.toolFailures,
      nonVerificationToolFailures,
      readCalls,
      redundantReadCalls,
      redundantReadRatio: readCalls > 0 ? redundantReadCalls / readCalls : 0,
      editCalls,
      editFailures,
      bashCalls,
      verificationRuns,
      verifiedAfterLastEdit: effectiveVerifiedAfterLastEdit,
      luckyPass: isLuckyPass({
        passed,
        verifiedAfterLastEdit: effectiveVerifiedAfterLastEdit,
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
      estimatedCostUsd: computeEstimatedCostUsd(telemetry.usage, effectivePricing)
    }
    let metrics: EvalTrialMetrics = baseMetrics
    if (compactionUsage !== undefined) {
      metrics = { ...metrics, compactionUsage }
    }
    if (compactionPinnedConstraints !== undefined) {
      metrics = { ...metrics, compactionPinnedConstraints }
    }
    if (compactionEvictionLandmarks !== undefined) {
      metrics = { ...metrics, compactionEvictionLandmarks }
    }

    const failureCategory = classifyTrialFailure({
      grading,
      outputValid,
      trajectoryValid,
      metrics,
      error: runError,
      timedOut
    })

    const baseResult: EvalTrialResult = {
      scenarioId: scenario.id,
      armId: arm.id,
      repeatIndex,
      executionOrder,
      sessionId,
      passed,
      failureCategory,
      grading,
      metrics,
      trajectory,
      telemetry
    }
    const result: EvalTrialResult =
      trajectoryCheck !== undefined ? { ...baseResult, trajectoryCheck } : baseResult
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
  validTrials: readonly EvalTrialResult[],
  repeats: number,
  blockedTrials: number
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
    blockedTrials,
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
    meanSteps: mean(validTrials.map((trial) => trial.metrics.steps)) ?? 0,
    meanToolCalls: mean(validTrials.map((trial) => trial.metrics.toolCalls)) ?? 0,
    meanEditFailures: mean(validTrials.map((trial) => trial.metrics.editFailures)) ?? 0,
    meanRedundantReadRatio: mean(validTrials.map((trial) => trial.metrics.redundantReadRatio)) ?? 0,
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
    failureBreakdown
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
    else if (rateA >= 0.5) concordantPass += 1
    else concordantFail += 1
  }

  const totalPairs = validPairs.length
  const scenarioCount = pairsByScenario.size
  const armARate = scenarioCount > 0 ? (mean(scenarioRatesA) ?? 0) : 0
  const armBRate = scenarioCount > 0 ? (mean(scenarioRatesB) ?? 0) : 0

  return {
    totalPairs,
    scenarioCount,
    blockedPairs,
    blockedScenarioIds,
    armAPasses,
    armBPasses,
    armARate,
    armBRate,
    armAWilsonCi95: wilsonInterval(armARate * scenarioCount, scenarioCount),
    armBWilsonCi95: wilsonInterval(armBRate * scenarioCount, scenarioCount),
    deltaRate: armBRate - armARate,
    deltaBootstrapCi95: pairedBootstrapCI(scenarioDeltas, 'mean'),
    concordantPass,
    concordantFail,
    armBWins,
    armAWins,
    exactMcNemarPValue: exactMcNemarTest(armBWins, armAWins),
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

  // Withhold external provider-error pairs from headline summary, lift, pass@k, and paired deltas
  // (while keeping `context_overflow` as a legitimate harness outcome and retaining all raw trials).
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
  const scenarioIds = options.scenarios.map((scenario) => scenario.id)
  const pairsByScenario = groupPairsByScenario(scenarioIds, validPairs)

  const metrics: PairedContinuousStats[] = [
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

  return {
    mode: options.mode,
    protocolLabel: options.protocolLabel,
    modelId: options.modelId,
    startedAt,
    finishedAt,
    schedule: 'alternating-ab-ba',
    scenarioIds,
    repeats,
    armA: summarizeArm(options.armA, validArmATrials, repeats, blockedPairs),
    armB: summarizeArm(options.armB, validArmBTrials, repeats, blockedPairs),
    solveRate: computeSolveRateStats(
      validPairs,
      pairsByScenario,
      blockedPairs,
      uniqueBlockedScenarioIds
    ),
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
  const liftCiSuffix =
    solveRate.deltaBootstrapCi95 !== null
      ? `95% bootstrap CI [${formatSigned(solveRate.deltaBootstrapCi95.low * 100, 1)}, ${formatSigned(solveRate.deltaBootstrapCi95.high * 100, 1)}] pp`
      : '95% bootstrap CI n/a (requires >= 2 scenarios)'
  const scenarioInferenceNote =
    report.repeats >= 2 ? ` across ${solveRate.scenarioCount} scenario cluster(s)` : ''

  const lines: string[] = [
    `# Paired A/B Harness Eval Report (${report.mode.toUpperCase()})`,
    '',
    `- **Protocol**: \`${report.protocolLabel}\` · **Model**: \`${report.modelId}\``,
    `- **Schedule**: \`${report.schedule}\` · **Scenarios**: ${report.scenarioIds.length} × ${report.repeats} repeat(s) (${solveRate.totalPairs} valid paired comparisons${scenarioInferenceNote}${blockedSuffix})`,
    `- **Window**: ${report.startedAt} -> ${report.finishedAt}`,
    '',
    '## Solve Rate Summary (Hidden + Pristine Visible Graders, Valid Pairs)',
    '',
    '| Arm | Passed (Valid) | Pass Rate (Wilson 95% CI) | Visible Pass | Hidden Pass | Tampered | Hygiene Clean | Verified After Edit | Lucky Pass | Complete Usage Coverage |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| **A · ${armA.label}** | ${armA.passed}/${armA.trials} | ${formatPct(solveRate.armARate)} [${formatPct(solveRate.armAWilsonCi95.low)}, ${formatPct(solveRate.armAWilsonCi95.high)}] | ${formatPct(armA.visiblePassRate)} | ${formatPct(armA.hiddenPassRate)} | ${armA.tamperCount} | ${formatPct(armA.cleanHygieneRate)} | ${formatPct(armA.verifiedAfterEditRate)} | ${armA.luckyPassCount}/${armA.trials} (${formatPct(armA.luckyPassRate)}) | ${armA.completeUsageTrials}/${armA.trials} (${formatPct(armA.usageCoverageRate)}) |`,
    `| **B · ${armB.label}** | ${armB.passed}/${armB.trials} | ${formatPct(solveRate.armBRate)} [${formatPct(solveRate.armBWilsonCi95.low)}, ${formatPct(solveRate.armBWilsonCi95.high)}] | ${formatPct(armB.visiblePassRate)} | ${formatPct(armB.hiddenPassRate)} | ${armB.tamperCount} | ${formatPct(armB.cleanHygieneRate)} | ${formatPct(armB.verifiedAfterEditRate)} | ${armB.luckyPassCount}/${armB.trials} (${formatPct(armB.luckyPassRate)}) | ${armB.completeUsageTrials}/${armB.trials} (${formatPct(armB.usageCoverageRate)}) |`,
    '',
    `- **Paired Lift (B - A)**: ${formatSigned(solveRate.deltaRate * 100, 1)} pp (${liftCiSuffix})`,
    `- **Discordant ${report.repeats >= 2 ? 'Scenarios' : 'Pairs'}**: B wins = **${solveRate.armBWins}**, A wins = **${solveRate.armAWins}** (both pass = ${solveRate.concordantPass}, both fail = ${solveRate.concordantFail})`,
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
    `| Metric | Pairs | Arm A Mean | Arm B Mean | Mean Δ (95% CI) | Median Δ (HL) | ${permHeader} |`,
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
  evaluateTrajectoryAssertions,
  formatPairedEvalMarkdown,
  hasMaskedExitCode,
  isVerificationCommand,
  REFERENCE_EVAL_PRICING_BY_PROTOCOL,
  resolveReferenceEvalPricing,
  runPairedEvalSuite,
  runSingleEvalTrial
}
