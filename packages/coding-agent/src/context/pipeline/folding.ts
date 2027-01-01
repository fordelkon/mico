import type {
  ChatProviderMessage,
  ChatProviderToolCallPart,
  ChatProviderToolResultPart,
  JsonValue
} from '@mico/ai-providers'
import { ATTRIBUTED_PREFIXES, FOLDABLE_EXPLORATION_TOOLS } from '@mico/protocol'
import { hasMutatedWorkspaceFlag } from '@mico/protocol/schemas'
import * as z from 'zod'
import { estimatePartPayloadTokens, estimatePreparedContextTokens } from '../context-estimator'
import { formatObservationHandleRef } from '../observations/handle-codec'
import type { TurnObservations } from '../observations/observations'
import type { ProjectionTraceCollector } from '../projection/trace-collector'

const MAX_SLUG_CHARS = 24
const MAX_LABEL_ITEMS = 3

const ToolTargetHintSchema = z.object({
  file_path: z.string().trim().min(1).optional(),
  path: z.string().trim().min(1).optional(),
  pattern: z.string().trim().min(1).optional(),
  query: z.string().trim().min(1).optional(),
  handle: z.string().trim().min(1).optional()
})

interface ActiveContextFold {
  readonly spanKey: string
  readonly gist: string
  readonly coveredToolCallIds?: readonly string[]
  readonly fromMessageIndex?: number
  readonly toMessageIndex?: number
}

interface ComputeFoldableSpansOptions {
  /** Tool call IDs whose runtime `details.mutatedWorkspace === true` (skipped from exploration folding). */
  readonly mutatedToolCallIds?: ReadonlySet<string>
  /** Optional per-toolCallId trace details inspected for `mutatedWorkspace === true`. */
  readonly toolDetailsByCallId?: ReadonlyMap<string, JsonValue>
}

interface FoldableSpan {
  readonly spanKey: string
  readonly label: string
  readonly toolCallIds: readonly string[]
  readonly toolCount: number
  readonly estimatedTokens: number
  readonly fromMessageIndex: number
  readonly toMessageIndex: number
}

interface AppliedRangeFoldSpan {
  readonly outputIndex: number
  readonly fromMessageIndex: number
  readonly toMessageIndex: number
  readonly spanKey: string
  readonly rawBytes: number
  readonly originalTokens: number
  readonly handles: readonly string[]
  readonly removedCount: number
  readonly newlyFolded: boolean
  readonly message: ChatProviderMessage
}

interface RangeFoldResult {
  readonly messages: ChatProviderMessage[]
  readonly newlyFolded: boolean
  readonly foldedSpans: readonly AppliedRangeFoldSpan[]
  readonly mapIndex: (originalIndex: number) => number
}

interface CallIdFoldState {
  readonly foldByCallId: ReadonlyMap<string, ActiveContextFold>
  readonly emittedFoldSpans: Set<string>
  readonly stepNewlyFoldedSpans: Set<string>
  readonly observations?: TurnObservations
  readonly retroactivelyMutatedIndices?: Set<number>
  readonly trace?: ProjectionTraceCollector
}

interface RawExplorationBatch {
  readonly fromMessageIndex: number
  readonly toMessageIndex: number
  readonly results: readonly ChatProviderToolResultPart[]
}

interface RawExplorationSpan {
  readonly fromMessageIndex: number
  readonly toMessageIndex: number
  readonly results: readonly ChatProviderToolResultPart[]
}

interface ParsedToolHint {
  readonly slugCandidate?: string
  readonly displayTarget?: string
}

const EMPTY_TOOL_HINT: ParsedToolHint = {}

const toolCallHintCache = new WeakMap<
  ChatProviderToolCallPart,
  {
    readonly toolName: string
    readonly argumentsJson: string
    readonly hint: ParsedToolHint
  }
>()

function isMutatedRunCodeResult(
  part: ChatProviderToolResultPart,
  options?: ComputeFoldableSpansOptions
): boolean {
  if (part.toolName !== 'RunCode') return false
  if (options?.mutatedToolCallIds?.has(part.toolCallId)) return true
  const details = options?.toolDetailsByCallId?.get(part.toolCallId)
  if (hasMutatedWorkspaceFlag(details)) return true
  const trimmed = part.output.trim()
  if (trimmed.startsWith('{') && trimmed.includes('"mutatedWorkspace"')) {
    try {
      if (hasMutatedWorkspaceFlag(JSON.parse(trimmed))) {
        return true
      }
    } catch {
      // Non-JSON RunCode output.
    }
  }
  return false
}

