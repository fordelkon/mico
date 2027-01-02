import { join } from 'node:path'
import type { NullableUsageSummary, TelemetrySpanEnd } from '@mico/agent-core'
import { afterEach, describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../__tests__/test-helpers'
import type {
  ArmAggregateSummary,
  EtcsovgArmDisclosure,
  EvalDisclosureManifest,
  EvalFailureCategory,
  EvalTrajectoryStep,
  EvalTrialResult,
  PairedEvalReport
} from '../contracts'
import {
  ATTRIBUTION_BY_FAILURE_CATEGORY,
  classifyFailureAttribution,
  type EvalAttributionTier,
  summarizeAttribution
} from './attribution'
import { appendCigLedgerEntry, type CigLedgerEntry, readCigLedger } from './cig-ledger'
import { compareEvalReports, formatEvalDiffMarkdown } from './report-diff'

afterEach(removeTemporaryPaths)

function makeUsage(overrides?: Partial<NullableUsageSummary>): NullableUsageSummary {
  const inputTokens = overrides?.inputTokens !== undefined ? overrides.inputTokens : 600
  const cachedInputTokens =
    overrides?.cachedInputTokens !== undefined ? overrides.cachedInputTokens : 300
  const cacheWriteTokens =
    overrides?.cacheWriteTokens !== undefined ? overrides.cacheWriteTokens : 100
  const outputTokens = overrides?.outputTokens !== undefined ? overrides.outputTokens : 200
  const totalInput =
    inputTokens !== null || cachedInputTokens !== null || cacheWriteTokens !== null
      ? (inputTokens ?? 0) + (cachedInputTokens ?? 0) + (cacheWriteTokens ?? 0)
      : null
  const totalTokens =
    overrides?.totalTokens !== undefined
      ? overrides.totalTokens
      : totalInput !== null && outputTokens !== null
        ? totalInput + outputTokens
        : null
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens: overrides?.reasoningTokens ?? null,
    totalTokens,
    totalInputTokens:
      overrides?.totalInputTokens !== undefined ? overrides.totalInputTokens : totalInput,
    cacheHitRate:
      overrides?.cacheHitRate !== undefined
        ? overrides.cacheHitRate
        : cachedInputTokens !== null && totalInput !== null && totalInput > 0
          ? cachedInputTokens / totalInput
          : null,
    stepsTotal: overrides?.stepsTotal ?? 2,
    stepsWithUsage: overrides?.stepsWithUsage ?? 2,
    stepsReportingCacheRead: overrides?.stepsReportingCacheRead ?? 2,
    stepsReportingCacheWrite: overrides?.stepsReportingCacheWrite ?? 1,
    stepsReportingReasoning: overrides?.stepsReportingReasoning ?? 0,
    usageStatus: overrides?.usageStatus ?? 'complete'
  }
}

function makeSpan(
  overrides: Partial<TelemetrySpanEnd> & Pick<TelemetrySpanEnd, 'kind' | 'name' | 'durationMs'>
): TelemetrySpanEnd {
  const base: TelemetrySpanEnd = {
    traceId: overrides.traceId ?? 'trace-1',
    spanId: overrides.spanId ?? `span-${overrides.name}-${overrides.durationMs}`,
    kind: overrides.kind,
    name: overrides.name,
    startedAtMs: overrides.startedAtMs ?? 0,
    finishedAtMs: overrides.finishedAtMs ?? overrides.durationMs,
    durationMs: overrides.durationMs,
    status: overrides.status ?? 'ok'
  }
  if (overrides.toolName !== undefined) base.toolName = overrides.toolName
  if (overrides.step !== undefined) base.step = overrides.step
  if (overrides.errorKind !== undefined) base.errorKind = overrides.errorKind
  if (overrides.usage !== undefined) base.usage = overrides.usage
  return base
}

interface TrialFixtureOptions {
  readonly scenarioId: string
  readonly armId?: string
  readonly repeatIndex?: number
  readonly sessionId?: string
  readonly failureCategory: EvalFailureCategory
  readonly durationMs?: number
  readonly luckyPass?: boolean
  readonly verificationRuns?: number
  readonly bashCalls?: number
  readonly usage?: NullableUsageSummary
  readonly estimatedCostUsd?: number | null
  readonly visibleOutput?: string
  readonly hiddenOutput?: string
  readonly spans?: readonly TelemetrySpanEnd[]
  readonly trajectory?: readonly EvalTrajectoryStep[]
  readonly errorMessage?: string
}

