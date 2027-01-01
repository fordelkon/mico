import type { ChatProviderMessage, ChatProviderStreamInput } from '@mico/ai-providers'
import type { ContextMeasurement } from '@mico/protocol'
import { estimatePreparedContextTokens } from '../context-estimator'
import type { ReplayAnchors } from '../projection/replay-anchors'
import type { ProjectionTraceCollector } from '../projection/trace-collector'
import type { ActiveContextFold } from './folding'
import { projectToolHistory, type ToolContext } from './ingest-projection'
import { fitObservations } from './sawtooth-eviction'
import { snipSupersededExplorations, type ToolBatchDistances } from './snip'
import { archiveSettledWrites } from './write-archival'

interface EnforceBudgetInput {
  readonly request: ChatProviderStreamInput
  readonly initialMeasurement: ContextMeasurement
  readonly budget: number
  readonly history: readonly ChatProviderMessage[]
  readonly toolContext?: ToolContext
  readonly idleTtlExpired?: boolean
  readonly alreadySnipped?: boolean
  readonly occurrences: ReadonlyMap<number, readonly number[]>
  readonly retroactivelyMutatedIndices: Set<number>
  readonly batchInfo: ToolBatchDistances
  readonly stepIndex?: number
  readonly activeFolds?: readonly ActiveContextFold[]
  readonly archivedTracker: { count: number }
  readonly stepNewlyFoldedSpans?: Set<string>
  readonly trace?: ProjectionTraceCollector
}

/**
 * Pass 3 — Enforces the final application input budget under pressure:
 * 1. Zero-LLM snip of superseded read-only explorations (skipped when Pass 2 already ran).
 * 2. Sawtooth eviction (75% Phase 1 -> 85% Phase 2).
 * 3. Settled `Write`/`Edit` input archival (`archiveSettledWrites`) followed by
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
    alreadySnipped,
    occurrences,
    retroactivelyMutatedIndices,
    batchInfo,
    stepIndex,
    activeFolds,
    archivedTracker,
    stepNewlyFoldedSpans,
    trace
  } = input
  const observations = toolContext?.observations
  let measurement = input.initialMeasurement

  if (!alreadySnipped && measurement.estimatedInputTokens > budget) {
    // Pass-2 snip runs first under budget pressure to reclaim superseded explorations cleanly.
    snipSupersededExplorations(request.messages, {
      observations,
      occurrences,
      retroactivelyMutatedIndices,
      measurement,
      batchInfo,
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
    const archived = archiveSettledWrites(
      request.messages,
      observations,
      measurement.estimatedInputTokens - budget,
      {
        onArchivedMessageIndex: (index) => retroactivelyMutatedIndices.add(index),
        trace
      }
    )
    if (archived) {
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
        trace,
        stepNewlyFoldedSpans
      )
      measurement = estimatePreparedContextTokens(request.messages, request.tools)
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
      (mutated || anchors?.isInvalidated(message.replay.responseId))
    ) {
      anchors?.invalidate(message.replay.responseId)
      trace?.recordAnchorStripped(index)
      const { replay: _replay, ...explicit } = message
      projected[index] = explicit
    }
  }
  return shortened
}

export type { EnforceBudgetInput }
export { enforceBudgetAndArchive, finalizeHistory }
