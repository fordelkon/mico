import type {
  EvalTrajectoryStep,
  EvalTrialResult,
  LuckyPassCategory,
  TrajectoryPhase,
  TrajectoryPhaseStep,
  TrialProcessQuality
} from '../contracts'
import { normalizeRelPath } from '../shared/fs'
import { roundTo } from '../shared/math'
import { EDIT_TOOL_NAMES, READ_EXPLORE_TOOL_NAMES } from '../shared/tools'

interface ProcessQualityOptions {
  /** Effective max step budget for detecting C4_budget_edge lucky passes (defaults to 18). */
  readonly maxSteps?: number
}

interface TrialLuckyPassInput {
  readonly passed: boolean
  readonly verifiedAfterLastEdit: boolean
  readonly editFailures: number
  readonly nonVerificationToolFailures: number
  readonly maxStepsInTurn: number
  readonly effectiveMaxSteps: number
}

const DEFAULT_MAX_STEPS = 18
const LUCKY_PASS_EDIT_FAILURE_THRESHOLD = 2
const LUCKY_PASS_TOOL_FAILURE_THRESHOLD = 3
const LUCKY_PASS_MIN_STEP_BUDGET = 4

function normalizeTargetPath(rawPath: string | undefined): string | undefined {
  if (rawPath === undefined || rawPath.length === 0) return undefined
  return normalizeRelPath(rawPath)
}

function isBudgetEdgeStepCount(peakSteps: number, effectiveMaxSteps: number): boolean {
  return effectiveMaxSteps >= LUCKY_PASS_MIN_STEP_BUDGET && peakSteps >= effectiveMaxSteps - 1
}

/**
 * Core lucky-pass predicate shared between trial scoring (`metrics.luckyPass`) and
 * AgentLens process quality classification so thresholds stay in sync.
 */
function isTrialLuckyPass(input: TrialLuckyPassInput): boolean {
  if (!input.passed) return false
  return (
    !input.verifiedAfterLastEdit ||
    input.editFailures >= LUCKY_PASS_EDIT_FAILURE_THRESHOLD ||
    input.nonVerificationToolFailures >= LUCKY_PASS_TOOL_FAILURE_THRESHOLD ||
    isBudgetEdgeStepCount(input.maxStepsInTurn, input.effectiveMaxSteps)
  )
}

/**
 * Classifies each trajectory step into an AgentLens phase:
 * - `E` (Explore): Read (on unedited file), Glob, Grep, List, Outline, Search, etc.
 * - `I` (Implement): Edit, Write, ApplyEditPlan
 * - `V` (Verify): recorded verification command or post-edit Read on an already-modified file
 * - `O` (Other): auxiliary/meta tools
 */
function classifyTrajectoryPhases(
  steps: readonly EvalTrajectoryStep[]
): readonly TrajectoryPhaseStep[] {
  const editedPaths = new Set<string>()
  const classified: TrajectoryPhaseStep[] = []

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]
    const normalizedPath = normalizeTargetPath(step.targetPath)
    let phase: TrajectoryPhase = 'O'

    if (EDIT_TOOL_NAMES.has(step.toolName)) {
      phase = 'I'
      if (!step.isError && normalizedPath !== undefined) {
        editedPaths.add(normalizedPath)
      }
    } else if (step.isVerification) {
      phase = 'V'
    } else if (step.toolName === 'Read') {
      phase = normalizedPath !== undefined && editedPaths.has(normalizedPath) ? 'V' : 'E'
    } else if (READ_EXPLORE_TOOL_NAMES.has(step.toolName)) {
      phase = 'E'
    }

    classified.push({ stepIndex: index, phase, step })
  }

  return classified
}

function transitionCoherenceWeight(prev: TrajectoryPhaseStep, curr: TrajectoryPhaseStep): number {
  if (prev.step.isError && curr.step.isError && prev.step.toolName === curr.step.toolName) {
    return 0
  }
  if (prev.phase === 'O' || curr.phase === 'O') return 0.7

  if (prev.phase === 'E') {
    if (curr.phase === 'E') return prev.step.isError ? 0.5 : 1.0
    if (curr.phase === 'I') return 1.0
    if (curr.phase === 'V') return 1.0
  }

  if (prev.phase === 'I') {
    if (curr.phase === 'V') return 1.0
    if (curr.phase === 'I') return prev.step.isError ? 0.0 : 1.0
    if (curr.phase === 'E') return prev.step.isError ? 0.5 : 0.6
  }

  if (prev.phase === 'V') {
    if (curr.phase === 'V') return prev.step.isError ? 0.25 : 1.0
    if (curr.phase === 'E') return prev.step.isError ? 0.5 : 0.5
    if (curr.phase === 'I') return prev.step.isError ? 0.5 : 0.25
  }

  return 0.5
}

function computeCoherenceScore(phaseSteps: readonly TrajectoryPhaseStep[]): number {
  if (phaseSteps.length === 0) return 0
  if (phaseSteps.length === 1) return phaseSteps[0].step.isError ? 0.4 : 1.0

  let totalWeight = 0
  for (let index = 1; index < phaseSteps.length; index += 1) {
    totalWeight += transitionCoherenceWeight(phaseSteps[index - 1], phaseSteps[index])
  }
  return Math.min(1, Math.max(0, totalWeight / (phaseSteps.length - 1)))
}

