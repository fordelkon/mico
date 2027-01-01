import type { ContextMeasurement } from '@mico/protocol'

const TOKEN_CALIBRATION_MIN_FACTOR = 0.6
const TOKEN_CALIBRATION_MAX_FACTOR = 1.8
const DEFAULT_TOKEN_CALIBRATION_ALPHA = 0.3

interface UsageCalibrationState {
  readonly factor: number
  readonly samples: number
  readonly lastEstimatedTokens?: number
  readonly lastReportedInputTokens?: number
}

function createUsageCalibrationState(): UsageCalibrationState {
  return { factor: 1, samples: 0 }
}

function clampCalibrationFactor(factor: number | undefined): number {
  if (factor === undefined || !Number.isFinite(factor) || factor <= 0) return 1
  return Math.min(TOKEN_CALIBRATION_MAX_FACTOR, Math.max(TOKEN_CALIBRATION_MIN_FACTOR, factor))
}

/**
 * Updates the exponential moving average (EMA) calibration multiplier comparing
 * local heuristic estimates against provider-reported input token usage.
 * Clamped strictly to `[0.6, 1.8]` to prevent anomalous spikes from distorting budgets.
 */
function updateTokenCalibration(
  prev: UsageCalibrationState | undefined,
  estimatedTokens: number,
  reportedInputTokens: number,
  alpha = DEFAULT_TOKEN_CALIBRATION_ALPHA
): UsageCalibrationState {
  const baseline = prev ?? createUsageCalibrationState()
  if (
    !Number.isFinite(estimatedTokens) ||
    estimatedTokens <= 0 ||
    !Number.isFinite(reportedInputTokens) ||
    reportedInputTokens <= 0
  ) {
    return baseline
  }
  const observedRatio = clampCalibrationFactor(reportedInputTokens / estimatedTokens)
  const safeAlpha = Number.isFinite(alpha)
    ? Math.min(1, Math.max(0.05, alpha))
    : DEFAULT_TOKEN_CALIBRATION_ALPHA
  const nextRaw =
    baseline.samples === 0
      ? observedRatio
      : baseline.factor * (1 - safeAlpha) + observedRatio * safeAlpha
  return {
    factor: clampCalibrationFactor(nextRaw),
    samples: baseline.samples + 1,
    lastEstimatedTokens: Math.trunc(estimatedTokens),
    lastReportedInputTokens: Math.trunc(reportedInputTokens)
  }
}

function scaleCalibratedTokenCount(tokens: number, rawFactor: number | undefined): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0
  const factor = clampCalibrationFactor(rawFactor)
  return factor === 1 ? Math.round(tokens) : Math.max(1, Math.round(tokens * factor))
}

function applyCalibrationToMeasurement(
  measurement: ContextMeasurement,
  rawFactor: number | undefined
): ContextMeasurement {
  const factor = clampCalibrationFactor(rawFactor)
  if (factor === 1) return measurement
  const { breakdown, toolDefinitions } = measurement
  if (breakdown) {
    breakdown.systemAndTools = scaleCalibratedTokenCount(breakdown.systemAndTools, factor)
    breakdown.workspaceGuidance = scaleCalibratedTokenCount(breakdown.workspaceGuidance, factor)
    breakdown.skillsAndMcpCatalog = scaleCalibratedTokenCount(breakdown.skillsAndMcpCatalog, factor)
    breakdown.recalledMemory = scaleCalibratedTokenCount(breakdown.recalledMemory, factor)
    breakdown.conversationText = scaleCalibratedTokenCount(breakdown.conversationText, factor)
    breakdown.toolObservations = scaleCalibratedTokenCount(breakdown.toolObservations, factor)
    breakdown.reasoning = scaleCalibratedTokenCount(breakdown.reasoning, factor)
    if (breakdown.compactionCheckpoint !== undefined && breakdown.compactionCheckpoint > 0) {
      breakdown.compactionCheckpoint = scaleCalibratedTokenCount(
        breakdown.compactionCheckpoint,
        factor
      )
    }
    measurement.estimatedInputTokens =
      breakdown.systemAndTools +
      breakdown.workspaceGuidance +
      breakdown.skillsAndMcpCatalog +
      breakdown.recalledMemory +
      (breakdown.compactionCheckpoint ?? 0) +
      breakdown.conversationText +
      breakdown.toolObservations +
      breakdown.reasoning
  } else {
    measurement.estimatedInputTokens = scaleCalibratedTokenCount(
      measurement.estimatedInputTokens,
      factor
    )
  }
  if (toolDefinitions) {
    for (const def of toolDefinitions) {
      def.tokens = scaleCalibratedTokenCount(def.tokens, factor)
    }
  }
  return measurement
}

export {
  TOKEN_CALIBRATION_MAX_FACTOR,
  applyCalibrationToMeasurement,
  clampCalibrationFactor,
  createUsageCalibrationState,
  scaleCalibratedTokenCount,
  updateTokenCalibration
}
export type { UsageCalibrationState }
