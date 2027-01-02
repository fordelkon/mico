import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { NullableUsageSummary, TelemetrySpanEnd } from '@mico/agent-core'
import { createFauxChatProvider, fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { createAgentSession } from '@mico/coding-agent'
import type { ContextMeasurement } from '@mico/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../__tests__/test-helpers'
import type {
  ArmAggregateSummary,
  EvalFailureCategory,
  EvalTrajectoryStep,
  EvalTrialResult,
  PairedEvalReport
} from '../contracts'
import { exportContextBucketsFolded, summarizeContextWaterfall } from './context-waterfall'
import { writeEvalDossier } from './dossier'
import { exportFoldedFlamegraph } from './flamegraph'
import { profileTrialTelemetry } from './span-profiler'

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

describe('eval span profiler, context waterfall, flamegraph, and failure dossier', () => {
  it('user profiles telemetry and exports folded stacks when spans run, then categories and weights are exact', () => {
    const spans: TelemetrySpanEnd[] = [
      makeSpan({
        kind: 'model_step',
        name: 'model_step:1',
        durationMs: 400,
        step: 1,
        usage: {
          inputTokens: 500,
          cachedInputTokens: 200,
          cacheWriteTokens: 100,
          outputTokens: 150,
          totalTokens: 950
        }
      }),
      makeSpan({
        kind: 'tool_execution',
        name: 'Read',
        toolName: 'Read',
        durationMs: 30
      }),
      makeSpan({
        kind: 'tool_execution',
        name: 'Bash',
        toolName: 'Bash',
        durationMs: 45
      }),
      makeSpan({
        kind: 'tool_execution',
        name: 'Edit',
        toolName: 'Edit',
        durationMs: 25
      }),
      makeSpan({
        kind: 'tool_execution',
        name: 'Bash',
        toolName: 'Bash',
        durationMs: 120
      }),
      makeSpan({
        kind: 'model_step',
        name: 'compaction',
        durationMs: 180,
        usage: {
          inputTokens: 300,
          cachedInputTokens: 600,
          cacheWriteTokens: 0,
          outputTokens: 80,
          totalTokens: 980
        }
      }),
      makeSpan({
        kind: 'model_step',
        name: 'spec-critic',
        durationMs: 100,
        status: 'error',
        errorKind: 'provider',
        usage: {
          inputTokens: 200,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 40,
          totalTokens: 240
        }
      }),
      makeSpan({
        kind: 'tool_execution',
        name: 'CallMcpTool',
        toolName: 'CallMcpTool',
        durationMs: 100
      })
    ]

    const trial = makeTrial({
      scenarioId: 'lru-cache',
      armId: 'frontier',
      failureCategory: 'passed',
      durationMs: 1000,
      bashCalls: 2,
      verificationRuns: 1,
      usage: makeUsage({
        inputTokens: 1000,
        cachedInputTokens: 800,
        cacheWriteTokens: 100,
        outputTokens: 270,
        totalTokens: 2170
      }),
      spans
    })

    const profile = profileTrialTelemetry(trial)
    expect(profile.totalSpanDurationMs).toBe(1000)
    expect(profile.dominantCategory).toBe('model_primary')
    expect(profile.categories.model_primary).toMatchObject({
      count: 1,
      durationMs: 400,
      durationShare: 0.4,
      tokens: 950
    })
    expect(profile.categories.model_compaction).toMatchObject({
      count: 1,
      durationMs: 180,
      tokens: 980
    })
    expect(profile.categories.model_critic).toMatchObject({
      count: 1,
      errorCount: 1,
      durationMs: 100,
      tokens: 240
    })
    expect(profile.categories.tool_read.durationMs).toBe(30)
    expect(profile.categories.tool_edit.durationMs).toBe(25)
    // Post-edit Bash (120ms) maps to tool_bash_verify; pre-edit Bash (45ms) maps to tool_bash_other.
    expect(profile.categories.tool_bash_verify.durationMs).toBe(120)
    expect(profile.categories.tool_bash_other.durationMs).toBe(45)
    expect(profile.categories.tool_other.durationMs).toBe(100)
    expect(profile.tokens.freshInputTokens).toBe(1100)
    expect(profile.tokens.cachedInputTokens).toBe(800)
    expect(profile.tokens.outputTokens).toBe(270)
    expect(profile.tokens.freshInputRatio).toBeCloseTo(1100 / 1900, 6)

    const report = makeReport([trial])
    const durationFolded = exportFoldedFlamegraph(report, {
      metric: 'durationMs',
      armId: 'frontier'
    })
    expect(durationFolded).toContain('frontier;lru-cache;reasoning;model_primary;ok 400')
    expect(durationFolded).toContain('frontier;lru-cache;compaction;model_compaction;ok 180')
    expect(durationFolded).toContain('frontier;lru-cache;verification;model_critic;error 100')
    expect(durationFolded).toContain('frontier;lru-cache;verify;tool_bash_verify;ok 120')
    expect(durationFolded).toContain('frontier;lru-cache;execute;tool_bash_other;ok 45')

    const tokenFolded = exportFoldedFlamegraph(report, { metric: 'tokens', armId: 'frontier' })
    expect(tokenFolded).toContain('frontier;lru-cache;reasoning;model_primary;ok 950')
    expect(tokenFolded).toContain('frontier;lru-cache;compaction;model_compaction;ok 980')
    expect(tokenFolded).not.toContain('tool_read')
  })

  it('user profiles ApplyEditPlan and verification flags when spans omit tools, then edit and verify buckets match', () => {
    const spanTrial = makeTrial({
      scenarioId: 'plan-edit-spans',
      failureCategory: 'passed',
      verificationRuns: 1,
      spans: [
        makeSpan({ kind: 'tool_execution', name: 'Bash', toolName: 'Bash', durationMs: 20 }),
        makeSpan({
          kind: 'tool_execution',
          name: 'ApplyEditPlan',
          toolName: 'ApplyEditPlan',
          durationMs: 65
        }),
        makeSpan({ kind: 'tool_execution', name: 'Bash', toolName: 'Bash', durationMs: 90 })
      ]
    })
    const spanProfile = profileTrialTelemetry(spanTrial)
    expect(spanProfile.categories.tool_edit).toMatchObject({ count: 1, durationMs: 65 })
    expect(spanProfile.categories.tool_bash_verify).toMatchObject({ count: 1, durationMs: 90 })
    expect(spanProfile.categories.tool_bash_other).toMatchObject({ count: 1, durationMs: 20 })

    // Trajectory fallback with explicit step.isVerification followed by a non-verification Bash step.
    const trajectoryTrial = makeTrial({
      scenarioId: 'plan-edit-trajectory',
      failureCategory: 'passed',
      verificationRuns: 1,
      spans: [],
      trajectory: [
        { turn: 1, step: 1, toolName: 'ApplyEditPlan', targetPath: 'src/app.ts', isError: false },
        { turn: 1, step: 2, toolName: 'Bash', isError: false, isVerification: true },
        { turn: 1, step: 3, toolName: 'Bash', isError: true }
      ]
    })
    const trajectoryProfile = profileTrialTelemetry(trajectoryTrial)
    expect(trajectoryProfile.categories.tool_edit).toMatchObject({ count: 1, errorCount: 0 })
    expect(trajectoryProfile.categories.tool_bash_verify).toMatchObject({
      count: 1,
      errorCount: 0
    })
    expect(trajectoryProfile.categories.tool_bash_other).toMatchObject({
      count: 1,
      errorCount: 1
    })

    // Synthetic trajectory without isVerification still falls back to trailing verificationRuns.
    const syntheticTrial = makeTrial({
      scenarioId: 'synthetic-trajectory',
      failureCategory: 'passed',
      verificationRuns: 1,
      spans: [],
      trajectory: [
        { turn: 1, step: 1, toolName: 'Bash', isError: false },
        { turn: 1, step: 2, toolName: 'Bash', isError: false }
      ]
    })
    const syntheticProfile = profileTrialTelemetry(syntheticTrial)
    expect(syntheticProfile.categories.tool_bash_verify.count).toBe(1)
    expect(syntheticProfile.categories.tool_bash_other.count).toBe(1)
  })

  it('user writes a failure dossier when redactHidden is enabled, then hidden logs are omitted and secrets scrubbed', async () => {
    const outDir = await createTemporaryWorkspace('mico-eval-dossier-')
    const customSecretPrefix = 'SUPER_SECRET'
    const customSecret = 'SUPER_SECRET_EVAL_TOKEN_987654'
    const bearerSecret = 'Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload1234567890'
    const hiddenAssertionMarker = 'HIDDEN_TEST_ASSERTION_LEAK_MARKER_XYZ'

    const failingTrial = makeTrial({
      scenarioId: 'sql-builder',
      armId: 'frontier',
      sessionId: 'sess-sql-fail',
      failureCategory: 'hidden_test_fail',
      visibleOutput: `Visible passed with key=${customSecret} and ${bearerSecret}`,
      hiddenOutput: `FAIL test/hidden.test.mjs: ${hiddenAssertionMarker} with ${customSecret}`
    })
    const passingTrial = makeTrial({
      scenarioId: 'lru-cache',
      armId: 'frontier',
      sessionId: 'sess-lru-pass',
      failureCategory: 'passed'
    })
    const report = makeReport([failingTrial, passingTrial])
    const diffs = new Map<string, string>([
      ['sess-sql-fail', `diff --git a/src/sql.ts b/src/sql.ts\n+// token=${customSecret}\n`]
    ])

    // 1. Redacted failures-only dossier for Proposer / training anti-cheat.
    const redactedResult = await writeEvalDossier({
      report,
      outDir: join(outDir, 'redacted'),
      scope: 'failures',
      redactHidden: true,
      redactSecrets: [customSecretPrefix, customSecret],
      diffsBySessionId: diffs
    })

    expect(redactedResult.includedTrialCount).toBe(1)
    expect(redactedResult.skippedTrialCount).toBe(1)
    expect(redactedResult.redactHidden).toBe(true)

    const trialDir = join(redactedResult.dossierDir, 'trials', 'sess-sql-fail')
    await expect(access(join(trialDir, 'grading-hidden.log'))).rejects.toThrow(/ENOENT/i)

    const [indexText, summaryText, manifestText, visibleLog, patchText, trajectoryText, spansText] =
      await Promise.all([
        readFile(redactedResult.indexPath, 'utf8'),
        readFile(redactedResult.summaryPath, 'utf8'),
        readFile(join(trialDir, 'manifest.json'), 'utf8'),
        readFile(join(trialDir, 'grading-visible.log'), 'utf8'),
        readFile(join(trialDir, 'patch.diff'), 'utf8'),
        readFile(join(trialDir, 'trajectory.jsonl'), 'utf8'),
        readFile(join(trialDir, 'telemetry-spans.json'), 'utf8')
      ])

    for (const content of [
      indexText,
      summaryText,
      manifestText,
      visibleLog,
      patchText,
      trajectoryText,
      spansText
    ]) {
      expect(content).not.toContain(customSecret)
      expect(content).not.toContain('_EVAL_TOKEN_987654')
      expect(content).not.toContain('secretpayload1234567890')
      expect(content).not.toContain(hiddenAssertionMarker)
    }

    expect(visibleLog).toContain('[REDACTED]')
    expect(patchText).toContain('[REDACTED]')
    expect(JSON.parse(indexText).trials[0].files.gradingHidden).toBeNull()
    expect(JSON.parse(manifestText).grading.hiddenRedacted).toBe(true)
    expect(summaryText).toContain('Content Failures')

    // 2. Full unredacted-hidden dossier (scope: 'all', redactHidden: false) writes grading-hidden.log while still scrubbing secrets.
    const fullResult = await writeEvalDossier({
      report,
      outDir: join(outDir, 'full'),
      scope: 'all',
      redactHidden: false,
      redactSecrets: [customSecret],
      diffsBySessionId: diffs
    })
    expect(fullResult.includedTrialCount).toBe(2)
    expect(fullResult.skippedTrialCount).toBe(0)
    const hiddenLog = await readFile(
      join(fullResult.dossierDir, 'trials', 'sess-sql-fail', 'grading-hidden.log'),
      'utf8'
    )
    expect(hiddenLog).toContain(hiddenAssertionMarker)
    expect(hiddenLog).not.toContain(customSecret)
  })

  it('user aggregates 8-bucket context waterfall when steps are measured, then peaks, means, and folded stacks match', () => {
    expect(summarizeContextWaterfall([])).toBeNull()

    const emptyMeasurement: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 0
    }
    const zeroSummary = summarizeContextWaterfall([emptyMeasurement])
    expect(zeroSummary).toEqual({
      stepsMeasured: 1,
      peakEstimatedInputTokens: 0,
      meanEstimatedInputTokens: 0,
      peakBuckets: {
        systemAndTools: 0,
        workspaceGuidance: 0,
        skillsAndMcpCatalog: 0,
        recalledMemory: 0,
        compactionCheckpoint: 0,
        conversationText: 0,
        toolObservations: 0,
        reasoning: 0
      },
      meanBuckets: {
        systemAndTools: 0,
        workspaceGuidance: 0,
        skillsAndMcpCatalog: 0,
        recalledMemory: 0,
        compactionCheckpoint: 0,
        conversationText: 0,
        toolObservations: 0,
        reasoning: 0
      },
      dominantBucket: null
    })
    if (zeroSummary === null) throw new Error('Expected zero summary')
    expect(exportContextBucketsFolded('empty-case', 'baseline', zeroSummary)).toBe('')

    const measurements: ContextMeasurement[] = [
      {
        policyId: 'unicode-heuristic-v1',
        estimatedInputTokens: 1000,
        breakdown: {
          systemAndTools: 500,
          workspaceGuidance: 100,
          skillsAndMcpCatalog: 50,
          recalledMemory: 50,
          conversationText: 200,
          toolObservations: 100,
          reasoning: 0
        }
      },
      {
        policyId: 'unicode-heuristic-v1',
        estimatedInputTokens: 2200,
        breakdown: {
          systemAndTools: 500,
          workspaceGuidance: 100,
          skillsAndMcpCatalog: 50,
          recalledMemory: 50,
          compactionCheckpoint: 300,
          conversationText: 200,
          toolObservations: 900,
          reasoning: 100
        }
      },
      {
        policyId: 'unicode-heuristic-v1',
        estimatedInputTokens: 3100,
        breakdown: {
          systemAndTools: 500,
          workspaceGuidance: 100,
          skillsAndMcpCatalog: 50,
          recalledMemory: 50,
          compactionCheckpoint: 300,
          conversationText: 300,
          toolObservations: 1600,
          reasoning: 200
        }
      }
    ]

    const summary = summarizeContextWaterfall(measurements)
    expect(summary).not.toBeNull()
    if (summary === null) throw new Error('Expected context waterfall summary')
    expect(summary.stepsMeasured).toBe(3)
    expect(summary.peakEstimatedInputTokens).toBe(3100)
    expect(summary.meanEstimatedInputTokens).toBeCloseTo(2100, 10)
    expect(summary.dominantBucket).toBe('toolObservations')
    expect(summary.peakBuckets).toEqual({
      systemAndTools: 500,
      workspaceGuidance: 100,
      skillsAndMcpCatalog: 50,
      recalledMemory: 50,
      compactionCheckpoint: 300,
      conversationText: 300,
      toolObservations: 1600,
      reasoning: 200
    })
    expect(summary.meanBuckets.systemAndTools).toBeCloseTo(500, 10)
    expect(summary.meanBuckets.compactionCheckpoint).toBeCloseTo(200, 10)
    expect(summary.meanBuckets.toolObservations).toBeCloseTo(2600 / 3, 10)
    expect(summary.meanBuckets.reasoning).toBeCloseTo(100, 10)
    const summedMeans = Object.values(summary.meanBuckets).reduce((acc, value) => acc + value, 0)
    expect(summedMeans).toBeCloseTo(summary.meanEstimatedInputTokens, 10)

    const folded = exportContextBucketsFolded('sql builder', 'frontier arm', summary)
    expect(folded.endsWith('\n')).toBe(true)
    expect(folded).toContain('frontier_arm;sql_builder;context;systemAndTools 500\n')
    expect(folded).toContain('frontier_arm;sql_builder;context;compactionCheckpoint 200\n')
    expect(folded).toContain('frontier_arm;sql_builder;context;toolObservations 867\n')
    expect(folded).toContain('frontier_arm;sql_builder;context;reasoning 100\n')
    expect(folded.trim().split('\n')).toHaveLength(8)
  })

  it('user receives context measurements when running createAgentSession, then projected and plain steps report buckets', async () => {
    const workspaceDir = await createTemporaryWorkspace('mico-waterfall-harness-')
    await writeFile(
      join(workspaceDir, 'notes.txt'),
      'Context waterfall telemetry verification payload.\n'.repeat(20),
      'utf8'
    )

    // 1. Projected path (enableObservations: true, 2 steps: Read tool call + final text).
    const projectedEvents: Array<{ measurement: ContextMeasurement; stepIndex: number }> = []
    const projectedProvider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'notes.txt' }, 'call-read-1')]),
        fauxResponse('Finished reading notes.')
      ]
    })
    const projectedSession = await createAgentSession({
      provider: projectedProvider,
      cwd: workspaceDir,
      tools: { profile: 'full' },
      policy: { approval: 'auto-approve' },
      context: {
        enableObservations: true,
        runtimeMeter: false,
        onStepContextMeasurement: (measurement, stepIndex) => {
          projectedEvents.push({ measurement, stepIndex })
        }
      }
    })
    try {
      const turn = await projectedSession.prompt('Read notes.txt and confirm.')
      expect(turn.text).toBe('Finished reading notes.')
    } finally {
      await projectedSession.dispose()
    }

    expect(projectedEvents.map((entry) => entry.stepIndex)).toEqual([1, 2])
    for (const { measurement } of projectedEvents) {
      expect(measurement.policyId).toBe('unicode-heuristic-v1')
      expect(measurement.estimatedInputTokens).toBeGreaterThan(0)
      expect(measurement.breakdown).toBeDefined()
      const b = measurement.breakdown
      if (b === undefined) throw new Error('Expected measurement breakdown')
      const total =
        b.systemAndTools +
        b.workspaceGuidance +
        b.skillsAndMcpCatalog +
        b.recalledMemory +
        (b.compactionCheckpoint ?? 0) +
        b.conversationText +
        b.toolObservations +
        b.reasoning
      expect(total).toBe(measurement.estimatedInputTokens)
    }
    expect(projectedEvents[1].measurement.breakdown?.toolObservations).toBeGreaterThan(
      projectedEvents[0].measurement.breakdown?.toolObservations ?? -1
    )

    const liveSummary = summarizeContextWaterfall(projectedEvents.map((entry) => entry.measurement))
    expect(liveSummary).not.toBeNull()
    if (liveSummary === null) throw new Error('Expected live summary')
    expect(liveSummary.stepsMeasured).toBe(2)
    expect(
      exportContextBucketsFolded('notes-read', 'frontier', liveSummary).length
    ).toBeGreaterThan(0)

    // 2. Non-projected path (lazy estimation when callback is supplied) + callback throw isolation.
    const plainEvents: Array<{ measurement: ContextMeasurement; stepIndex: number }> = []
    const plainSession = await createAgentSession({
      provider: createFauxChatProvider({ responses: [fauxResponse('Plain response.')] }),
      cwd: workspaceDir,
      tools: { profile: 'minimal' },
      policy: { approval: 'auto-approve' },
      context: {
        enableObservations: false,
        runtimeMeter: false,
        onStepContextMeasurement: (measurement, stepIndex) => {
          plainEvents.push({ measurement, stepIndex })
          throw new Error('simulated telemetry observer failure')
        }
      }
    })
    try {
      const turn = await plainSession.prompt('Hello without projection.')
      expect(turn.text).toBe('Plain response.')
    } finally {
      await plainSession.dispose()
    }

    expect(plainEvents).toHaveLength(1)
    expect(plainEvents[0].stepIndex).toBe(1)
    expect(plainEvents[0].measurement.estimatedInputTokens).toBeGreaterThan(0)
    expect(plainEvents[0].measurement.breakdown?.systemAndTools).toBeGreaterThan(0)
    expect(plainEvents[0].measurement.breakdown?.conversationText).toBeGreaterThan(0)
  })
})