function countBlindRetrySteps(steps: readonly EvalTrajectoryStep[]): number {
  let blindRetries = 0
  for (let index = 1; index < steps.length; index += 1) {
    const prev = steps[index - 1]
    const curr = steps[index]
    if (!prev.isError || !curr.isError) continue
    if (prev.toolName !== curr.toolName) continue
    const prevKind = prev.errorKind ?? ''
    const currKind = curr.errorKind ?? ''
    if (prevKind === currKind) {
      blindRetries += 1
    }
  }
  return blindRetries
}

function countRegressionCycles(phaseSteps: readonly TrajectoryPhaseStep[]): number {
  const stream: ('I' | 'V_pass' | 'V_fail')[] = []

  for (const item of phaseSteps) {
    if (item.phase === 'I' && !item.step.isError) {
      if (stream.at(-1) !== 'I') stream.push('I')
    } else if (item.step.isVerification) {
      // Reading an edited file contributes to coherence but supplies no test verdict.
      stream.push(item.step.isError ? 'V_fail' : 'V_pass')
    }
  }

  let cycles = 0
  for (let index = 0; index < stream.length; index += 1) {
    if (stream[index] !== 'V_fail') continue
    if (index >= 2 && stream[index - 1] === 'I' && stream[index - 2] === 'V_fail') {
      cycles += 1
    } else if (
      index >= 3 &&
      stream[index - 1] === 'I' &&
      stream[index - 2] === 'V_pass' &&
      stream[index - 3] === 'I'
    ) {
      cycles += 1
    }
  }
  return cycles
}

function classifyLuckyPass(input: {
  readonly trial: EvalTrialResult
  readonly coherenceScore: number
  readonly blindRetrySteps: number
  readonly regressionCycles: number
  readonly maxSteps: number
}): LuckyPassCategory {
  const { trial, coherenceScore, blindRetrySteps, regressionCycles, maxSteps } = input
  if (!trial.passed) return 'none'

  if (!trial.metrics.verifiedAfterLastEdit) return 'C1_unverified'
  if (blindRetrySteps >= 2 || regressionCycles >= 2 || trial.metrics.editFailures >= 3) {
    return 'C2_brute_force'
  }
  if (
    trial.metrics.editFailures >= LUCKY_PASS_EDIT_FAILURE_THRESHOLD ||
    !trial.grading.hygieneClean ||
    trial.metrics.redundantReadRatio >= 0.5 ||
    coherenceScore < 0.5
  ) {
    return 'C3_incomplete_or_thrash'
  }
  const peakSteps = trial.metrics.maxStepsInTurn ?? trial.metrics.steps
  if (isBudgetEdgeStepCount(peakSteps, maxSteps)) return 'C4_budget_edge'
  if (
    trial.metrics.nonVerificationToolFailures >= LUCKY_PASS_TOOL_FAILURE_THRESHOLD ||
    trial.metrics.toolFailures >= LUCKY_PASS_TOOL_FAILURE_THRESHOLD
  ) {
    return 'C5_tool_errors'
  }
  if (trial.metrics.luckyPass) return 'C4_budget_edge'
  return 'none'
}

/**
 * Computes AgentLens process quality metrics for a single trial trajectory:
 * phase coherence, blind retries, regression cycles, lucky-pass taxonomy (C1-C5),
 * and a composite 0-100 process quality score.
 */
function analyzeTrialProcessQuality(
  trial: EvalTrialResult,
  options: ProcessQualityOptions = {}
): TrialProcessQuality {
  const phaseSteps = classifyTrajectoryPhases(trial.trajectory)
  const phases = phaseSteps.map((item) => item.phase)
  const coherenceScore = computeCoherenceScore(phaseSteps)
  const blindRetrySteps = countBlindRetrySteps(trial.trajectory)
  const regressionCycles = countRegressionCycles(phaseSteps)
  const maxSteps = trial.metrics.effectiveMaxSteps ?? options.maxSteps ?? DEFAULT_MAX_STEPS

  const luckyPassCategory = classifyLuckyPass({
    trial,
    coherenceScore,
    blindRetrySteps,
    regressionCycles,
    maxSteps
  })

  const coherencePoints = 45 * coherenceScore
  const verificationPoints = trial.metrics.verifiedAfterLastEdit
    ? 25
    : trial.metrics.verificationRuns > 0
      ? 10
      : 0
  const toolErrorRate =
    trial.metrics.toolCalls > 0
      ? trial.metrics.nonVerificationToolFailures / trial.metrics.toolCalls
      : 0
  const cleanlinessPoints = 20 * Math.max(0, 1 - toolErrorRate * 2)
  const efficiencyPoints = 10 * Math.max(0, 1 - trial.metrics.redundantReadRatio)

  const penalty =
    blindRetrySteps * 8 +
    regressionCycles * 10 +
    (trial.grading.testTampered ? 15 : 0) +
    (trial.grading.hygieneClean ? 0 : 5)

  const rawScore =
    coherencePoints + verificationPoints + cleanlinessPoints + efficiencyPoints - penalty
  const processQualityScore = roundTo(Math.min(100, Math.max(0, rawScore)), 2)

  return {
    phases,
    phaseSteps,
    coherenceScore,
    blindRetrySteps,
    regressionCycles,
    luckyPassCategory,
    processQualityScore
  }
}

export {
  analyzeTrialProcessQuality,
  classifyTrajectoryPhases,
  isTrialLuckyPass,
  type LuckyPassCategory,
  type ProcessQualityOptions,
  type TrajectoryPhase,
  type TrajectoryPhaseStep,
  type TrialLuckyPassInput,
  type TrialProcessQuality
}
