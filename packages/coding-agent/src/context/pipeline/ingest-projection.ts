import type {
  ChatProviderMessage,
  ChatProviderTool,
  ChatProviderToolResultPart
} from '@mico/ai-providers'
import { type ContextProjectionTransformKind, OBSERVATION_TOOLS } from '@mico/protocol'
import { estimatePreparedContextTokens, estimateTextTokens } from '../budget/estimator'
import {
  type BudgetLatchKind,
  HOT_WINDOW_STEPS,
  type TurnObservations
} from '../observations/projection-state'
import type { ProjectionTraceCollector } from '../diagnostics/trace-collector'
import { type ActiveContextFold, buildFoldByCallIdMap, projectCallIdFoldOutput } from './folding'
import { computeToolBatchDistances, type ToolBatchDistances } from './snip'
import {
  isShrinkableObservationTool,
  renderLatchedResearchPreview,
  renderToolResultAtBudget
} from './rendering/tool-shortener'
import { archiveSettledWrites, reapplyArchivedWrites } from './write-archival'

const DEFAULT_TOOL_RESULT_HISTORY_BYTES = 64 * 1024
const INGEST_OBSERVATION_BYTES = 32 * 1024
const OLDER_OBSERVATION_PREVIEW_BYTES = 512
const MIN_OBSERVATION_PREVIEW_BYTES = 128

interface ToolContext {
  observations?: TurnObservations
  definitions: readonly ChatProviderTool[]
  historyBudgets: ReadonlyMap<string, number>
}

/** Per-request state. Identity comes from history, while protected parts belong to the outgoing view. */
interface ToolHistoryProjection {
  readonly history: readonly ChatProviderMessage[]
  readonly observations?: TurnObservations
  readonly occurrences: ReadonlyMap<number, readonly number[]>
  readonly batchInfo: ToolBatchDistances
  readonly retroactivelyMutatedIndices: Set<number>
  readonly protectedParts: Set<ChatProviderToolResultPart>
  readonly stepIndex?: number
  readonly trace?: ProjectionTraceCollector
  archivedToolInputs: number
  idleReclaimedTokens: number
}

interface ProjectionOptions {
  readonly toolContext?: ToolContext
  readonly stepIndex?: number
  readonly trace?: ProjectionTraceCollector
  readonly idleTtlExpired?: boolean
  readonly activeFolds?: readonly ActiveContextFold[]
}

const LATCH_KIND_TO_TRANSFORM = {
  duplicate: 'duplicate_collapse',
  idle_ttl: 'idle_ttl_sweep',
  sawtooth_p1: 'sawtooth_phase1',
  sawtooth_p2: 'sawtooth_phase2',
  eviction: 'sawtooth_phase2'
} as const satisfies Record<BudgetLatchKind, ContextProjectionTransformKind>

const MAX_OVERLAY_ENTRIES_PER_PART = 4

const overlayPartCache = new WeakMap<
  ChatProviderToolResultPart,
  Map<string, ChatProviderToolResultPart>
>()

function getMemoizedOverlayPart(
  result: ChatProviderToolResultPart,
  nextOutput: string
): ChatProviderToolResultPart {
  if (nextOutput === result.output) return result
  let perPart = overlayPartCache.get(result)
  if (!perPart) {
    perPart = new Map<string, ChatProviderToolResultPart>()
    overlayPartCache.set(result, perPart)
  }
  const cached = perPart.get(nextOutput)
  if (
    cached !== undefined &&
    cached.toolCallId === result.toolCallId &&
    cached.toolName === result.toolName &&
    cached.isError === result.isError
  ) {
    return cached
  }
  if (perPart.size >= MAX_OVERLAY_ENTRIES_PER_PART && !perPart.has(nextOutput)) {
    const oldest = perPart.keys().next().value
    if (oldest !== undefined) perPart.delete(oldest)
  }
  const created: ChatProviderToolResultPart = { ...result, output: nextOutput }
  perPart.set(nextOutput, created)
  return created
}

