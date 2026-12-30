import type {
  ChatProviderMessage,
  ChatProviderStreamInput,
  ThinkingSelection
} from '@mico/ai-providers'
import type { ContextMeasurement, ContextProjectionSnapshot } from '@mico/protocol/schemas'
import {
  estimatePreparedContextTokens,
  type EstimateContextOptions
} from '@mico/coding-agent/primitives'
import type { TurnObservations } from '../../observations/observations'
import type { ProjectionTraceCollector } from '../world-state/trace-collector'
import { projectToolHistory, type ToolContext } from './ingest-caps'
import { fitObservations } from './sawtooth-eviction'
import {
  type ActiveContextFold,
  recordArchivedWriteDiffs,
  snipSupersededExplorations,
  type ToolBatchDistances
} from './snip-and-archive'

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
  /** Explicitly trigger Stage-3 zero-LLM snip of superseded read-only explorations. */
  snipSuperseded?: boolean
  /** Optional per-part transform collector for real dynamic context projection inspection. */
  trace?: ProjectionTraceCollector
  thinkingEffort: ThinkingSelection
  signal: AbortSignal
}

interface PreparedProviderInput {
  request: ChatProviderStreamInput
  measurement: ContextMeasurement
  /**
   * Estimated tokens freed during this projection by `idleTtlExpired` sweeps,
   * Stage-3 snipping, `fitObservations` eviction, or `archiveWrites` relative to
   * pre-eviction projection. Compaction triggers subtract this from stale
   * `lastReportedInputTokens` watermarks.
   */
  reclaimedObservationTokens: number
  /** Full redacted dynamic context projection snapshot built for live model steps. */
  projection?: ContextProjectionSnapshot
}

interface EnforceBudgetInput {
  readonly request: ChatProviderStreamInput
  readonly initialMeasurement: ContextMeasurement
  readonly budget: number
  readonly history: readonly ChatProviderMessage[]
  readonly toolContext?: ToolContext
  readonly idleTtlExpired?: boolean
  readonly occurrences: ReadonlyMap<number, readonly number[]>
  readonly retroactivelyMutatedIndices: Set<number>
  readonly batchInfo: ToolBatchDistances
  readonly stepIndex?: number
  readonly activeFolds?: readonly ActiveContextFold[]
  readonly archivedTracker: { count: number }
  readonly calibrationOptions?: EstimateContextOptions
  readonly trace?: ProjectionTraceCollector
}

/**
 * Enforces the final application input budget under pressure:
 * 1. Stage-3 zero-LLM snip of superseded read-only explorations.
 * 2. Stage-2 sawtooth eviction (75% Phase 1 -> 85% Phase 2).
 * 3. Settled `Write`/`Edit` input archival (`archiveWrites`) followed by
 *    re-projecting recent evidence into the reclaimed headroom and a final
 *    sawtooth pass if still over budget.
 */
function enforceBudgetAndArchive(input: EnforceBudgetInput): ContextMeasurement {
  const {
    request,
    budget,
    history,
    toolContext,
    idleTtlExpired,
    occurrences,
    retroactivelyMutatedIndices,
    batchInfo,
    stepIndex,
    activeFolds,
    archivedTracker,
    calibrationOptions,
    trace
  } = input
  const observations = toolContext?.observations
  let measurement = input.initialMeasurement

  if (measurement.estimatedInputTokens > budget) {
    // Stage 3 snip runs first under budget pressure to reclaim superseded explorations cleanly.
    snipSupersededExplorations(request.messages, {
      observations,
      occurrences,
      retroactivelyMutatedIndices,
      measurement,
      trace
    })
  }
  if (measurement.estimatedInputTokens > budget) {
    fitObservations(
      request.messages,
      measurement,
      budget,
      history,
      observations,
      occurrences,
      retroactivelyMutatedIndices,
      batchInfo,
      stepIndex,
      trace
    )
  }
  if (measurement.estimatedInputTokens > budget && observations) {
    const beforeArchive = trace ? [...request.messages] : undefined
    const archived = observations.archiveWrites(
      request.messages,
      measurement.estimatedInputTokens - budget,
      {
        onArchivedMessageIndex: (index) => retroactivelyMutatedIndices.add(index)
      }
    )
    if (archived) {
      if (trace && beforeArchive) {
        recordArchivedWriteDiffs(beforeArchive, request.messages, trace, undefined, false)
      }
      archivedTracker.count += archived
      const nextArchived = { count: 0 }
      // Clear tool-result traces before re-projecting from original history so reclaimed
      // headroom never leaves stale sawtooth transforms or double-counts snips/folds.
      trace?.clearToolResultTraces(request.messages)
      // Spend the reclaimed room on recent evidence again. Only the projection changes.
      request.messages = projectToolHistory(
        request.messages.map((message, i) => (message.role === 'tool' ? history[i] : message)),
        toolContext,
        idleTtlExpired,
        occurrences,
        retroactivelyMutatedIndices,
        batchInfo,
        stepIndex,
        undefined,
        activeFolds,
        nextArchived,
        trace
      )
      measurement = estimatePreparedContextTokens(
        request.messages,
        request.tools,
        calibrationOptions
      )
      archivedTracker.count = Math.max(archivedTracker.count, nextArchived.count)
      if (measurement.estimatedInputTokens > budget) {
        fitObservations(
          request.messages,
          measurement,
          budget,
          history,
          observations,
          occurrences,
          retroactivelyMutatedIndices,
          batchInfo,
          stepIndex,
          trace
        )
      }
    }
  }
  measurement.applicationInputBudgetTokens = budget
  return measurement
}

function finalizeHistory(
  history: readonly ChatProviderMessage[],
  projected: ChatProviderMessage[],
  retroactivelyMutatedIndices: ReadonlySet<number>,
  observations?: TurnObservations,
  trace?: ProjectionTraceCollector
): number {
  let shortened = 0
  let mutated = false
  for (let index = 0; index < projected.length; index++) {
    const message = projected[index]
    const original = history[index]
    if (retroactivelyMutatedIndices.has(index)) mutated = true
    if (message.role === 'tool' && original.role === 'tool') {
      for (const [partIndex, part] of message.parts.entries()) {
        if (part !== original.parts[partIndex]) shortened++
      }
    }
    // Only strip a Responses anchor when earlier history was retroactively shrunk, snipped,
    // folded, or archived after the anchor existed. Deterministic ingest capping, duplicate
    // collapse, and already-latched projections stay identical across subsequent steps.
    if (
      message.role === 'assistant' &&
      message.replay?.provider === 'openai-responses' &&
      (mutated || observations?.isResponseIdInvalidated(message.replay.responseId))
    ) {
      observations?.invalidateResponseId(message.replay.responseId)
      trace?.recordAnchorStripped(index)
      const { replay: _replay, ...explicit } = message
      projected[index] = explicit
    }
  }
  return shortened
}

export {
  MAX_SUMMARY_INPUT_BYTES,
  ProviderInputLimitExceeded,
  SUMMARY_TASK_ANCHOR,
  prepareTextInput,
  renderSummarySource,
  type SummaryInput,
  type SummaryRun,
  type SummarySourceMessage,
  type TextInput
} from '@mico/coding-agent/primitives'
export type { EnforceBudgetInput, PreparedProviderInput, TurnInput }
export { enforceBudgetAndArchive, finalizeHistory }
