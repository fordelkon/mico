import type {
  ChatProviderMessage,
  ChatProviderStreamInput,
  ThinkingSelection
} from '@mico/ai-providers'
import type { ContextMeasurement, ContextProjectionSnapshot } from '@mico/protocol'
import { applyCalibrationToMeasurement, clampCalibrationFactor } from '../budget/calibration'
import { estimatePreparedContextTokens } from '../budget/estimator'
import { type ReplayAnchors, stripOpenAIResponsesAnchors } from '../replay-anchors'
import type { ProjectionTraceCollector } from '../trace-collector'
import { fitObservations } from './eviction'
import type { ActiveContextFold } from './folding'
import {
  projectToolHistory,
  type ToolContext,
  type ToolHistoryProjection
} from './ingest-projection'
import { snipSupersededExplorations } from './snip'
import { archiveSettledWrites } from './write-archival'

interface TurnInput {
  history: readonly ChatProviderMessage[]
  prepareMessages: (history: readonly ChatProviderMessage[]) => ChatProviderMessage[]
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
  /** Explicitly trigger Pass-2 zero-LLM snip of superseded read-only explorations. */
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
   * Pass-2 snipping, `fitObservations` eviction, or `archiveSettledWrites` relative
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

/** Pass 3: reduce ordinary observations first, then archive successful write inputs. */
function enforceBudgetAndArchive(
  request: ChatProviderStreamInput,
  measurement: ContextMeasurement,
  budget: number,
  projection: ToolHistoryProjection
): ContextMeasurement {
  fitObservations(request.messages, measurement, budget, projection)
  const { observations, retroactivelyMutatedIndices, trace } = projection
  const deficit = measurement.estimatedInputTokens - budget
  if (deficit <= 0 || !observations) return measurement

  const archived = archiveSettledWrites(request.messages, observations, deficit, {
    onArchivedMessageIndex: (index) => retroactivelyMutatedIndices.add(index),
    trace
  })
  if (!archived) return measurement
  projection.archivedToolInputs += archived
  // Archival only changes assistant arguments. Keep the settled tool views and
  // their original transform provenance, including receipts created this step.
  return estimatePreparedContextTokens(request.messages, request.tools)
}

/**
 * Pass 4 — OpenAI Responses anchor hygiene and shortened-part accounting.
 * Only strips a Responses anchor when earlier history was retroactively mutated
 * or when `anchors` already recorded that `responseId` as invalidated.
 */
function finalizeHistory(
  history: readonly ChatProviderMessage[],
  projected: ChatProviderMessage[],
  retroactivelyMutatedIndices: ReadonlySet<number>,
  anchors?: ReplayAnchors,
  trace?: ProjectionTraceCollector
): number {
  let shortened = 0
  let firstMutatedIndex: number | undefined
  for (let index = 0; index < projected.length; index++) {
    const message = projected[index]
    const original = history[index]
    if (firstMutatedIndex === undefined && retroactivelyMutatedIndices.has(index)) {
      firstMutatedIndex = index
    }
    if (message.role === 'tool' && original.role === 'tool') {
      for (const [partIndex, part] of message.parts.entries()) {
        if (part !== original.parts[partIndex]) shortened++
      }
    }
  }
  // Only strip a Responses anchor when earlier history was retroactively shrunk, snipped,
  // folded, or archived after the anchor existed. Deterministic ingest capping, duplicate
  // collapse, and already-latched projections stay identical across subsequent steps.
  stripOpenAIResponsesAnchors(projected, {
    anchors,
    fromIndex: firstMutatedIndex,
    onStripped: trace ? (index) => trace.recordAnchorStripped(index) : undefined
  })
  return shortened
}

/**
 * Projects accepted history into one provider request across the 4-pass working-view
 * context pipeline without mutating durable session history:
 * - Pass 1: Ingest, Latched Replay, CallId Folds & Idle-TTL (`ingest-projection.ts` + `folding.ts`)
 * - Pass 2: Superseded Exploration Snip (`snip.ts`)
 * - Pass 3: Budget Eviction & Write Archival (`eviction.ts`, `write-archival.ts`)
 * - Pass 4: Responses Anchor Hygiene (`ReplayAnchors`)
 */
function prepareTurnInput(input: TurnInput): PreparedProviderInput {
  input.signal.throwIfAborted()
  const effectiveFactor = clampCalibrationFactor(input.calibrationFactor)
  const trace = input.trace

  const history = input.prepareMessages(input.history)

  // Pass 1: Ingest, Latched Replay, CallId Folds & Idle-TTL
  const { messages, projection } = projectToolHistory(history, input)
  const request: ChatProviderStreamInput = {
    messages,
    thinkingEffort: input.thinkingEffort,
    signal: input.signal
  }
  if (input.toolContext && input.toolsAllowed !== false) {
    request.tools = input.toolContext.definitions
  }

  let measurement = estimatePreparedContextTokens(request.messages, request.tools)
  const tokensAfterInitialProject = measurement.estimatedInputTokens

  const budget = input.applicationInputBudgetTokens
  const rawBudget = budget
    ? effectiveFactor === 1
      ? budget
      : Math.max(1, Math.floor((budget - (budget > 8 ? 4 : 0)) / effectiveFactor))
    : undefined
  // Pass 2: run at most once, before any budget eviction.
  if (
    input.snipSuperseded ||
    input.idleTtlExpired ||
    (rawBudget !== undefined && tokensAfterInitialProject > rawBudget)
  ) {
    snipSupersededExplorations(messages, { ...projection, measurement })
  }

  // Pass 3: Budget Eviction & Write Archival
  if (rawBudget !== undefined && measurement.estimatedInputTokens > rawBudget) {
    measurement = enforceBudgetAndArchive(request, measurement, rawBudget, projection)
  }
  if (projection.archivedToolInputs > 0) {
    measurement.archivedToolInputs = projection.archivedToolInputs
  }

  // Pass 4: Responses Anchor Hygiene
  const shortened = finalizeHistory(
    history,
    request.messages,
    projection.retroactivelyMutatedIndices,
    input.anchors,
    trace
  )
  if (shortened) measurement.shortenedToolResults = shortened

  const rawEstimatedInputTokens = measurement.estimatedInputTokens
  const rawReclaimed =
    projection.idleReclaimedTokens +
    Math.max(0, tokensAfterInitialProject - rawEstimatedInputTokens)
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