function isFoldableExplorationResult(
  part: ChatProviderToolResultPart,
  options?: ComputeFoldableSpansOptions
): boolean {
  if (!FOLDABLE_EXPLORATION_TOOLS.has(part.toolName)) return false
  if (isMutatedRunCodeResult(part, options)) return false
  return true
}

function sanitizeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_CHARS)
    .replace(/-+$/g, '')
}

function extractBasenameWithoutExt(filePath: string): string {
  const normalized = filePath.replaceAll('\\', '/').replace(/\/+$/, '')
  const lastSlash = normalized.lastIndexOf('/')
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized
  const dotIndex = base.indexOf('.')
  return dotIndex > 0 ? base.slice(0, dotIndex) : base
}

function parseToolCallHint(call: ChatProviderToolCallPart | undefined): ParsedToolHint {
  if (!call) return EMPTY_TOOL_HINT
  const cached = toolCallHintCache.get(call)
  if (
    cached !== undefined &&
    cached.toolName === call.toolName &&
    cached.argumentsJson === call.argumentsJson
  ) {
    return cached.hint
  }
  let parsedArgs: z.infer<typeof ToolTargetHintSchema> | undefined
  try {
    const parsed = ToolTargetHintSchema.safeParse(JSON.parse(call.argumentsJson))
    if (parsed.success) parsedArgs = parsed.data
  } catch {
    toolCallHintCache.set(call, {
      toolName: call.toolName,
      argumentsJson: call.argumentsJson,
      hint: EMPTY_TOOL_HINT
    })
    return EMPTY_TOOL_HINT
  }
  if (!parsedArgs) {
    toolCallHintCache.set(call, {
      toolName: call.toolName,
      argumentsJson: call.argumentsJson,
      hint: EMPTY_TOOL_HINT
    })
    return EMPTY_TOOL_HINT
  }

  let hint: ParsedToolHint = EMPTY_TOOL_HINT
  const pathLike = parsedArgs.file_path ?? parsedArgs.path
  if (pathLike) {
    const cleanPath = pathLike.replaceAll('\\', '/').replace(/^\.\//, '')
    hint = {
      slugCandidate: sanitizeSlug(extractBasenameWithoutExt(cleanPath)),
      displayTarget: cleanPath
    }
  } else if (parsedArgs.pattern) {
    hint = {
      slugCandidate: sanitizeSlug(call.toolName),
      displayTarget: `"${parsedArgs.pattern.slice(0, 32)}"`
    }
  } else if (parsedArgs.query) {
    hint = {
      slugCandidate: sanitizeSlug(parsedArgs.query),
      displayTarget: `"${parsedArgs.query.slice(0, 32)}"`
    }
  } else if (parsedArgs.handle) {
    hint = {
      slugCandidate: sanitizeSlug(call.toolName),
      displayTarget: parsedArgs.handle
    }
  }
  toolCallHintCache.set(call, {
    toolName: call.toolName,
    argumentsJson: call.argumentsJson,
    hint
  })
  return hint
}

function findExcludedTrailingStartIndex(messages: readonly ChatProviderMessage[]): number {
  let lastToolIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'tool') {
      lastToolIndex = index
      break
    }
  }
  if (lastToolIndex < 0) return messages.length

  // If a newer user turn started after the last tool exchange, all prior settled exchanges
  // belong to completed historical turns and are eligible for folding.
  for (let index = lastToolIndex + 1; index < messages.length; index += 1) {
    if (messages[index].role === 'user') {
      return messages.length
    }
  }

  let start = lastToolIndex
  while (start > 0 && messages[start - 1].role === 'tool') {
    start -= 1
  }
  if (start > 0 && messages[start - 1].role === 'assistant') {
    start -= 1
  }
  return start
}

function buildSpanKey(
  spanNumber: number,
  results: readonly ChatProviderToolResultPart[],
  callsById: ReadonlyMap<string, ChatProviderToolCallPart>
): string {
  for (const result of results) {
    const hint = parseToolCallHint(callsById.get(result.toolCallId))
    if (hint.slugCandidate) {
      return `explore-${spanNumber}-${hint.slugCandidate}`
    }
  }
  const primaryToolSlug = sanitizeSlug(results[0]?.toolName ?? '')
  return primaryToolSlug ? `explore-${spanNumber}-${primaryToolSlug}` : `explore-${spanNumber}`
}

