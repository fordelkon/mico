import type {
  EvalArm,
  EvalTrialResult,
  PairedContinuousStats,
  PairedEvalReport,
  PairedEvalRunOptions
} from '../contracts'
import {
  appendCheckpointTrial,
  loadCheckpointTrials,
  trialCheckpointKey
} from '../evidence/checkpoint-store'
import { verifyScenarioNegativeControl } from '../grading/grader'
import { buildEvalDisclosureManifest } from '../manifest/disclosure'
import { compareBehavioralFingerprints } from '../reliability/drift'
import { fingerprintEvalConfig } from '../shared/hash'
import { resolveReferenceEvalPricing } from '../shared/pricing'
import { benjaminiHochbergAdjust, holmBonferroniAdjust } from '../statistics/inference'
import { evaluateSprt, type SprtResult } from '../statistics/sequential'
import {
  comparePairedMetric,
  computeSolveRateStats,
  groupPairsByScenario,
  isBlockedPair,
  summarizeArm
} from './paired-aggregation'
import { runSingleEvalTrial } from './trial-scoring'

const DEFAULT_TRIAL_TIMEOUT_MS = 120_000
const DEFAULT_EVAL_MAX_STEPS = 18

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

export { runPairedEvalSuite }