function makeTrial(options: TrialFixtureOptions): EvalTrialResult {
  const passed = options.failureCategory === 'passed'
  const armId = options.armId ?? 'frontier'
  const repeatIndex = options.repeatIndex ?? 0
  const sessionId = options.sessionId ?? `sess-${options.scenarioId}-${armId}-r${repeatIndex}`
  const usage = options.usage ?? makeUsage()
  const spans = options.spans ?? [
    makeSpan({
      kind: 'model_step',
      name: 'model_step:1',
      durationMs: 250,
      step: 1,
      usage: {
        inputTokens: 600,
        cachedInputTokens: 300,
        cacheWriteTokens: 100,
        outputTokens: 200,
        totalTokens: 1200
      }
    })
  ]

  const result: EvalTrialResult = {
    scenarioId: options.scenarioId,
    armId,
    repeatIndex,
    executionOrder: 'first',
    sessionId,
    passed,
    failureCategory: options.failureCategory,
    grading: {
      passed,
      visiblePassed: passed || options.failureCategory === 'hidden_test_fail',
      hiddenPassed: passed,
      testTampered: options.failureCategory === 'test_tampered',
      tamperedFiles: options.failureCategory === 'test_tampered' ? ['test/visible.test.mjs'] : [],
      modifiedFiles: ['src/app.ts'],
      strayFiles: options.failureCategory === 'dirty_worktree' ? ['tmp.log'] : [],
      hygieneClean:
        options.failureCategory !== 'dirty_worktree' && options.failureCategory !== 'test_tampered',
      durationMs: 25,
      visibleOutput: options.visibleOutput ?? 'visible grader output',
      hiddenOutput: options.hiddenOutput ?? 'hidden grader output'
    },
    metrics: {
      durationMs: options.durationMs ?? 500,
      ttftMs: 50,
      steps: 2,
      compactionSteps: 0,
      toolCalls: options.trajectory?.length ?? 1,
      toolFailures: 0,
      nonVerificationToolFailures: 0,
      readCalls: 1,
      redundantReadCalls: 0,
      redundantReadRatio: 0,
      editCalls: 1,
      editFailures: 0,
      bashCalls: options.bashCalls ?? 1,
      verificationRuns: options.verificationRuns ?? 1,
      verifiedAfterLastEdit: passed,
      luckyPass: options.luckyPass ?? false,
      retries: 0,
      usage,
      compactionCacheHitRate: null,
      step2PlusCacheHitRate: 0.5,
      crossTurnStep1CacheHitRate: null,
      cacheWriteRatio: 0.1,
      estimatedCostUsd: options.estimatedCostUsd !== undefined ? options.estimatedCostUsd : 0.01
    },
    trajectory: options.trajectory ?? [
      { turn: 1, step: 1, toolName: 'Read', targetPath: 'src/app.ts', isError: false }
    ],
    telemetry: {
      traceId: sessionId,
      durationMs: options.durationMs ?? 500,
      ttftMs: 50,
      stepCount: 1,
      stepDurationsMs: [250],
      toolCalls: 0,
      toolSuccesses: 0,
      toolFailures: 0,
      toolErrorCounts: {},
      toolDurationsMs: [],
      retries: 0,
      finishReasons: ['stop'],
      usage,
      spans
    }
  }
  if (options.errorMessage !== undefined) result.errorMessage = options.errorMessage
  return result
}

function makeArmSummary(armId: string, trials: readonly EvalTrialResult[]): ArmAggregateSummary {
  const passed = trials.filter((trial) => trial.passed).length
  const total = trials.length
  return {
    armId,
    label: armId,
    trials: total,
    blockedTrials: 0,
    passed,
    passRate: total > 0 ? passed / total : 0,
    visiblePassRate: total > 0 ? passed / total : 0,
    hiddenPassRate: total > 0 ? passed / total : 0,
    tamperCount: 0,
    cleanHygieneRate: 1,
    verifiedAfterEditRate: 1,
    luckyPassCount: trials.filter((trial) => trial.metrics.luckyPass).length,
    luckyPassRate: 0,
    completeUsageTrials: total,
    usageCoverageRate: 1,
    meanDurationMs: 500,
    medianDurationMs: 500,
    meanSteps: 2,
    meanToolCalls: 1,
    meanEditFailures: 0,
    meanRedundantReadRatio: 0,
    meanTotalTokens: 1200,
    meanUncachedInputTokens: 600,
    meanCachedInputTokens: 300,
    meanCacheWriteTokens: 100,
    meanOutputTokens: 200,
    meanCacheHitRate: 0.3,
    cohortCacheHitRate: 0.3,
    cohortStep2PlusCacheHitRate: 0.5,
    cohortCrossTurnStep1CacheHitRate: null,
    cohortCompactionCacheHitRate: null,
    cohortCacheWriteRatio: 0.1,
    meanEstimatedCostUsd: 0.01,
    costPerSolvedUsd: passed > 0 ? 0.01 : null,
    failureBreakdown: {}
  }
}

