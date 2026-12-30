import type { ChatProviderMessage } from '@mico/ai-providers'
import type { ContextMeasurement } from '@mico/protocol/schemas'
import { addContextMeasurementBucket, estimateTextTokens } from '@mico/coding-agent/primitives'
import {
  HOT_OBSERVATION_MIN_BYTES,
  HOT_WINDOW_STEPS,
  pagePreview,
  searchPreview,
  type TurnObservations
} from '../../observations/observations'
import type { ProjectionTraceCollector } from '../world-state/trace-collector'
import {
  INGEST_OBSERVATION_BYTES,
  MIN_OBSERVATION_PREVIEW_BYTES,
  OBSERVATION_TOOLS,
  OLDER_OBSERVATION_PREVIEW_BYTES,
  researchPreview,
  resolveObservationAgeSteps,
  shortenToolResultWithKind,
  type ShortenCrusherKind,
  type ShortenedToolResult
} from './ingest-caps'
import { computeToolBatchDistances } from './snip-and-archive'

const SAWTOOTH_EVICTION_TARGET_RATIO = 0.75
const PHASE2_SAWTOOTH_TARGET_RATIO = 0.85

/**
 * Stage 2 — Sawtooth Eviction & Aging (only the projected tool arrays are editable):
 * - Phase 1 performs a sawtooth high-water batch sweep across older non-newest-batch
 *   observations down to 75% of budget so one prefix rewrite buys headroom for many
 *   subsequent cache-stable steps. To honor the 2-turn hot window (`HOT_WINDOW_STEPS = 2`),
 *   Phase 1 sweeps cold non-error (`ageSteps >= 2`) observations first, then cold errors,
 *   then hot non-errors (`hot_small` before `hot_large`), then hot non-newest errors while
 *   leaving the newest batch intact.
 * - Phase 2 runs an exact chronological binary-search shrink targeting 85% of budget
 *   (sawtooth headroom) instead of 100% so subsequent steps do not thrash the prefix.
 */