function buildSpanLabel(
  results: readonly ChatProviderToolResultPart[],
  callsById: ReadonlyMap<string, ChatProviderToolCallPart>
): string {
  const summaries: string[] = []
  const seen = new Set<string>()
  for (const result of results) {
    const hint = parseToolCallHint(callsById.get(result.toolCallId))
    const entry = hint.displayTarget ? `${result.toolName} ${hint.displayTarget}` : result.toolName
    if (seen.has(entry)) continue
    seen.add(entry)
    summaries.push(entry)
    if (summaries.length >= MAX_LABEL_ITEMS) break
  }
  const callWord = results.length === 1 ? 'call' : 'calls'
  return `${summaries.join(', ')} (${results.length} ${callWord})`
}

/**
 * Scans settled assistant+tool read-only exploration exchanges in `messages` and groups
 * contiguous exploration batches into addressable `FoldableSpan` records for `FoldContext`.
 * Excludes the most recent trailing turn/step so fresh active evidence is not offered prematurely,
 * and filters out `alreadyFoldedCallIds` while preserving stable span keys for remaining spans.
 */
function computeFoldableSpans(
  messages: readonly ChatProviderMessage[],
  alreadyFoldedCallIds?: ReadonlySet<string>,
  options?: ComputeFoldableSpansOptions
): FoldableSpan[] {
  if (messages.length === 0) return []

  const callsById = new Map<string, ChatProviderToolCallPart>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const part of message.parts) {
      if (part.type === 'tool-call') {
        callsById.set(part.toolCallId, part)
      }
    }
  }

  const scanLimit = findExcludedTrailingStartIndex(messages)
  const rawSpans: RawExplorationSpan[] = []
  let openBatches: RawExplorationBatch[] = []

  const flushOpenSpan = (): void => {
    if (openBatches.length === 0) return
    const combinedResults: ChatProviderToolResultPart[] = []
    for (const batch of openBatches) {
      combinedResults.push(...batch.results)
    }
    rawSpans.push({
      fromMessageIndex: openBatches[0].fromMessageIndex,
      toMessageIndex: openBatches[openBatches.length - 1].toMessageIndex,
      results: combinedResults
    })
    openBatches = []
  }

  for (let index = 0; index < scanLimit; index += 1) {
    const message = messages[index]
    if (message.role === 'system') continue
    if (message.role === 'user') {
      flushOpenSpan()
      continue
    }

    if (message.role === 'assistant') {
      const hasToolCalls = message.parts.some((part) => part.type === 'tool-call')
      if (!hasToolCalls) {
        flushOpenSpan()
        continue
      }

      let toolEnd = index + 1
      const batchResults: ChatProviderToolResultPart[] = []
      while (toolEnd < scanLimit && messages[toolEnd].role === 'tool') {
        const toolMessage = messages[toolEnd]
        if (toolMessage.role === 'tool') {
          batchResults.push(...toolMessage.parts)
        }
        toolEnd += 1
      }

      if (batchResults.length === 0) {
        flushOpenSpan()
        continue
      }

      const allExploration = batchResults.every((part) =>
        isFoldableExplorationResult(part, options)
      )
      const nonErrorResults = batchResults.filter((part) => !part.isError)
      if (!allExploration || nonErrorResults.length === 0) {
        flushOpenSpan()
      } else {
        openBatches.push({
          fromMessageIndex: index,
          toMessageIndex: toolEnd - 1,
          results: nonErrorResults
        })
      }
      index = toolEnd - 1
      continue
    }

    // Orphaned tool message without a preceding assistant message in the scan window.
    if (message.role !== 'tool') {
      flushOpenSpan()
      continue
    }
    const allExploration = message.parts.every((part) => isFoldableExplorationResult(part, options))
    const nonErrorResults = message.parts.filter((part) => !part.isError)
    if (!allExploration || nonErrorResults.length === 0) {
      flushOpenSpan()
    } else {
      openBatches.push({
        fromMessageIndex: index,
        toMessageIndex: index,
        results: nonErrorResults
      })
    }
  }
  flushOpenSpan()

  const foldable: FoldableSpan[] = []
  for (let spanIdx = 0; spanIdx < rawSpans.length; spanIdx += 1) {
    const span = rawSpans[spanIdx]
    const spanNumber = spanIdx + 1
    const spanKey = buildSpanKey(spanNumber, span.results, callsById)
    const remaining = alreadyFoldedCallIds
      ? span.results.filter((part) => !alreadyFoldedCallIds.has(part.toolCallId))
      : span.results
    if (remaining.length === 0) continue

    const seenCallIds = new Set<string>()
    const toolCallIds: string[] = []
    let estimatedTokens = 0
    for (const part of remaining) {
      if (seenCallIds.has(part.toolCallId)) continue
      seenCallIds.add(part.toolCallId)
      toolCallIds.push(part.toolCallId)
      estimatedTokens += Math.max(1, estimatePartPayloadTokens(part))
    }
    if (toolCallIds.length === 0) continue

    foldable.push({
      spanKey,
      label: buildSpanLabel(remaining, callsById),
      toolCallIds,
      toolCount: toolCallIds.length,
      estimatedTokens,
      fromMessageIndex: span.fromMessageIndex,
      toMessageIndex: span.toMessageIndex
    })
  }

  return foldable
}