function makeReport(
  trials: readonly EvalTrialResult[],
  options?: { readonly repeats?: number; readonly armAId?: string; readonly armBId?: string }
): PairedEvalReport {
  const armAId = options?.armAId ?? 'baseline'
  const armBId = options?.armBId ?? 'frontier'
  const armATrials = trials.filter((trial) => trial.armId === armAId)
  const armBTrials = trials.filter((trial) => trial.armId === armBId)
  const scenarioIds = [...new Set(trials.map((trial) => trial.scenarioId))]
  return {
    mode: 'offline',
    protocolLabel: 'anthropic-compatible',
    modelId: 'claude-test',
    startedAt: '2026-12-23T00:00:00.000Z',
    finishedAt: '2026-12-23T00:01:00.000Z',
    schedule: 'alternating-ab-ba',
    scenarioIds,
    repeats: options?.repeats ?? 1,
    armA: makeArmSummary(armAId, armATrials),
    armB: makeArmSummary(armBId, armBTrials),
    solveRate: {
      totalPairs: Math.min(armATrials.length, armBTrials.length),
      scenarioCount: scenarioIds.length,
      blockedPairs: 0,
      blockedScenarioIds: [],
      armAPasses: armATrials.filter((trial) => trial.passed).length,
      armBPasses: armBTrials.filter((trial) => trial.passed).length,
      armARate:
        armATrials.length > 0 ? armATrials.filter((t) => t.passed).length / armATrials.length : 0,
      armBRate:
        armBTrials.length > 0 ? armBTrials.filter((t) => t.passed).length / armBTrials.length : 0,
      armAWilsonCi95: { low: 0, high: 1 },
      armBWilsonCi95: { low: 0, high: 1 },
      deltaRate: 0,
      deltaBootstrapCi95: null,
      concordantPass: 0,
      concordantFail: 0,
      armBWins: 0,
      armAWins: 0,
      exactMcNemarPValue: 1
    },
    metrics: [],
    trials
  }
}

function makeArmDisclosure(options: {
  readonly armId: string
  readonly label: string
  readonly protocolLabel: string
  readonly modelId: string
}): EtcsovgArmDisclosure {
  return {
    armId: options.armId,
    label: options.label,
    execution: {
      protocolLabel: options.protocolLabel,
      modelId: options.modelId,
      thinkingEffort: 'medium',
      hasDynamicExtensionFactory: false,
      dynamicExtensionFactoryName: null,
      dynamicExtensionFactorySha256: null,
      extensionNames: []
    },
    tool: {
      toolProfile: 'full',
      codeMode: null,
      subagents: null,
      extensionNames: []
    },
    context: {
      promptPreset: 'standard',
      cacheRetention: 'short',
      enableObservations: true,
      applicationInputBudgetTokens: null,
      autoCompaction: null,
      discoverGuidance: false,
      discoverSkills: false,
      appendSystemPromptSha256: null,
      appendSystemPromptLength: 0,
      extensionNames: []
    },
    scheduling: {
      maxSteps: 18,
      trialTimeoutMs: 120_000,
      stepStallTimeoutMs: null,
      extensionHookTimeoutMs: null,
      schedule: 'alternating-ab-ba',
      extensionNames: []
    },
    observability: {
      telemetryCollector: 'agent-core-span-collector',
      trajectoryRecording: true,
      extensionNames: []
    },
    verification: {
      extensionNames: [],
      hasVerificationGate: false,
      hasSpecCritic: false
    },
    governance: {
      approval: {
        mode: 'auto-approve',
        policyName: null,
        policySha256: null
      },
      requestedSandbox: 'none',
      resolvedSandbox: 'none',
      denyNetwork: false,
      sandboxFailClosed: false,
      extensionNames: []
    },
    layerHashes: {
      execution: 'h-exec',
      tool: 'h-tool',
      context: 'h-ctx',
      scheduling: 'h-sched',
      observability: 'h-obs',
      verification: 'h-ver',
      governance: 'h-gov'
    },
    configHash: `cfg-${options.armId}`
  }
}

function makeManifest(options: {
  readonly armAId: string
  readonly armBId: string
  readonly protocolLabel: string
  readonly modelId: string
  readonly armBModelId?: string
  readonly suiteClass?: string
  readonly scenarioDigests?: Readonly<Record<string, string>>
}): EvalDisclosureManifest {
  return {
    schemaVersion: 1,
    protocolLabel: options.protocolLabel,
    modelId: options.modelId,
    pricing: null,
    schedule: 'alternating-ab-ba',
    suiteClass: options.suiteClass ?? 'regression',
    ...(options.scenarioDigests !== undefined && { scenarioDigests: options.scenarioDigests }),
    hostFingerprint: {
      nodeVersion: 'v22.0.0',
      platform: 'darwin',
      arch: 'arm64',
      cpuCount: 8,
      totalMemoryBytes: 16_000_000_000,
      freeMemoryBytes: 8_000_000_000,
      loadAverage1m: 1,
      gitSha: 'abc1234',
      gitDirty: false,
      activeAutoSandbox: 'none',
      capturedAt: '2026-12-23T00:00:00.000Z'
    },
    armA: makeArmDisclosure({
      armId: options.armAId,
      label: 'Control',
      protocolLabel: options.protocolLabel,
      modelId: options.modelId
    }),
    armB: makeArmDisclosure({
      armId: options.armBId,
      label: 'Treatment',
      protocolLabel: options.protocolLabel,
      modelId: options.armBModelId ?? options.modelId
    }),
    layerDiff: {
      execution: options.armBModelId !== undefined && options.armBModelId !== options.modelId,
      tool: false,
      context: false,
      scheduling: false,
      observability: false,
      verification: false,
      governance: false
    },
    changedLayers:
      options.armBModelId !== undefined && options.armBModelId !== options.modelId
        ? ['execution']
        : [],
    modelChanged: options.armBModelId !== undefined && options.armBModelId !== options.modelId,
    harnessChanged: false,
    singleVariableIsolated: true,
    confoundingRisks: [],
    manifestHash: 'manifest-hash-1'
  }
}

