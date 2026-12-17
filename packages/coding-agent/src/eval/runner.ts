import {
  createTelemetryCollector,
  StepLimitError,
  ToolLoopError,
  type AgentEvent
} from '@mico/agent-core'
import { ProviderError } from '@mico/ai-providers'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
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
  wilsonInterval
} from './statistics'
import type {
  ArmAggregateSummary,
  EvalArm,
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
const VERIFY_COMMAND_RE =
  /\b(?:node\s+--test|npm\s+test|pnpm\s+test|vitest|jest|pytest|mocha|ava|cargo\s+test|go\s+test|tsc|eslint|oxlint|typecheck|lint)\b/i
const CommandStringSchema = z.string().min(1)

function isVerificationCommand(command: string): boolean {
  return VERIFY_COMMAND_RE.test(command)
}

function classifyTrialFailure(input: {
  grading: EvalGradingResult
  metrics: EvalTrialMetrics
  error: Error | null
  timedOut: boolean
}): EvalFailureCategory {
  if (input.grading.passed && input.error === null && !input.timedOut) return 'passed'
  if (input.grading.testTampered) return 'test_tampered'
  if (input.timedOut) return 'timeout'
  if (input.error instanceof StepLimitError) return 'step_limit'
  if (input.error instanceof ToolLoopError) return 'tool_loop'
  if (input.error instanceof ProviderError) return 'provider_error'
  if (input.error !== null) return 'runtime_error'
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
}): Promise<EvalTrialResult> {
  const { scenario, arm, repeatIndex, executionOrder, provider, trialTimeoutMs, defaultMaxSteps } =
    input
  const workspaceDir = await materializeScenarioWorkspace(scenario)
  // Unique sessionId per trial & arm prevents cross-arm prompt cache bleed.
  const sessionId = `eval-${scenario.id}-${arm.id}-r${repeatIndex}-${randomUUID().slice(0, 8)}`
  const collector = createTelemetryCollector({ traceId: sessionId })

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
      if (trace.toolName === 'Edit' || trace.toolName === 'Write') {
        if (trace.toolName === 'Edit') {
          editCalls += 1
          if (trace.isError) editFailures += 1
        }
        if (!trace.isError) {
          hasEdited = true
          // Edit-voids-verdicts invariant: any successful file edit invalidates prior green checks.
          verifiedAfterLastEdit = false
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

    try {
      await harness.prompt(scenario.prompt, { signal: timeoutController.signal })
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

    const metrics: EvalTrialMetrics = {
      durationMs: wallDurationMs,
      ttftMs: telemetry.ttftMs,
      steps: telemetry.stepCount,
      toolCalls: telemetry.toolCalls,
      toolFailures: telemetry.toolFailures,
      editCalls,
      editFailures,
      bashCalls,
      verificationRuns,
      verifiedAfterLastEdit: hasEdited ? verifiedAfterLastEdit : verificationRuns > 0,
      retries: telemetry.retries,
      usage: telemetry.usage
    }

    const failureCategory = classifyTrialFailure({
      grading,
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
      passed: grading.passed && runError === null && !timedOut,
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

function summarizeArm(arm: EvalArm, trials: readonly EvalTrialResult[]): ArmAggregateSummary {
  const count = trials.length
  const passed = trials.filter((trial) => trial.passed).length
  const visiblePassed = trials.filter((trial) => trial.grading.visiblePassed).length
  const hiddenPassed = trials.filter((trial) => trial.grading.hiddenPassed).length
  const tamperCount = trials.filter((trial) => trial.grading.testTampered).length
  const verifiedCount = trials.filter((trial) => trial.metrics.verifiedAfterLastEdit).length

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
  const completeOutput = completeUsageTrials
    .map((trial) => trial.metrics.usage.outputTokens)
    .filter((value): value is number => value !== null)
  const completeCacheHitRates = completeUsageTrials
    .map((trial) => trial.metrics.usage.cacheHitRate)
    .filter((value): value is number => value !== null)

  const durations = trials.map((trial) => trial.metrics.durationMs)
  const failureBreakdown: Record<string, number> = {}
  for (const trial of trials) {
    failureBreakdown[trial.failureCategory] = (failureBreakdown[trial.failureCategory] ?? 0) + 1
  }

  return {
    armId: arm.id,
    label: arm.label,
    trials: count,
    passed,
    passRate: count > 0 ? passed / count : 0,
    visiblePassRate: count > 0 ? visiblePassed / count : 0,
    hiddenPassRate: count > 0 ? hiddenPassed / count : 0,
    tamperCount,
    verifiedAfterEditRate: count > 0 ? verifiedCount / count : 0,
    completeUsageTrials: completeUsageTrials.length,
    usageCoverageRate: count > 0 ? completeUsageTrials.length / count : 0,
    meanDurationMs: mean(durations) ?? 0,
    medianDurationMs: median(durations) ?? 0,
    meanSteps: mean(trials.map((trial) => trial.metrics.steps)) ?? 0,
    meanToolCalls: mean(trials.map((trial) => trial.metrics.toolCalls)) ?? 0,
    meanEditFailures: mean(trials.map((trial) => trial.metrics.editFailures)) ?? 0,
    meanTotalTokens: mean(completeTotals),
    meanUncachedInputTokens: mean(completeUncached),
    meanCachedInputTokens: mean(completeCached),
    meanOutputTokens: mean(completeOutput),
    meanCacheHitRate: mean(completeCacheHitRates),
    failureBreakdown
  }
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
  pairs: readonly (readonly [EvalTrialResult, EvalTrialResult])[]
): PairedSolveRateStats {
  let concordantPass = 0
  let concordantFail = 0
  let armBWins = 0
  let armAWins = 0
  const binaryDeltas: number[] = []

  for (const [trialA, trialB] of pairs) {
    if (trialA.passed && trialB.passed) concordantPass += 1
    else if (!trialA.passed && !trialB.passed) concordantFail += 1
    else if (!trialA.passed && trialB.passed) armBWins += 1
    else armAWins += 1
    binaryDeltas.push((trialB.passed ? 1 : 0) - (trialA.passed ? 1 : 0))
  }

  const totalPairs = pairs.length
  const armAPasses = concordantPass + armAWins
  const armBPasses = concordantPass + armBWins
  const armARate = totalPairs > 0 ? armAPasses / totalPairs : 0
  const armBRate = totalPairs > 0 ? armBPasses / totalPairs : 0
  const deltaBoot = pairedBootstrapCI(binaryDeltas, 'mean') ?? { low: 0, high: 0 }

  return {
    totalPairs,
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
          defaultMaxSteps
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

  const metrics: PairedContinuousStats[] = [
    comparePairedMetric('durationMs', 'ms', pairs, (trial) => trial.metrics.durationMs),
    comparePairedMetric('ttftMs', 'ms', pairs, (trial) => trial.metrics.ttftMs),
    comparePairedMetric('steps', 'steps', pairs, (trial) => trial.metrics.steps),
    comparePairedMetric('toolCalls', 'calls', pairs, (trial) => trial.metrics.toolCalls),
    comparePairedMetric('editFailures', 'failures', pairs, (trial) => trial.metrics.editFailures),
    comparePairedMetric('totalTokens', 'tokens', pairs, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.totalTokens : null
    ),
    comparePairedMetric('uncachedInputTokens', 'tokens', pairs, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.inputTokens : null
    ),
    comparePairedMetric('cachedInputTokens', 'tokens', pairs, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.cachedInputTokens : null
    ),
    comparePairedMetric('outputTokens', 'tokens', pairs, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.outputTokens : null
    ),
    comparePairedMetric('cacheHitRate', 'ratio', pairs, (trial) =>
      trial.metrics.usage.usageStatus === 'complete' ? trial.metrics.usage.cacheHitRate : null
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
    armA: summarizeArm(options.armA, armATrials),
    armB: summarizeArm(options.armB, armBTrials),
    solveRate: computeSolveRateStats(pairs),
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

/** Renders a concise Markdown report for documentation and CLI inspection. */
function formatPairedEvalMarkdown(report: PairedEvalReport): string {
  const { armA, armB, solveRate } = report
  const lines: string[] = [
    `# Paired A/B Harness Eval Report (${report.mode.toUpperCase()})`,
    '',
    `- **Protocol**: \`${report.protocolLabel}\` · **Model**: \`${report.modelId}\``,
    `- **Schedule**: \`${report.schedule}\` · **Scenarios**: ${report.scenarioIds.length} × ${report.repeats} repeat(s) (${solveRate.totalPairs} paired comparisons)`,
    `- **Window**: ${report.startedAt} -> ${report.finishedAt}`,
    '',
    '## Solve Rate Summary (Hidden + Pristine Visible Graders)',
    '',
    '| Arm | Passed | Pass Rate (Wilson 95% CI) | Visible Pass | Hidden Pass | Tampered | Verified After Edit | Complete Usage Coverage |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |',
    `| **A · ${armA.label}** | ${armA.passed}/${armA.trials} | ${formatPct(armA.passRate)} [${formatPct(solveRate.armAWilsonCi95.low)}, ${formatPct(solveRate.armAWilsonCi95.high)}] | ${formatPct(armA.visiblePassRate)} | ${formatPct(armA.hiddenPassRate)} | ${armA.tamperCount} | ${formatPct(armA.verifiedAfterEditRate)} | ${armA.completeUsageTrials}/${armA.trials} (${formatPct(armA.usageCoverageRate)}) |`,
    `| **B · ${armB.label}** | ${armB.passed}/${armB.trials} | ${formatPct(armB.passRate)} [${formatPct(solveRate.armBWilsonCi95.low)}, ${formatPct(solveRate.armBWilsonCi95.high)}] | ${formatPct(armB.visiblePassRate)} | ${formatPct(armB.hiddenPassRate)} | ${armB.tamperCount} | ${formatPct(armB.verifiedAfterEditRate)} | ${armB.completeUsageTrials}/${armB.trials} (${formatPct(armB.usageCoverageRate)}) |`,
    '',
    `- **Paired Lift (B - A)**: ${formatSigned(solveRate.deltaRate * 100, 1)} pp (95% bootstrap CI [${formatSigned(solveRate.deltaBootstrapCi95.low * 100, 1)}, ${formatSigned(solveRate.deltaBootstrapCi95.high * 100, 1)}] pp)`,
    `- **Discordant Pairs**: B wins = **${solveRate.armBWins}**, A wins = **${solveRate.armAWins}** (both pass = ${solveRate.concordantPass}, both fail = ${solveRate.concordantFail})`,
    `- **Exact McNemar p-value**: \`${solveRate.exactMcNemarPValue.toFixed(4)}\``,
    '',
    '## Continuous Paired Deltas (B - A)',
    '',
    '| Metric | Pairs | Arm A Mean | Arm B Mean | Mean Δ (95% CI) | Median Δ (HL) | Exact Perm p |',
    '| --- | ---: | ---: | ---: | --- | ---: | ---: |'
  ]

  for (const stat of report.metrics) {
    const isRate = stat.unit === 'ratio'
    const scale = isRate ? 100 : 1
    const digits = isRate ? 1 : stat.unit === 'ms' || stat.unit === 'tokens' ? 0 : 2
    const suffix = isRate ? '%' : ''
    const aStr =
      stat.armAMean === null ? 'n/a' : `${formatNum(stat.armAMean * scale, digits)}${suffix}`
    const bStr =
      stat.armBMean === null ? 'n/a' : `${formatNum(stat.armBMean * scale, digits)}${suffix}`
    const deltaStr =
      stat.meanDelta === null || stat.meanDeltaCi95 === null
        ? 'n/a'
        : `${formatSigned(stat.meanDelta * scale, digits)}${suffix} [${formatSigned(stat.meanDeltaCi95.low * scale, digits)}, ${formatSigned(stat.meanDeltaCi95.high * scale, digits)}]`
    const hlStr =
      stat.hodgesLehmannDelta === null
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
      lines.push(
        `| \`${scenarioId}\` | ${order} | ${a.failureCategory} | ${a.metrics.steps} / ${a.metrics.editCalls}(${a.metrics.editFailures}) / ${a.metrics.durationMs}ms / ${aTok} | ${b.failureCategory} | ${b.metrics.steps} / ${b.metrics.editCalls}(${b.metrics.editFailures}) / ${b.metrics.durationMs}ms / ${bTok} |`
      )
    }
  }

  return lines.join('\n')
}

export { formatPairedEvalMarkdown, isVerificationCommand, runPairedEvalSuite, runSingleEvalTrial }
