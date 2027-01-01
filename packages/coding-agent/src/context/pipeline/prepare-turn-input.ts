import type {
  ChatProviderMessage,
  ChatProviderStreamInput,
  ThinkingSelection
} from '@mico/ai-providers'
import type { ContextMeasurement, ContextProjectionSnapshot } from '@mico/protocol'
import {
  applyCalibrationToMeasurement,
  clampCalibrationFactor,
  estimatePreparedContextTokens
} from '../context-estimator'
import type { ReplayAnchors } from '../projection/replay-anchors'
import type { ProjectionTraceCollector } from '../projection/trace-collector'
import { enforceBudgetAndArchive, finalizeHistory } from './budget-enforcer'
import { type ActiveContextFold, applyMessageRangeFolds, recordRangeFoldTraces } from './folding'
import {
  computeToolPartOccurrences,
  projectToolHistory,
  type ToolContext
} from './ingest-projection'
import { computeToolBatchDistances, snipSupersededExplorations } from './snip'

interface TurnInput {
  history: readonly ChatProviderMessage[]
  prepareMessages: (
    history: readonly ChatProviderMessage[],
    mapHistoryIndex?: (originalIndex: number) => number
  ) => ChatProviderMessage[]
  toolContext?: ToolContext
  toolsAllowed?: boolean
  applicationInputBudgetTokens?: number | false
  idleTtlExpired?: boolean
  /** Monotonic model-request step index used for 2-turn hot-window observation aging. */
  stepIndex?: number
  /** Optional provider-calibrated EMA token multiplier (`[0.6, 1.8]`). */
  calibrationFactor?: number
  /** Active model-initiated `FoldContext` overlays projected without mutating durable history. */
  activeFolds?: readonly ActiveContextFold[]
  /** Explicitly trigger Pass-3 zero-LLM snip of superseded read-only explorations. */
  snipSuperseded?: boolean
  /** Session-scoped replay anchor tracker owning OpenAI Responses anchor invalidation. */
  anchors?: ReplayAnchors
  /** Optional per-part transform collector for real dynamic context projection inspection. */
  trace?: ProjectionTraceCollector
  thinkingEffort: ThinkingSelection
  signal: AbortSignal
}

interface PreparedProviderInput {
  request: ChatProviderStreamInput
  measurement: ContextMeasurement
  /** Uncalibrated heuristic token estimate for the projected request (used for EMA calibration). */
  rawEstimatedInputTokens: number
  /** Clamped EMA calibration factor applied to `measurement` (`1` when uncalibrated). */
  calibrationFactor: number
  /**
   * Estimated tokens freed during this projection by `idleTtlExpired` sweeps,
   * Pass-3 snipping, `fitObservations` eviction, or `archiveSettledWrites` relative
   * to pre-eviction projection. Compaction triggers subtract this from stale
   * `lastReportedInputTokens` watermarks.
   */
  reclaimedObservationTokens: number
  /** Full redacted dynamic context projection snapshot built for live model steps. */
  projection?: ContextProjectionSnapshot
}

/**
 * Side-effect-free candidate budget estimate: forks bounded observation latches
 * and omits `trace` and `anchors` so speculative checks never mutate live state.
 */
function estimateTurnInput(
  input: Omit<TurnInput, 'trace' | 'anchors'>
): PreparedProviderInput['measurement'] {
  const { toolContext } = input
  return prepareTurnInput({
    ...input,
    toolContext: toolContext && {
      ...toolContext,
      observations: toolContext.observations?.forkForEstimate()
    }
  }).measurement
}

/**
 * Projects accepted history into one provider request across the 5-pass working-view
 * context pipeline without mutating durable session history:
 * - Pass 1: Fold Overlays (`folding.ts`)
 * - Pass 2: Ingest, Latched Replay, CallId Folds & Idle-TTL (`ingest-projection.ts`)
 * - Pass 3: Superseded Exploration Snip (`snip.ts`)
 * - Pass 4: Budget Eviction & Write Archival (`budget-enforcer.ts`, `sawtooth-eviction.ts`, `write-archival.ts`)
 * - Pass 5: Responses Anchor Hygiene (`budget-enforcer.ts` + `ReplayAnchors`)
 */