function computeToolPartOccurrences(
  history: readonly ChatProviderMessage[],
  observations?: TurnObservations
): ReadonlyMap<number, readonly number[]> {
  const occurrences = new Map<number, number[]>()
  if (!observations) return occurrences
  const counts = new Map<string, number>()
  for (let messageIndex = 0; messageIndex < history.length; messageIndex += 1) {
    const message = history[messageIndex]
    if (message.role !== 'tool') continue
    const perPart: number[] = []
    for (const part of message.parts) {
      const key = observations.identityKey(part)
      const count = counts.get(key) ?? 0
      counts.set(key, count + 1)
      perPart.push(count)
    }
    occurrences.set(messageIndex, perPart)
  }
  return occurrences
}

function resolveObservationAgeSteps(
  result: ChatProviderToolResultPart,
  occurrence: number,
  batchDistance: number,
  observations?: TurnObservations,
  stepIndex?: number
): number {
  if (
    observations !== undefined &&
    stepIndex !== undefined &&
    Number.isFinite(stepIndex) &&
    stepIndex >= 0
  ) {
    const firstSeen = observations.recordFirstSeenStep(result, stepIndex, occurrence)
    return Math.max(Math.max(0, stepIndex - firstSeen), batchDistance)
  }
  return batchDistance
}

/**
 * Pass 1 — Prefix-immutable tool history projection (ObservationPack + KV-cache invariant):
 * - Observations (including `isError: true` logs from `Bash` / `LOCAL_OBSERVATIONS` / `CallMcpTool`)
 *   are capped once at ingest (`INGEST_OBSERVATION_BYTES` = 32 KiB) and duplicates collapse
 *   forward-only so warm prompt-cache prefixes stay byte-identical across steps.
 * - Previously archived `Write`/`Edit` arguments and Pass-2 snipped explorations stay latched
 *   monotonically across warm replays and clones so they never re-inflate.
 * - On normal warm steps (`!idleTtlExpired`), older observations are NEVER rewritten in place,
 *   even after aging past `HOT_WINDOW_STEPS` (2), because rewriting an earlier prefix message
 *   would invalidate the provider KV cache unnecessarily.
 * - When `idleTtlExpired` fires, the cache is already cold: collapse observations (including
 *   aged `isError: true` logs) and settled older `Write`/`Edit` inputs with
 *   `ageSteps >= HOT_WINDOW_STEPS` while keeping the 2-turn hot window and newest batch intact.
 */