function fitObservations(
  projected: ChatProviderMessage[],
  measurement: ContextMeasurement,
  budget: number,
  history: readonly ChatProviderMessage[],
  observations?: TurnObservations,
  occurrences: ReadonlyMap<number, readonly number[]> = new Map(),
  retroactivelyMutatedIndices?: Set<number>,
  batchInfo = computeToolBatchDistances(projected),
  stepIndex?: number,
  trace?: ProjectionTraceCollector
): void {
  const { distances, lastToolMessageIndex } = batchInfo

  // Phase 1: prioritized sawtooth batch sweep over non-newest-batch observations.
  if (measurement.estimatedInputTokens > budget && lastToolMessageIndex > 0) {
    const sawtoothTarget = Math.floor(budget * SAWTOOTH_EVICTION_TARGET_RATIO)
    const sweepPass = (
      mode: 'cold' | 'cold_error' | 'hot_small' | 'hot_large' | 'hot_error'
    ): void => {
      for (let messageIndex = 0; messageIndex < lastToolMessageIndex; messageIndex += 1) {
        if (measurement.estimatedInputTokens <= sawtoothTarget) break
        const message = projected[messageIndex]
        if (message.role !== 'tool') continue
        const batchDistance = distances.get(messageIndex) ?? 0
        const partOccurrences = occurrences.get(messageIndex)
        for (const [index, result] of message.parts.entries()) {
          if (measurement.estimatedInputTokens <= sawtoothTarget) break
          if (!OBSERVATION_TOOLS.has(result.toolName)) continue
          if (Buffer.byteLength(result.output) <= OLDER_OBSERVATION_PREVIEW_BYTES) continue
          const occurrence = partOccurrences?.[index] ?? 0
          const original = history[messageIndex].parts[index]
          const sourcePart = original.type === 'tool-result' ? original : result
          const ageSteps = resolveObservationAgeSteps(
            sourcePart,
            occurrence,
            batchDistance,
            observations,
            stepIndex
          )
          const projectedBytes = Buffer.byteLength(result.output)
          const isHotWindow = ageSteps < HOT_WINDOW_STEPS
          const isLargeHotObservation =
            isHotWindow &&
            projectedBytes > HOT_OBSERVATION_MIN_BYTES &&
            projectedBytes <= INGEST_OBSERVATION_BYTES

          if (mode === 'cold' && (result.isError || isHotWindow)) continue
          if (mode === 'cold_error' && (!result.isError || isHotWindow)) continue
          if (mode === 'hot_small' && (result.isError || !isHotWindow || isLargeHotObservation))
            continue
          if (mode === 'hot_large' && (result.isError || !isLargeHotObservation)) continue
          if (mode === 'hot_error' && (!result.isError || !isHotWindow)) continue

          const handle = original.type === 'tool-result' ? observations?.index(original) : undefined
          const page = !result.isError
            ? result.toolName === 'ReadToolResult'
              ? pagePreview(result)
              : searchPreview(result)
            : undefined
          const shortenedResult: ShortenedToolResult = page
            ? {
                part: page(OLDER_OBSERVATION_PREVIEW_BYTES),
                crusher: result.toolName === 'ReadToolResult' ? 'page_preview' : 'search_preview',
                detail:
                  result.toolName === 'ReadToolResult'
                    ? 'ReadToolResult JSON page preview'
                    : `${result.toolName} whole-entry JSON preview`
              }
            : shortenToolResultWithKind(sourcePart, OLDER_OBSERVATION_PREVIEW_BYTES, handle)
          const preview = shortenedResult.part
          const current = estimateTextTokens(result.output)
          const cost = estimateTextTokens(preview.output)
          if (cost >= current) continue
          if (original.type === 'tool-result') {
            observations?.latchBudget(
              original,
              OLDER_OBSERVATION_PREVIEW_BYTES,
              occurrence,
              'sawtooth_p1'
            )
          }
          retroactivelyMutatedIndices?.add(messageIndex)
          if (trace) {
            const meta = {
              rawBytes: Buffer.byteLength(sourcePart.output, 'utf8'),
              originalTokens: estimateTextTokens(sourcePart.output),
              artifactHandle: handle,
              latchedFromPriorStep: false,
              observationAgeSteps: ageSteps,
              inHotWindow: isHotWindow,
              crusherDetail: shortenedResult.detail
            }
            trace.recordPartTransform(messageIndex, index, 'sawtooth_phase1', meta)
            trace.recordPartTransform(messageIndex, index, shortenedResult.crusher, meta)
          }
          message.parts[index] = preview
          addContextMeasurementBucket(measurement, 'toolObservations', cost - current)
        }
      }
    }

    sweepPass('cold')
    if (measurement.estimatedInputTokens > sawtoothTarget) sweepPass('cold_error')
    if (measurement.estimatedInputTokens > sawtoothTarget) sweepPass('hot_small')
    if (measurement.estimatedInputTokens > sawtoothTarget) sweepPass('hot_large')
    if (measurement.estimatedInputTokens > sawtoothTarget) sweepPass('hot_error')
  }

  if (measurement.estimatedInputTokens <= budget) return

  // Phase 2: sawtooth-headroom (85% of budget) chronological shrink across remaining observations.
  // Visit non-error results before errors inside the newest batch so the newest error stays intact
  // whenever earlier or non-error reductions suffice.
  const phase2TargetBudget = Math.max(1, Math.floor(budget * PHASE2_SAWTOOTH_TARGET_RATIO))
  const shrinkPhase2Pass = (includeNewestBatchErrors: boolean): void => {
    for (const [messageIndex, message] of projected.entries()) {
      if (message.role !== 'tool') continue
      const isNewest = messageIndex === lastToolMessageIndex
      const batchDistance = distances.get(messageIndex) ?? 0
      const partOccurrences = occurrences.get(messageIndex)
      for (const [index, result] of message.parts.entries()) {
        if (measurement.estimatedInputTokens <= phase2TargetBudget) return
        if (isNewest && result.isError && !includeNewestBatchErrors) continue
        if (isNewest && !result.isError && includeNewestBatchErrors) continue
        const original = history[messageIndex].parts[index]
        const sourcePart = original.type === 'tool-result' ? original : result
        const research =
          !result.isError && result.toolName === 'DelegateResearch'
            ? researchPreview(sourcePart)
            : undefined
        if (!research && !OBSERVATION_TOOLS.has(result.toolName)) continue
        const size = Buffer.byteLength(result.output)
        if (size <= MIN_OBSERVATION_PREVIEW_BYTES) continue
        const occurrence = partOccurrences?.[index] ?? 0
        const handle = original.type === 'tool-result' ? observations?.index(original) : undefined
        const page = !result.isError
          ? result.toolName === 'ReadToolResult'
            ? pagePreview(result)
            : searchPreview(result)
          : undefined
        let lastCrusher: ShortenCrusherKind | undefined
        let lastCrusherDetail: string | undefined
        const previewAt = page
          ? (bytes: number) => {
              lastCrusher = result.toolName === 'ReadToolResult' ? 'page_preview' : 'search_preview'
              lastCrusherDetail =
                result.toolName === 'ReadToolResult'
                  ? 'ReadToolResult JSON page preview'
                  : `${result.toolName} whole-entry JSON preview`
              return page(bytes)
            }
          : research
            ? (bytes: number) => {
                lastCrusher = 'research_preview'
                lastCrusherDetail = 'DelegateResearch per-task report preview'
                return research(bytes)
              }
            : (bytes: number) => {
                const res = shortenToolResultWithKind(sourcePart, bytes, handle)
                lastCrusher = res.crusher
                lastCrusherDetail = res.detail
                return res.part
              }
        const current = estimateTextTokens(result.output)
        const target = current - (measurement.estimatedInputTokens - phase2TargetBudget)
        let preview = previewAt(MIN_OBSERVATION_PREVIEW_BYTES)
        let cost = estimateTextTokens(preview.output)
        if (cost >= current) continue
        // Only the last affected observation needs a search. Retain as much of its
        // head and tail as possible without assuming a fixed byte-to-token ratio.
        const existingLatched =
          original.type === 'tool-result'
            ? observations?.getLatchedBudget(original, occurrence)
            : undefined
        let low = MIN_OBSERVATION_PREVIEW_BYTES
        let high = existingLatched !== undefined ? Math.min(size, existingLatched) : size
        while (cost < target && high - low > 1) {
          const middle = Math.floor((low + high) / 2)
          const candidate = previewAt(middle)
          const tokens = estimateTextTokens(candidate.output)
          if (tokens > target) high = middle
          else {
            low = middle
            preview = candidate
            cost = tokens
          }
        }
        if (
          original.type === 'tool-result' &&
          (OBSERVATION_TOOLS.has(result.toolName) || research !== undefined)
        ) {
          observations?.latchBudget(original, low, occurrence, 'sawtooth_p2')
        }
        retroactivelyMutatedIndices?.add(messageIndex)
        if (trace) {
          const ageSteps = OBSERVATION_TOOLS.has(result.toolName)
            ? resolveObservationAgeSteps(
                sourcePart,
                occurrence,
                batchDistance,
                observations,
                stepIndex
              )
            : undefined
          const meta = {
            rawBytes: Buffer.byteLength(sourcePart.output, 'utf8'),
            originalTokens: estimateTextTokens(sourcePart.output),
            artifactHandle: handle,
            latchedFromPriorStep: false,
            observationAgeSteps: ageSteps,
            inHotWindow: ageSteps !== undefined ? ageSteps < HOT_WINDOW_STEPS : undefined,
            crusherDetail: lastCrusherDetail
          }
          trace.recordPartTransform(messageIndex, index, 'sawtooth_phase2', meta)
          if (lastCrusher) {
            trace.recordPartTransform(messageIndex, index, lastCrusher, meta)
          }
        }
        message.parts[index] = preview
        addContextMeasurementBucket(measurement, 'toolObservations', cost - current)
      }
    }
  }

  shrinkPhase2Pass(false)
  if (measurement.estimatedInputTokens > phase2TargetBudget) {
    shrinkPhase2Pass(true)
  }
}

export { fitObservations, PHASE2_SAWTOOTH_TARGET_RATIO, SAWTOOTH_EVICTION_TARGET_RATIO }