function pairedReport(treatments: readonly EvalTrialResult[]): PairedEvalReport {
  return makeReport(
    treatments.flatMap((trial) => [
      makeTrial({
        scenarioId: trial.scenarioId,
        repeatIndex: trial.repeatIndex,
        armId: 'baseline',
        failureCategory: 'passed'
      }),
      trial
    ])
  )
}

function regressionReport(treatment: EvalTrialResult) {
  const report = pairedReport([treatment])
  const manifest = makeManifest({
    armAId: report.armA.armId,
    armBId: report.armB.armId,
    protocolLabel: report.protocolLabel,
    modelId: report.modelId,
    suiteClass: 'regression'
  })
  return { ...report, manifest }
}

describe('eval attribution, regression diff, selection optimism, and CIG ledger', () => {
  it('user classifies all 18 failure categories when summarizing attribution, then tiers and S = d * q hold', () => {
    const expectedEntries: readonly (readonly [EvalFailureCategory, EvalAttributionTier])[] = [
      ['passed', 'passed'],
      ['unmeasurable', 'infrastructure'],
      ['step_limit', 'process_control'],
      ['tool_loop', 'process_control'],
      ['edit_thrash', 'process_control'],
      ['timeout', 'process_control'],
      ['context_overflow', 'process_control'],
      ['premature_unverified', 'process_evidence'],
      ['dirty_worktree', 'process_evidence'],
      ['test_tampered', 'process_evidence'],
      ['trajectory_assertion_failed', 'process_evidence'],
      ['transcript_inconsistent', 'process_evidence'],
      ['fault_not_exercised', 'process_evidence'],
      ['visible_test_fail', 'content'],
      ['hidden_test_fail', 'content'],
      ['output_validation_failed', 'content'],
      ['provider_error', 'infrastructure'],
      ['runtime_error', 'infrastructure']
    ]

    expect(Object.keys(ATTRIBUTION_BY_FAILURE_CATEGORY)).toHaveLength(18)
    for (const [category, expectedTier] of expectedEntries) {
      expect(classifyFailureAttribution(category)).toBe(expectedTier)
    }

    // 10 trials: 3 passed, 2 process_control, 1 process_evidence, 2 content, 2 infra
    // evaluable = 8, delivered = 5 (3 passed + 2 content) -> d = 5/8 = 0.625, q = 3/5 = 0.6, S = 3/8 = 0.375
    const mixedTrials = [
      makeTrial({ scenarioId: 's1', failureCategory: 'passed' }),
      makeTrial({ scenarioId: 's2', failureCategory: 'passed' }),
      makeTrial({ scenarioId: 's3', failureCategory: 'passed' }),
      makeTrial({ scenarioId: 's4', failureCategory: 'step_limit' }),
      makeTrial({ scenarioId: 's5', failureCategory: 'tool_loop' }),
      makeTrial({ scenarioId: 's6', failureCategory: 'premature_unverified' }),
      makeTrial({ scenarioId: 's7', failureCategory: 'visible_test_fail' }),
      makeTrial({ scenarioId: 's8', failureCategory: 'hidden_test_fail' }),
      makeTrial({ scenarioId: 's9', failureCategory: 'provider_error' }),
      makeTrial({ scenarioId: 's10', failureCategory: 'runtime_error' })
    ]
    const mixed = summarizeAttribution(mixedTrials)
    expect(mixed.totalTrials).toBe(10)
    expect(mixed.evaluableTrials).toBe(8)
    expect(mixed.deliveredTrials).toBe(5)
    expect(mixed.counts).toEqual({
      passed: 3,
      process_control: 2,
      process_evidence: 1,
      content: 2,
      infrastructure: 2
    })
    expect(mixed.effectiveDeliveryRate).toBeCloseTo(0.625, 10)
    expect(mixed.conditionalQuality).toBeCloseTo(0.6, 10)
    expect(mixed.solveRate).toBeCloseTo(0.375, 10)
    expect(mixed.solveRate).toBeCloseTo(mixed.effectiveDeliveryRate * mixed.conditionalQuality, 10)
    expect(mixed.recommendedAction).toBe('fix_harness_process')

    expect(
      summarizeAttribution([makeTrial({ scenarioId: 'ok', failureCategory: 'passed' })])
        .recommendedAction
    ).toBe('all_passed')
    expect(
      summarizeAttribution([
        makeTrial({ scenarioId: 'c1', failureCategory: 'hidden_test_fail' }),
        makeTrial({ scenarioId: 'c2', failureCategory: 'visible_test_fail' }),
        makeTrial({ scenarioId: 'p1', failureCategory: 'passed' })
      ]).recommendedAction
    ).toBe('content_ceiling')
    expect(
      summarizeAttribution([
        makeTrial({ scenarioId: 'i1', failureCategory: 'provider_error' }),
        makeTrial({ scenarioId: 'i2', failureCategory: 'runtime_error' }),
        makeTrial({ scenarioId: 'c1', failureCategory: 'visible_test_fail' })
      ]).recommendedAction
    ).toBe('fix_infrastructure')
  })

  it('user compares eval reports when regressions or blowups occur, then the efficiency gate fails with reasons', () => {
    const baseline = pairedReport([
      makeTrial({
        scenarioId: 's1',
        failureCategory: 'passed',
        durationMs: 400,
        usage: makeUsage({
          inputTokens: 400,
          cachedInputTokens: 200,
          cacheWriteTokens: 0,
          outputTokens: 100
        }),
        estimatedCostUsd: 0.01
      }),
      makeTrial({
        scenarioId: 's2',
        failureCategory: 'visible_test_fail',
        durationMs: 400,
        usage: makeUsage({
          inputTokens: 400,
          cachedInputTokens: 200,
          cacheWriteTokens: 0,
          outputTokens: 100
        }),
        estimatedCostUsd: 0.01
      }),
      makeTrial({
        scenarioId: 's3',
        failureCategory: 'passed',
        durationMs: 400,
        usage: makeUsage({
          inputTokens: 400,
          cachedInputTokens: 200,
          cacheWriteTokens: 0,
          outputTokens: 100
        }),
        estimatedCostUsd: 0.01
      }),
      makeTrial({
        scenarioId: 's4',
        failureCategory: 'hidden_test_fail',
        durationMs: 400,
        usage: makeUsage({
          inputTokens: 400,
          cachedInputTokens: 200,
          cacheWriteTokens: 0,
          outputTokens: 100
        }),
        estimatedCostUsd: 0.01
      })
    ])

    const regressedCandidate = pairedReport([
      makeTrial({
        scenarioId: 's1',
        failureCategory: 'hidden_test_fail',
        durationMs: 800,
        usage: makeUsage({
          inputTokens: 1200,
          cachedInputTokens: 400,
          cacheWriteTokens: 0,
          outputTokens: 200
        }),
        estimatedCostUsd: 0.03
      }),
      makeTrial({
        scenarioId: 's2',
        failureCategory: 'passed',
        luckyPass: true,
        durationMs: 800,
        usage: makeUsage({
          inputTokens: 1200,
          cachedInputTokens: 400,
          cacheWriteTokens: 0,
          outputTokens: 200
        }),
        estimatedCostUsd: 0.03
      }),
      makeTrial({
        scenarioId: 's3',
        failureCategory: 'passed',
        durationMs: 800,
        usage: makeUsage({
          inputTokens: 1200,
          cachedInputTokens: 400,
          cacheWriteTokens: 0,
          outputTokens: 200
        }),
        estimatedCostUsd: 0.03
      }),
      makeTrial({
        scenarioId: 's4',
        failureCategory: 'hidden_test_fail',
        durationMs: 800,
        usage: makeUsage({
          inputTokens: 1200,
          cachedInputTokens: 400,
          cacheWriteTokens: 0,
          outputTokens: 200
        }),
        estimatedCostUsd: 0.03
      })
    ])

    const diff = compareEvalReports(baseline, regressedCandidate, { candidateCount: 4 })
    expect(diff.matchedPairs).toBe(4)
    expect(diff.fixedScenarios).toEqual(['s2'])
    expect(diff.regressedScenarios).toEqual(['s1'])
    expect(diff.newlyLuckyScenarios).toEqual(['s2'])
    expect(diff.unchangedPass).toEqual(['s3'])
    expect(diff.unchangedFail).toEqual(['s4'])
    expect(diff.solveRateDelta).toBeCloseTo(0, 10)
    expect(diff.tokenRatio).toBeCloseTo(1800 / 700, 5)
    expect(diff.latencyRatio).toBeCloseTo(2.0, 5)
    expect(diff.costRatio).toBeCloseTo(3.0, 5)
    expect(diff.gatePassed).toBe(false)
    expect(diff.outcome).toBe('rejected')
    expect(diff.gateReasons.length).toBe(3)
    expect(diff.selectionOptimism.lowPowerWarning).toBe(true)
    expect(diff.selectionOptimism.optimismFloor).toBeGreaterThan(0)

    const markdown = formatEvalDiffMarkdown(diff)
    expect(markdown).toContain('**FAIL**')
    expect(markdown).toContain('`s1`')
    expect(markdown).toContain('`s2`')
    expect(markdown).toContain('Selection Optimism')

    // Improved candidate with zero regressions and controlled tokens/latency passes the gate.
    const cleanCandidate = pairedReport([
      makeTrial({ scenarioId: 's1', failureCategory: 'passed', durationMs: 420 }),
      makeTrial({ scenarioId: 's2', failureCategory: 'passed', durationMs: 420 }),
      makeTrial({ scenarioId: 's3', failureCategory: 'passed', durationMs: 420 }),
      makeTrial({ scenarioId: 's4', failureCategory: 'hidden_test_fail', durationMs: 420 })
    ])
    const cleanDiff = compareEvalReports(baseline, cleanCandidate)
    expect(cleanDiff.gatePassed).toBe(true)
    expect(cleanDiff.outcome).toBe('accepted')
    expect(cleanDiff.gateReasons).toEqual([])
    expect(cleanDiff.fixedScenarios).toEqual(['s2'])
    expect(cleanDiff.solveRateDelta).toBeCloseTo(0.25, 10)
  })

  it('user compares disjoint reports when no trials match, then the gate withholds the solve rate', () => {
    const diff = compareEvalReports(
      pairedReport([makeTrial({ scenarioId: 'left', failureCategory: 'passed' })]),
      pairedReport([makeTrial({ scenarioId: 'right', failureCategory: 'passed' })])
    )
    expect(diff.gatePassed).toBe(false)
    expect(diff.matchedPairs).toBe(0)
    expect(diff.solveRateDelta).toBeNull()
    expect(formatEvalDiffMarkdown(diff)).toContain('withheld')
    expect(formatEvalDiffMarkdown(diff)).not.toContain('all_passed')
  })

  it('user compares reports when a control is missing, then the remaining trial cannot count as a pass', () => {
    const treatment = makeTrial({ scenarioId: 's1', failureCategory: 'passed' })
    const diff = compareEvalReports(pairedReport([treatment]), makeReport([treatment]))
    expect(diff.gatePassed).toBe(false)
    expect(diff.matchedPairs).toBe(0)
    expect(diff.gateReasons.join(' ')).toContain('s1')
  })

  it('user compares reports when both omit a planned repeat, then the gate rejects the truncated cohort', () => {
    const report = pairedReport([makeTrial({ scenarioId: 's1', failureCategory: 'passed' })])
    const truncated = { ...report, repeats: 3 }
    const diff = compareEvalReports(truncated, truncated)
    expect(diff.gatePassed).toBe(false)
    expect(diff.gateReasons.join(' ')).toContain('expected 3')
    const stopped = {
      ...truncated,
      sprtSummary: {
        decision: 'PASS' as const,
        samplesUsed: 1,
        logLikelihoodRatio: 4,
        lowerBound: -3,
        upperBound: 3
      }
    }
    const complete = compareEvalReports(stopped, stopped)
    expect(complete.gatePassed).toBe(true)
    expect(complete.selectionOptimism.minRepeats).toBe(1)
  })

  it.each(['baseline', 'frontier'])(
    'user compares reports when the %s arm is duplicated, then only unique pairs enter diagnostics',
    (armId) => {
      const report = pairedReport(
        ['ok', 'duplicate'].map((scenarioId) =>
          makeTrial({ scenarioId, failureCategory: 'passed' })
        )
      )
      const duplicate = makeTrial({ scenarioId: 'duplicate', armId, failureCategory: 'passed' })
      const diff = compareEvalReports(report, { ...report, trials: [...report.trials, duplicate] })
      expect(diff.gatePassed).toBe(false)
      expect(diff.gateReasons.join(' ')).toContain('duplicate')
      expect(diff.entries.map((entry) => entry.scenarioId)).toEqual(['ok'])
      expect(diff.candidateSolveRate).toBeNull()
      expect(diff.tokenRatio).toBeNull()
    }
  )

  it.each(['provider_error', 'unmeasurable', 'runtime_error'] as const)(
    'user compares reports when a control has %s, then the blocked pair cannot count as a fix',
    (failureCategory) => {
      const before = makeReport([
        makeTrial({ scenarioId: 's1', armId: 'baseline', failureCategory }),
        makeTrial({ scenarioId: 's1', failureCategory: 'hidden_test_fail' })
      ])
      const after = pairedReport([makeTrial({ scenarioId: 's1', failureCategory: 'passed' })])
      const diff = compareEvalReports(before, after)
      expect(diff.gatePassed).toBe(false)
      expect(diff.gateReasons.join(' ')).toContain(failureCategory)
      expect(diff.fixedScenarios).toEqual([])
    }
  )

  it('user compares runs when network isolation changes, then the gate withholds the headline result', () => {
    const trial = makeTrial({ scenarioId: 's1', failureCategory: 'passed' })
    const before = pairedReport([
      { ...trial, metrics: { ...trial.metrics, networkIsolated: true } }
    ])
    const after = pairedReport([
      { ...trial, metrics: { ...trial.metrics, networkIsolated: false } }
    ])
    const diff = compareEvalReports(before, after)
    expect(diff.gatePassed).toBe(false)
    expect(diff.solveRateDelta).toBeNull()
    expect(diff.gateReasons.join(' ')).toContain('network isolation')
  })

  it('user compares reports when protocols differ, then the gate identifies the incompatible protocols', () => {
    const report = pairedReport([makeTrial({ scenarioId: 's1', failureCategory: 'passed' })])
    const diff = compareEvalReports(report, { ...report, protocolLabel: 'openai-compatible' })
    expect(diff.gatePassed).toBe(false)
    expect(diff.gateReasons.join(' ')).toContain('openai-compatible')
  })

  it('user compares models when scenario content changes under the same ID, then the gate identifies the drift', () => {
    const report = pairedReport([makeTrial({ scenarioId: 's1', failureCategory: 'passed' })])
    const manifest = makeManifest({
      armAId: 'baseline',
      armBId: 'frontier',
      protocolLabel: report.protocolLabel,
      modelId: report.modelId,
      armBModelId: 'alternate-model'
    })
    const baseline = { ...report, manifest: { ...manifest, scenarioDigests: { s1: 'v1' } } }
    const candidate = { ...report, manifest: { ...manifest, scenarioDigests: { s1: 'v2' } } }
    const diff = compareEvalReports(baseline, candidate)
    expect(diff.gatePassed).toBe(false)
    expect(diff.gateReasons.join(' ')).toContain('s1')
    expect(diff.matchedPairs).toBe(0)
    const modelComparison = compareEvalReports(report, baseline)
    expect(modelComparison.gatePassed).toBe(false)
    expect(modelComparison.gateReasons.join(' ')).toContain('manifest')
    expect(formatEvalDiffMarkdown(modelComparison)).toContain('alternate-model')
  })

  it('user compares reports when only one has a manifest, then promotion is inconclusive', () => {
    const trial = makeTrial({ scenarioId: 's1', failureCategory: 'passed' })
    const report = regressionReport(trial)
    const legacy = compareEvalReports(report, pairedReport([trial]))
    expect(legacy.outcome).toBe('inconclusive')
    expect(legacy.solveRateDelta).toBeNull()
    const updated = { ...report, manifest: { ...report.manifest, scenarioDigests: { s1: 'v1' } } }
    expect(compareEvalReports(report, updated).gateReasons.join(' ')).toContain('digest')
  })

  it('user compares arms when only the treatment model changes, then only control remains comparable', () => {
    const report = regressionReport(makeTrial({ scenarioId: 's1', failureCategory: 'passed' }))
    const { armB } = report.manifest
    const changed = { ...armB, execution: { ...armB.execution, modelId: 'new-model' } }
    const next = { ...report, manifest: { ...report.manifest, armB: changed } }
    const diff = compareEvalReports(report, next)
    expect(diff.outcome).toBe('inconclusive')
    expect(diff.solveRateDelta).toBeNull()
    expect(diff.gateReasons.join(' ')).toContain('new-model')
    expect(compareEvalReports(report, next, { arm: 'armA' }).gatePassed).toBe(true)
  })

  it.each(['maxSteps', 'trialTimeoutMs', 'stepStallTimeoutMs'] as const)(
    'user reviews experiments when %s changes, then the gate withholds the gain',
    (field) => {
      const report = regressionReport(makeTrial({ scenarioId: 's1', failureCategory: 'passed' }))
      const { armB } = report.manifest
      const changed = { ...armB, scheduling: { ...armB.scheduling, [field]: 60 } }
      const diff = compareEvalReports(report, {
        ...report,
        manifest: { ...report.manifest, armB: changed }
      })
      expect(diff.gateReasons.join(' ')).toContain(field)
      expect(diff.solveRateDelta).toBeNull()
    }
  )

  it('user reviews a regression when a verified pass turns lucky, then a flat score cannot pass', () => {
    const clean = makeTrial({ scenarioId: 's1', failureCategory: 'passed' })
    const lucky = makeTrial({ scenarioId: 's1', failureCategory: 'passed', luckyPass: true })
    const before = regressionReport(clean)
    const after = { ...pairedReport([lucky]), manifest: before.manifest }
    const diff = compareEvalReports(before, after)
    expect(diff.outcome).toBe('rejected')
    expect(diff.gateReasons.join(' ')).toContain('s1')
    expect(diff.solveRateDelta).toBe(0)
    const manifest = { ...before.manifest, suiteClass: 'capability' }
    expect(compareEvalReports({ ...before, manifest }, { ...after, manifest }).gatePassed).toBe(
      true
    )
    const failed = makeTrial({ scenarioId: 's1', failureCategory: 'hidden_test_fail' })
    expect(
      compareEvalReports({ ...pairedReport([failed]), manifest: before.manifest }, after).gatePassed
    ).toBe(true)
  })

  it('user compares runs when the selected arm drops an injected fault, then a skipped challenge cannot earn a gain', () => {
    const before = regressionReport(
      makeTrial({ scenarioId: 's1', failureCategory: 'fault_not_exercised' })
    )
    const after = regressionReport(makeTrial({ scenarioId: 's1', failureCategory: 'passed' }))
    const { armB } = before.manifest
    const tool = { ...armB.tool, faultRulesSha256: 'required-fault' }
    for (const config of [
      { ...armB, tool },
      { ...armB, scenarioOverrides: { s1: { tool } } }
    ]) {
      const diff = compareEvalReports(
        { ...before, manifest: { ...before.manifest, armB: config } },
        after
      )
      expect(diff.outcome).toBe('inconclusive')
      expect(diff.fixedScenarios).toEqual([])
      expect(diff.gateReasons.join(' ')).toContain('fault rules')
    }
  })

  it('user compares a passing trial when hidden tests contradict it, then it cannot count as a fix', () => {
    const before = pairedReport([
      makeTrial({ scenarioId: 's1', failureCategory: 'hidden_test_fail' })
    ])
    const trial = makeTrial({ scenarioId: 's1', failureCategory: 'passed' })
    const after = pairedReport([{ ...trial, grading: { ...trial.grading, hiddenPassed: false } }])
    expect(compareEvalReports(before, after)).toMatchObject({
      outcome: 'inconclusive',
      fixedScenarios: []
    })
  })

  it('user compares runs when sandbox failure policies differ, then no gain is published', () => {
    const report = regressionReport(makeTrial({ scenarioId: 's1', failureCategory: 'passed' }))
    const { armB } = report.manifest
    const changed = { ...armB, governance: { ...armB.governance, sandboxFailClosed: true } }
    const diff = compareEvalReports(report, {
      ...report,
      manifest: { ...report.manifest, armB: changed }
    })
    expect(diff.solveRateDelta).toBeNull()
    expect(diff.gateReasons.join(' ')).toContain('sandbox')
  })

  it('user reviews incomplete usage when one pair lacks tokens, then the gate reports coverage', () => {
    const first = makeTrial({ scenarioId: 's1', failureCategory: 'passed' })
    const second = makeTrial({ scenarioId: 's2', failureCategory: 'passed' })
    const partial = makeTrial({
      scenarioId: 's2',
      failureCategory: 'passed',
      usage: makeUsage({ usageStatus: 'partial', totalTokens: 20 }),
      estimatedCostUsd: null
    })
    const after = pairedReport([first, partial])
    const diff = compareEvalReports(pairedReport([first, second]), after)
    expect(diff.gatePassed).toBe(false)
    expect(diff.outcome).toBe('inconclusive')
    expect(diff.tokenRatio).toBeNull()
    expect(diff.costRatio).toBeNull()
    expect(diff.latencyRatio).toBe(1)
    expect(diff.resourceCoverage).toEqual({ tokens: 1, latency: 2, cost: 1 })
    expect(formatEvalDiffMarkdown(diff)).toContain('tokens=1/2')
    const failed = makeTrial({ scenarioId: 's2', failureCategory: 'hidden_test_fail' })
    const gain = compareEvalReports(pairedReport([first, failed]), after)
    expect(gain.outcome).toBe('accepted')
    expect(gain.tokenRatio).toBeNull()
    const loss = compareEvalReports(after, pairedReport([first, failed]))
    expect(loss.outcome).toBe('rejected')
  })

  it('user compares runs when baseline latency is zero, then an undefined ratio cannot pass', () => {
    const baseline = makeTrial({ scenarioId: 's1', failureCategory: 'passed', durationMs: 0 })
    const candidate = makeTrial({ scenarioId: 's1', failureCategory: 'passed' })
    const diff = compareEvalReports(pairedReport([baseline]), pairedReport([candidate]))
    expect(diff.latencyRatio).toBeNull()
    expect(diff.outcome).toBe('inconclusive')
    expect(diff.gateReasons.join(' ')).toContain('Latency')
  })

  it('user compares a slower run when gain is exactly five points, then the latency exemption applies', () => {
    const run = (passed: number, durationMs: number) =>
      pairedReport(
        Array.from({ length: 20 }, (_, index) =>
          makeTrial({
            scenarioId: `task-${index}`,
            failureCategory: index < passed ? 'passed' : 'hidden_test_fail',
            durationMs
          })
        )
      )
    const diff = compareEvalReports(run(2, 100), run(3, 300))
    expect(diff.outcome).toBe('accepted')
    expect(diff.solveRateDelta).toBe(0.05)
    expect(diff.latencyRatio).toBe(3)
  })

  it('user appends CIG ledger entries when recording causal experiments, then JSONL persists atomically', async () => {
    const dir = await createTemporaryWorkspace('mico-cig-ledger-')
    const ledgerPath = join(dir, 'nested', 'cig-ledger.jsonl')

    expect(await readCigLedger(ledgerPath)).toEqual([])

    const first: CigLedgerEntry = {
      id: 'exp-001',
      timestamp: '2026-12-23T09:00:00.000Z',
      hypothesis: 'Adding symbol-level PlanFence reduces stale edits on multi-file tasks',
      intervention: 'Enable PlanFence v2 snippetSha256 verification',
      gitSha: 'abc1234',
      evidence: ['eval-run-1.json', 'dossier/SUMMARY.md'],
      outcome: 'accepted',
      metricsSummary: {
        solveRateDelta: 0.1,
        tokenRatio: 0.94,
        latencyRatio: 1.02,
        costRatio: 0.92,
        effectiveDeliveryRate: 0.95,
        conditionalQuality: 0.9,
        regressedCount: 0
      }
    }
    const second: CigLedgerEntry = {
      id: 'exp-002',
      timestamp: '2026-12-23T10:00:00.000Z',
      hypothesis: 'Raising compaction threshold increases cache hit rate without regression',
      intervention: 'Set autoCompaction threshold to 0.85',
      gitSha: 'def5678',
      evidence: ['eval-run-2.json'],
      outcome: 'rejected',
      metricsSummary: {
        solveRateDelta: -0.05,
        tokenRatio: 1.4,
        latencyRatio: 1.3,
        regressedCount: 1
      }
    }

    const incomplete = compareEvalReports(makeReport([]), makeReport([]))
    const third: CigLedgerEntry = {
      ...second,
      id: 'exp-003',
      evidence: incomplete.gateReasons,
      metricsSummary: {
        solveRateDelta: incomplete.solveRateDelta,
        tokenRatio: incomplete.tokenRatio,
        latencyRatio: incomplete.latencyRatio
      }
    }
    await appendCigLedgerEntry(ledgerPath, first)
    await appendCigLedgerEntry(ledgerPath, second)
    await appendCigLedgerEntry(ledgerPath, third)

    const loaded = await readCigLedger(ledgerPath)
    expect(loaded).toEqual([first, second, third])
    expect(loaded[2].metricsSummary.solveRateDelta).toBeNull()
  })
})