function projectToolHistory(
  history: readonly ChatProviderMessage[],
  { toolContext, idleTtlExpired, stepIndex, activeFolds, trace }: ProjectionOptions
) {
  const projected = [...history]
  const observations = toolContext?.observations
  const projection: ToolHistoryProjection = {
    history,
    observations,
    occurrences: computeToolPartOccurrences(history, observations),
    batchInfo: computeToolBatchDistances(history),
    retroactivelyMutatedIndices: new Set(),
    protectedParts: new Set(),
    stepIndex,
    trace,
    archivedToolInputs: 0,
    idleReclaimedTokens: 0
  }
  const { occurrences, batchInfo, retroactivelyMutatedIndices, protectedParts } = projection

  // Monotonically re-apply previously archived Write/Edit inputs so they never re-inflate.
  if (observations) {
    projection.archivedToolInputs = reapplyArchivedWrites(projected, observations, trace)
  }

  // On idle-TTL cache expiry, also archive aged settled Write/Edit arguments (> 512 B)
  // while keeping the newest batch intact.
  if (idleTtlExpired && observations && batchInfo.totalToolBatches >= 2) {
    const beforeArchiveTokens = estimatePreparedContextTokens(projected).estimatedInputTokens
    const archivedOnIdle = archiveSettledWrites(projected, observations, Number.MAX_SAFE_INTEGER, {
      excludeLastBatch: true,
      lastToolMessageIndex: batchInfo.lastToolMessageIndex,
      minBytes: OLDER_OBSERVATION_PREVIEW_BYTES,
      onArchivedMessageIndex: (idx) => retroactivelyMutatedIndices.add(idx),
      trace,
      extraTransform: 'idle_ttl_sweep'
    })
    if (archivedOnIdle > 0) {
      projection.archivedToolInputs += archivedOnIdle
      const afterArchiveTokens = estimatePreparedContextTokens(projected).estimatedInputTokens
      projection.idleReclaimedTokens += Math.max(0, beforeArchiveTokens - afterArchiveTokens)
    }
  }

  const foldState = {
    foldByCallId: buildFoldByCallIdMap(activeFolds),
    emittedFoldSpans: new Set<string>(),
    stepNewlyFoldedSpans: new Set<string>(),
    observations,
    retroactivelyMutatedIndices,
    trace
  }

  const seen = new Set<string>()
  const { distances, totalToolBatches, lastToolMessageIndex } = batchInfo
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index]
    if (message.role !== 'tool') continue
    const isNewestBatch = index === lastToolMessageIndex
    const batchDistance = distances.get(index) ?? 0
    const partOccurrences = occurrences.get(index)
    const parts = message.parts.map((result, partIndex) => {
      const occurrence = partOccurrences?.[partIndex] ?? 0
      const limit =
        toolContext?.historyBudgets.get(result.toolName) ?? DEFAULT_TOOL_RESULT_HISTORY_BYTES
      const size = Buffer.byteLength(result.output)

      // Active FoldContext overlay by coveredToolCallIds (preserves tool-call pairing).
      const foldedText = projectCallIdFoldOutput(result, index, partIndex, size, foldState)
      if (foldedText !== undefined) {
        const folded = getMemoizedOverlayPart(result, foldedText)
        protectedParts.add(folded)
        return folded
      }

      // Previously latched Pass-2 snip receipt stays monotonically collapsed.
      const latchedSnip = observations?.getLatchedSnip(result, occurrence)
      if (latchedSnip !== undefined) {
        trace?.recordSnip(index, partIndex, {
          rawBytes: size,
          originalTokens: estimateTextTokens(result.output),
          artifactHandle: observations?.index(result),
          latchedFromPriorStep: true
        })
        const receipt = getMemoizedOverlayPart(result, latchedSnip)
        protectedParts.add(receipt)
        return receipt
      }

      let budget = limit
      const handle =
        size > OLDER_OBSERVATION_PREVIEW_BYTES ? observations?.index(result) : undefined
      let primaryTransform: ContextProjectionTransformKind | undefined
      let isLatchedPrimary = false
      let observationAgeSteps: number | undefined
      let inHotWindow: boolean | undefined

      if (OBSERVATION_TOOLS.has(result.toolName)) {
        const ingestCap = Math.min(limit, INGEST_OBSERVATION_BYTES)
        budget = ingestCap
        const ageSteps = resolveObservationAgeSteps(
          result,
          occurrence,
          batchDistance,
          observations,
          stepIndex
        )
        observationAgeSteps = ageSteps
        inHotWindow = ageSteps < HOT_WINDOW_STEPS
        trace?.recordPartMetadata(index, partIndex, {
          observationAgeSteps,
          inHotWindow
        })
        const latchedEntry = observations?.getLatchedBudgetEntry(result, occurrence)
        if (latchedEntry !== undefined) {
          budget = Math.min(budget, latchedEntry.budget)
        }
        const allowLegacyTwoBatchSweep = stepIndex === undefined && totalToolBatches === 2
        if (handle && seen.has(handle)) {
          const dupBudget = Math.min(budget, MIN_OBSERVATION_PREVIEW_BYTES)
          isLatchedPrimary =
            latchedEntry !== undefined &&
            latchedEntry.kind === 'duplicate' &&
            latchedEntry.budget <= dupBudget
          budget = dupBudget
          primaryTransform = 'duplicate_collapse'
          // Latch collapsed duplicates so later TTL/sawtooth compaction of copy 1
          // can never cause copy 2 to re-inflate on subsequent steps.
          observations?.latchBudget(result, budget, occurrence, 'duplicate')
        } else if (
          idleTtlExpired &&
          !isNewestBatch &&
          (ageSteps >= HOT_WINDOW_STEPS || allowLegacyTwoBatchSweep) &&
          Math.min(size, budget) > OLDER_OBSERVATION_PREVIEW_BYTES
        ) {
          const preSweepBudget = budget
          budget = Math.min(budget, OLDER_OBSERVATION_PREVIEW_BYTES)
          observations?.latchBudget(result, budget, occurrence, 'idle_ttl')
          retroactivelyMutatedIndices.add(index)
          if (handle) seen.add(handle)
          const rawTokens = trace ? estimateTextTokens(result.output) : undefined
          const sweptPart = renderToolResultAtBudget(
            result,
            budget,
            handle,
            (crusher, crusherDetail) => {
              trace?.recordPartTransform(index, partIndex, crusher, {
                rawBytes: size,
                originalTokens: rawTokens,
                artifactHandle: handle,
                latchedFromPriorStep: false,
                observationAgeSteps,
                inHotWindow,
                crusherDetail
              })
            }
          )
          trace?.recordPartTransform(index, partIndex, 'idle_ttl_sweep', {
            rawBytes: size,
            originalTokens: rawTokens,
            artifactHandle: handle,
            latchedFromPriorStep: false,
            observationAgeSteps,
            inHotWindow
          })
          const preSweepPart = renderToolResultAtBudget(result, preSweepBudget, handle)
          const saved =
            estimateTextTokens(preSweepPart.output) - estimateTextTokens(sweptPart.output)
          projection.idleReclaimedTokens += Math.max(0, saved)
          return sweptPart
        }
        if (handle) seen.add(handle)
        if (!primaryTransform && size > budget) {
          if (latchedEntry !== undefined && size > latchedEntry.budget) {
            primaryTransform = LATCH_KIND_TO_TRANSFORM[latchedEntry.kind]
            isLatchedPrimary = true
          } else {
            primaryTransform = 'ingest_cap'
          }
        }
      } else if (isShrinkableObservationTool(result.toolName)) {
        const latchedEntry = observations?.getLatchedBudgetEntry(result, occurrence)
        if (latchedEntry !== undefined) {
          const preview = renderLatchedResearchPreview(result, latchedEntry.budget, budget)
          if (preview) {
            if (trace && preview.part.output !== result.output) {
              const rawTokens = estimateTextTokens(result.output)
              const meta = {
                rawBytes: size,
                originalTokens: rawTokens,
                latchedFromPriorStep: true,
                crusherDetail: preview.detail
              }
              trace.recordPartTransform(
                index,
                partIndex,
                LATCH_KIND_TO_TRANSFORM[latchedEntry.kind],
                meta
              )
              trace.recordPartTransform(index, partIndex, preview.crusher, meta)
            }
            return getMemoizedOverlayPart(result, preview.part.output)
          }
        }
      }
      const rawTokens = trace && size > budget ? estimateTextTokens(result.output) : undefined
      const rendered = renderToolResultAtBudget(
        result,
        budget,
        handle,
        (crusher, crusherDetail) => {
          trace?.recordPartTransform(index, partIndex, crusher, {
            rawBytes: size,
            originalTokens: rawTokens,
            artifactHandle: handle,
            latchedFromPriorStep: isLatchedPrimary,
            observationAgeSteps,
            inHotWindow,
            crusherDetail
          })
        }
      )
      if (trace && rendered !== result && primaryTransform) {
        trace.recordPartTransform(index, partIndex, primaryTransform, {
          rawBytes: size,
          originalTokens: rawTokens,
          artifactHandle: handle,
          latchedFromPriorStep: isLatchedPrimary,
          observationAgeSteps,
          inHotWindow
        })
      }
      return rendered
    })
    projected[index] = { ...message, parts }
  }
  return { messages: projected, projection }
}

export type { ToolContext, ToolHistoryProjection }
export {
  INGEST_OBSERVATION_BYTES,
  MIN_OBSERVATION_PREVIEW_BYTES,
  OLDER_OBSERVATION_PREVIEW_BYTES,
  projectToolHistory,
  resolveObservationAgeSteps
}