function measureMessageRawBytes(message: ChatProviderMessage): number {
  let bytes = 0
  for (const part of message.parts) {
    if (part.type === 'text' || part.type === 'reasoning') {
      bytes += Buffer.byteLength(part.text, 'utf8')
    } else if (part.type === 'tool-call') {
      bytes += Buffer.byteLength(part.argumentsJson, 'utf8')
    } else {
      bytes += Buffer.byteLength(part.output, 'utf8')
    }
  }
  return bytes
}

function formatFoldedSpanNotice(
  fold: ActiveContextFold,
  handles: readonly string[],
  isContinuation = false
): string {
  const handleReference =
    handles.length === 1
      ? formatObservationHandleRef(handles[0])
      : handles.length > 1
        ? `ReadToolResult handles=${handles.slice(0, 4).join(',')}`
        : 'ReadToolResult'
  if (isContinuation) {
    return `[Folded into span ${fold.spanKey} (raw observations remain queryable via ${handleReference})]`
  }
  return `${ATTRIBUTED_PREFIXES.foldedSpan}${fold.spanKey}: ${fold.gist} (raw observations remain queryable via ${handleReference})]`
}

function identityHistoryIndex(originalIndex: number): number {
  return originalIndex
}

/**
 * Pass 1 working-view overlay: applies message-index range folds
 * (`fromMessageIndex`..`toMessageIndex`) onto a shallow copy of conversation
 * history without mutating durable journal messages. All covered tool results
 * are indexed into `observations` before folding so raw evidence remains
 * queryable via `ReadToolResult`.
 */
function applyMessageRangeFolds(
  history: readonly ChatProviderMessage[],
  activeFolds: readonly ActiveContextFold[] | undefined,
  observations?: TurnObservations
): RangeFoldResult {
  if (!activeFolds?.length || history.length === 0) {
    return {
      messages: [...history],
      newlyFolded: false,
      foldedSpans: [],
      mapIndex: identityHistoryIndex
    }
  }
  const rangeFolds = activeFolds
    .filter(
      (fold) =>
        fold.fromMessageIndex !== undefined &&
        fold.toMessageIndex !== undefined &&
        Number.isInteger(fold.fromMessageIndex) &&
        Number.isInteger(fold.toMessageIndex) &&
        fold.fromMessageIndex >= 0 &&
        fold.toMessageIndex >= fold.fromMessageIndex
    )
    .toSorted((a, b) => (a.fromMessageIndex ?? 0) - (b.fromMessageIndex ?? 0))

  if (rangeFolds.length === 0) {
    return {
      messages: [...history],
      newlyFolded: false,
      foldedSpans: [],
      mapIndex: identityHistoryIndex
    }
  }

  const out: ChatProviderMessage[] = []
  const foldedSpans: AppliedRangeFoldSpan[] = []
  let cursor = 0
  let newlyFolded = false

  for (const fold of rangeFolds) {
    const start = Math.max(cursor, Math.min(fold.fromMessageIndex ?? 0, history.length - 1))
    let end = Math.min(fold.toMessageIndex ?? start, history.length - 1)
    if (start > end || start < cursor) continue

    // Keep assistant tool-calls paired with their following tool results so no orphaned tool message survives.
    while (end + 1 < history.length && history[end + 1].role === 'tool') {
      end += 1
    }

    for (let i = cursor; i < start; i += 1) {
      out.push(history[i])
    }

    const handles: string[] = []
    let rawBytes = 0
    for (let i = start; i <= end; i += 1) {
      const msg = history[i]
      rawBytes += measureMessageRawBytes(msg)
      if (msg.role !== 'tool') continue
      for (const part of msg.parts) {
        const handle = observations?.index(part)
        if (handle && !handles.includes(handle)) handles.push(handle)
      }
    }
    const originalTokens = estimatePreparedContextTokens(
      history.slice(start, end + 1)
    ).estimatedInputTokens
    const foldedMessage: ChatProviderMessage = {
      role: 'user',
      parts: [{ type: 'text', text: formatFoldedSpanNotice(fold, handles, false) }]
    }
    const outputIndex = out.length
    out.push(foldedMessage)
    const spanNewlyFolded = observations ? observations.markFoldApplied(fold.spanKey) : true
    if (spanNewlyFolded) {
      newlyFolded = true
    }
    foldedSpans.push({
      outputIndex,
      fromMessageIndex: start,
      toMessageIndex: end,
      spanKey: fold.spanKey,
      rawBytes,
      originalTokens,
      handles,
      removedCount: end - start + 1,
      newlyFolded: spanNewlyFolded,
      message: foldedMessage
    })
    cursor = end + 1
  }

  for (let i = cursor; i < history.length; i += 1) {
    out.push(history[i])
  }

  const mapIndex = (originalIndex: number): number => {
    const clamped = Math.max(0, Math.min(originalIndex, history.length))
    let shift = 0
    for (const span of foldedSpans) {
      if (clamped < span.fromMessageIndex) break
      if (clamped <= span.toMessageIndex) {
        return span.outputIndex
      }
      shift += span.removedCount - 1
    }
    return clamped - shift
  }

  return { messages: out, newlyFolded, foldedSpans, mapIndex }
}

