import type {
  ChatProviderMessage,
  ChatProviderTool,
  ChatProviderToolResultPart
} from '@mico/ai-providers'
import type { ContextProjectionTransformKind } from '@mico/protocol/schemas'
import { estimatePreparedContextTokens, estimateTextTokens } from '@mico/coding-agent/primitives'
import {
  HOT_WINDOW_STEPS,
  type BudgetLatchKind,
  type TurnObservations
} from '../../observations/observations'
import type { ProjectionTraceCollector } from '../world-state/trace-collector'
import {
  type ActiveContextFold,
  computeToolBatchDistances,
  formatFoldedSpanNotice,
  recordArchivedWriteDiffs
} from './snip-and-archive'
import {
  OBSERVATION_TOOLS,
  renderToolResultAtBudget,
  researchPreview,
  type ShortenCrusherKind,
  type ShortenedToolResult,
  shortenToolResult,
  shortenToolResultWithKind
} from './tool-shortener'

const DEFAULT_TOOL_RESULT_HISTORY_BYTES = 64 * 1024
const INGEST_OBSERVATION_BYTES = 32 * 1024
const OLDER_OBSERVATION_PREVIEW_BYTES = 512
const MIN_OBSERVATION_PREVIEW_BYTES = 128

interface ToolContext {
  observations?: TurnObservations
  definitions: readonly ChatProviderTool[]
  historyBudgets: ReadonlyMap<string, number>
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
 * Stage 1 — Prefix-immutable tool history projection (ObservationPack + KV-cache invariant):
 * - Observations (including `isError: true` logs from `Bash` / `LOCAL_OBSERVATIONS` / `CallMcpTool`)
 *   are capped once at ingest (`INGEST_OBSERVATION_BYTES` = 32 KiB) and duplicates collapse
 *   forward-only so warm prompt-cache prefixes stay byte-identical across steps.
 * - Previously archived `Write`/`Edit` arguments and Stage-3 snipped explorations stay latched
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
  toolContext?: ToolContext,
  idleTtlExpired = false,
  occurrences: ReadonlyMap<number, readonly number[]> = new Map(),
  retroactivelyMutatedIndices?: Set<number>,
  batchInfo = computeToolBatchDistances(history),
  stepIndex?: number,
  idleReclaimed?: { tokens: number },
  activeFolds?: readonly ActiveContextFold[],
  archivedTracker?: { count: number },
  trace?: ProjectionTraceCollector
): ChatProviderMessage[] {
  const projected = [...history]
  const observations = toolContext?.observations

  // Monotonically re-apply previously archived Write/Edit inputs so they never re-inflate.
  if (observations) {
    const beforeLatched = trace ? [...projected] : undefined
    const reapplied = observations.applyLatchedArchivedWrites(projected)
    if (archivedTracker && reapplied > 0) archivedTracker.count += reapplied
    if (trace && beforeLatched && reapplied > 0) {
      recordArchivedWriteDiffs(beforeLatched, projected, trace, undefined, true)
    }
  }

  // On idle-TTL cache expiry, also archive aged settled Write/Edit arguments (> 512 B)
  // while keeping the newest batch intact.
  if (idleTtlExpired && observations && batchInfo.totalToolBatches >= 2) {
    const beforeIdleArchive = trace ? [...projected] : undefined
    const beforeArchiveTokens = idleReclaimed
      ? estimatePreparedContextTokens(projected).estimatedInputTokens
      : 0
    const archivedOnIdle = observations.archiveWrites(projected, Number.MAX_SAFE_INTEGER, {
      excludeLastBatch: true,
      minBytes: OLDER_OBSERVATION_PREVIEW_BYTES,
      onArchivedMessageIndex: (idx) => retroactivelyMutatedIndices?.add(idx)
    })
    if (archivedOnIdle > 0) {
      if (trace && beforeIdleArchive) {
        recordArchivedWriteDiffs(beforeIdleArchive, projected, trace, 'idle_ttl_sweep', false)
      }
      if (archivedTracker) archivedTracker.count += archivedOnIdle
      if (idleReclaimed) {
        const afterArchiveTokens = estimatePreparedContextTokens(projected).estimatedInputTokens
        const saved = beforeArchiveTokens - afterArchiveTokens
        if (saved > 0) idleReclaimed.tokens += saved
      }
    }
  }

  // Build quick lookup for Stage-4 coveredToolCallIds folds.
  const foldByCallId = new Map<string, ActiveContextFold>()
  if (activeFolds?.length) {
    for (const fold of activeFolds) {
      if (!fold.coveredToolCallIds?.length) continue
      for (const callId of fold.coveredToolCallIds) {
        foldByCallId.set(callId, fold)
      }
    }
  }
  const emittedFoldSpans = new Set<string>()
  const newlyMarkedFolds = new Map<string, boolean>()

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

      // Stage 4: active FoldContext overlay by coveredToolCallIds (preserves tool-call pairing).
      const activeFold = foldByCallId.get(result.toolCallId)
      if (activeFold !== undefined) {
        const foldHandle = observations?.index(result)
        const isContinuation = emittedFoldSpans.has(activeFold.spanKey)
        emittedFoldSpans.add(activeFold.spanKey)
        let isNewFold = newlyMarkedFolds.get(activeFold.spanKey)
        if (isNewFold === undefined) {
          isNewFold = observations ? observations.markFoldApplied(activeFold.spanKey) : true
          newlyMarkedFolds.set(activeFold.spanKey, isNewFold)
        }
        if (isNewFold) {
          retroactivelyMutatedIndices?.add(index)
        }
        const foldedText = formatFoldedSpanNotice(
          activeFold,
          foldHandle ? [foldHandle] : [],
          isContinuation
        )
        trace?.recordFold(index, partIndex, {
          rawBytes: size,
          originalTokens: estimateTextTokens(result.output),
          artifactHandle: foldHandle,
          foldSpanKey: activeFold.spanKey,
          latchedFromPriorStep: !isNewFold
        })
        return getMemoizedOverlayPart(result, foldedText)
      }

      // Stage 3: previously latched snip receipt stays monotonically collapsed.
      const latchedSnip = observations?.getLatchedSnip(result, occurrence)
      if (latchedSnip !== undefined) {
        trace?.recordSnip(index, partIndex, {
          rawBytes: size,
          originalTokens: estimateTextTokens(result.output),
          artifactHandle: observations?.index(result),
          latchedFromPriorStep: true
        })
        return getMemoizedOverlayPart(result, latchedSnip)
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
          retroactivelyMutatedIndices?.add(index)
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
          if (idleReclaimed !== undefined) {
            const preSweepPart = renderToolResultAtBudget(result, preSweepBudget, handle)
            const saved =
              estimateTextTokens(preSweepPart.output) - estimateTextTokens(sweptPart.output)
            if (saved > 0) idleReclaimed.tokens += saved
          }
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
      }
      if (result.toolName === 'DelegateResearch' && !result.isError) {
        const latchedEntry = observations?.getLatchedBudgetEntry(result, occurrence)
        if (latchedEntry !== undefined) {
          const preview = researchPreview(result)?.(latchedEntry.budget)
          if (preview && Buffer.byteLength(preview.output) <= budget) {
            if (trace && preview.output !== result.output) {
              const rawTokens = estimateTextTokens(result.output)
              const meta = {
                rawBytes: size,
                originalTokens: rawTokens,
                latchedFromPriorStep: true,
                crusherDetail: 'DelegateResearch latched report preview'
              }
              trace.recordPartTransform(
                index,
                partIndex,
                LATCH_KIND_TO_TRANSFORM[latchedEntry.kind],
                meta
              )
              trace.recordPartTransform(index, partIndex, 'research_preview', meta)
            }
            return getMemoizedOverlayPart(result, preview.output)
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
  return projected
}

export type { ShortenCrusherKind, ShortenedToolResult, ToolContext }
export {
  DEFAULT_TOOL_RESULT_HISTORY_BYTES,
  INGEST_OBSERVATION_BYTES,
  MIN_OBSERVATION_PREVIEW_BYTES,
  OBSERVATION_TOOLS,
  OLDER_OBSERVATION_PREVIEW_BYTES,
  computeToolPartOccurrences,
  projectToolHistory,
  renderToolResultAtBudget,
  researchPreview,
  resolveObservationAgeSteps,
  shortenToolResult,
  shortenToolResultWithKind
}
