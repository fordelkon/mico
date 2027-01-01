import type { ChatProviderMessage, ChatProviderStreamInput } from '@mico/ai-providers'
import type { ContextMeasurement } from '@mico/protocol'
import { estimatePreparedContextTokens } from '../budget/estimator'
import { type ReplayAnchors, stripOpenAIResponsesAnchors } from '../replay/replay-anchors'
import type { ProjectionTraceCollector } from '../diagnostics/trace-collector'
import type { ToolHistoryProjection } from './ingest-projection'
import { fitObservations } from './eviction'
import { archiveSettledWrites } from './write-archival'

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

export { enforceBudgetAndArchive, finalizeHistory }