/** Builds a callId -> active fold lookup for `coveredToolCallIds` overlays. */
function buildFoldByCallIdMap(
  activeFolds: readonly ActiveContextFold[] | undefined
): ReadonlyMap<string, ActiveContextFold> {
  const foldByCallId = new Map<string, ActiveContextFold>()
  if (!activeFolds?.length) return foldByCallId
  for (const fold of activeFolds) {
    if (!fold.coveredToolCallIds?.length) continue
    for (const callId of fold.coveredToolCallIds) {
      foldByCallId.set(callId, fold)
    }
  }
  return foldByCallId
}

/**
 * Applies a `coveredToolCallIds` fold overlay to one tool result part while preserving
 * assistant/tool call pairing, CAS handle indexing, and `stage4_fold` provenance traces.
 */
function projectCallIdFoldOutput(
  result: ChatProviderToolResultPart,
  messageIndex: number,
  partIndex: number,
  rawBytes: number,
  state: CallIdFoldState
): string | undefined {
  const activeFold = state.foldByCallId.get(result.toolCallId)
  if (activeFold === undefined) return undefined
  const foldHandle = state.observations?.index(result)
  const isContinuation = state.emittedFoldSpans.has(activeFold.spanKey)
  state.emittedFoldSpans.add(activeFold.spanKey)
  let isNewFold = state.stepNewlyFoldedSpans.has(activeFold.spanKey)
  if (
    !isNewFold &&
    (!state.observations || state.observations.markFoldApplied(activeFold.spanKey))
  ) {
    state.stepNewlyFoldedSpans.add(activeFold.spanKey)
    isNewFold = true
  }
  if (isNewFold) {
    state.retroactivelyMutatedIndices?.add(messageIndex)
  }
  const foldedText = formatFoldedSpanNotice(
    activeFold,
    foldHandle ? [foldHandle] : [],
    isContinuation
  )
  state.trace?.recordFold(messageIndex, partIndex, {
    rawBytes,
    originalTokens: estimatePartPayloadTokens(result),
    artifactHandle: foldHandle,
    foldSpanKey: activeFold.spanKey,
    latchedFromPriorStep: !isNewFold
  })
  return foldedText
}

/**
 * Records `stage4_fold` traces onto the projected message list for every range
 * fold produced by `applyMessageRangeFolds`.
 */
function recordRangeFoldTraces(
  messages: readonly ChatProviderMessage[],
  foldedSpans: readonly AppliedRangeFoldSpan[],
  trace: ProjectionTraceCollector
): void {
  if (foldedSpans.length === 0) return
  const spanByMessage = new Map<ChatProviderMessage, AppliedRangeFoldSpan>()
  for (const span of foldedSpans) {
    spanByMessage.set(span.message, span)
  }
  for (let msgIndex = 0; msgIndex < messages.length; msgIndex += 1) {
    const span = spanByMessage.get(messages[msgIndex])
    if (!span) continue
    trace.recordFold(msgIndex, 0, {
      rawBytes: span.rawBytes,
      originalTokens: span.originalTokens,
      artifactHandle: span.handles[0],
      foldSpanKey: span.spanKey,
      latchedFromPriorStep: !span.newlyFolded
    })
  }
}

export {
  applyMessageRangeFolds,
  buildFoldByCallIdMap,
  computeFoldableSpans,
  formatFoldedSpanNotice,
  projectCallIdFoldOutput,
  recordRangeFoldTraces
}
export type {
  ActiveContextFold,
  AppliedRangeFoldSpan,
  CallIdFoldState,
  ComputeFoldableSpansOptions,
  FoldableSpan,
  RangeFoldResult
}