function prepareTurnInput(input: TurnInput): PreparedProviderInput {
  input.signal.throwIfAborted()
  const observations = input.toolContext?.observations
  const effectiveFactor = clampCalibrationFactor(input.calibrationFactor)
  const trace = input.trace

  // Pass 1: Fold Overlays
  const rangeFolded = applyMessageRangeFolds(input.history, input.activeFolds, observations)
  const history = input.prepareMessages(rangeFolded.messages, rangeFolded.mapIndex)

  // Pass 2: Ingest, Latched Replay, CallId Folds & Idle-TTL
  const occurrences = computeToolPartOccurrences(history, observations)
  const batchInfo = computeToolBatchDistances(history)
  const retroactivelyMutatedIndices = new Set<number>()
  if (rangeFolded.newlyFolded) {
    retroactivelyMutatedIndices.add(0)
  }
  const idleReclaimed = { tokens: 0 }
  const archivedTracker = { count: 0 }
  const stepNewlyFoldedSpans = new Set<string>()

  const request: ChatProviderStreamInput = {
    messages: projectToolHistory(
      history,
      input.toolContext,
      input.idleTtlExpired,
      occurrences,
      retroactivelyMutatedIndices,
      batchInfo,
      input.stepIndex,
      idleReclaimed,
      input.activeFolds,
      archivedTracker,
      trace,
      stepNewlyFoldedSpans
    ),
    thinkingEffort: input.thinkingEffort,
    signal: input.signal
  }
  if (trace && rangeFolded.foldedSpans.length > 0) {
    recordRangeFoldTraces(request.messages, rangeFolded.foldedSpans, trace)
  }
  if (input.toolContext && input.toolsAllowed !== false) {
    request.tools = input.toolContext.definitions
  }

  let measurement = estimatePreparedContextTokens(request.messages, request.tools)
  const tokensAfterInitialProject = measurement.estimatedInputTokens

  // Pass 3: Superseded Exploration Snip
  if (input.snipSuperseded || input.idleTtlExpired) {
    snipSupersededExplorations(request.messages, {
      observations,
      occurrences,
      retroactivelyMutatedIndices,
      measurement,
      trace
    })
  }

  // Pass 4: Budget Eviction & Write Archival
  const budget = input.applicationInputBudgetTokens
  const rawBudget = budget
    ? effectiveFactor === 1
      ? budget
      : Math.max(1, Math.floor((budget - (budget > 8 ? 4 : 0)) / effectiveFactor))
    : undefined
  if (rawBudget !== undefined) {
    measurement = enforceBudgetAndArchive({
      request,
      initialMeasurement: measurement,
      budget: rawBudget,
      history,
      toolContext: input.toolContext,
      idleTtlExpired: input.idleTtlExpired,
      occurrences,
      retroactivelyMutatedIndices,
      batchInfo,
      stepIndex: input.stepIndex,
      activeFolds: input.activeFolds,
      archivedTracker,
      stepNewlyFoldedSpans,
      trace
    })
  }
  if (archivedTracker.count > 0) {
    measurement.archivedToolInputs = archivedTracker.count
  }

  // Pass 5: Responses Anchor Hygiene
  const shortened = finalizeHistory(
    history,
    request.messages,
    retroactivelyMutatedIndices,
    input.anchors,
    trace
  )
  if (shortened) measurement.shortenedToolResults = shortened

  const rawEstimatedInputTokens = measurement.estimatedInputTokens
  const rawReclaimed =
    idleReclaimed.tokens + Math.max(0, tokensAfterInitialProject - rawEstimatedInputTokens)
  applyCalibrationToMeasurement(measurement, effectiveFactor)
  if (budget) {
    measurement.applicationInputBudgetTokens = budget
  }
  const reclaimedObservationTokens =
    effectiveFactor === 1 ? rawReclaimed : Math.round(rawReclaimed * effectiveFactor)
  return {
    request,
    measurement,
    rawEstimatedInputTokens,
    calibrationFactor: effectiveFactor,
    reclaimedObservationTokens
  }
}

export { estimateTurnInput, prepareTurnInput }
export type { PreparedProviderInput, TurnInput }
