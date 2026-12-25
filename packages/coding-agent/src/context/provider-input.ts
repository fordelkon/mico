import type {
  ChatProviderMessage,
  ChatProviderStreamInput,
  ChatProviderTool,
  ChatProviderToolResultPart,
  ThinkingSelection
} from '@mico/ai-providers'
import * as z from 'zod'
import type {
  ContextMeasurement,
  ContextProjectionSnapshot,
  ContextProjectionTransformKind
} from '../contracts'
import { ResearchResultsSchema } from '../contracts/research'
import type { ProjectionTraceCollector } from './context-builder'
import {
  addContextMeasurementBucket,
  estimatePreparedContextTokens,
  estimateTextTokens,
  type EstimateContextOptions
} from './context-estimator'
import { crushLogOrDiffObservation } from './log-crusher'
import {
  HOT_OBSERVATION_MIN_BYTES,
  HOT_WINDOW_STEPS,
  INDEXABLE_OBSERVATIONS,
  pagePreview,
  searchPreview,
  type BudgetLatchKind,
  type TurnObservations
} from './observations'
import { crushStructuredJsonObservation } from './smart-crusher'

const DEFAULT_TOOL_RESULT_HISTORY_BYTES = 64 * 1024
const INGEST_OBSERVATION_BYTES = 32 * 1024
const OLDER_OBSERVATION_PREVIEW_BYTES = 512
const MIN_OBSERVATION_PREVIEW_BYTES = 128
const SAWTOOTH_EVICTION_TARGET_RATIO = 0.75
const PHASE2_SAWTOOTH_TARGET_RATIO = 0.85
const OBSERVATION_TOOLS = new Set([
  ...INDEXABLE_OBSERVATIONS,
  'ReadToolResult',
  'SearchSkills',
  'SearchMcpTools',
  'SearchMemory'
])
const TOOL_RESULT_TRUNCATION_MARKER = '\n\n[Tool output shortened for model context.]\n\n'
// Application resource ceiling, not a claim about any provider's context window.
const MAX_SUMMARY_INPUT_BYTES = 1024 * 1024

const ReadArgsSchema = z.object({
  file_path: z.string().min(1),
  offset: z.number().int().optional(),
  limit: z.number().int().optional()
})
const WriteOrEditArgsSchema = z.object({
  file_path: z.string().min(1)
})
const SearchArgsSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().min(1).optional()
})

interface ToolContext {
  observations?: TurnObservations
  definitions: readonly ChatProviderTool[]
  historyBudgets: ReadonlyMap<string, number>
}

interface ActiveContextFold {
  readonly spanKey: string
  readonly gist: string
  readonly coveredToolCallIds?: readonly string[]
  readonly fromMessageIndex?: number
  readonly toMessageIndex?: number
}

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

interface TextInput {
  purpose: 'text'
  instructions: string
  text: string
  thinkingEffort?: ThinkingSelection
  signal: AbortSignal
}

/** Cold JSONL only. Literal strings and adjacent repetitions concatenate in source order. */
type SummaryRun = string | { readonly text: string; readonly count: number }
type SummaryRuns = readonly SummaryRun[]

type SummaryPart = ChatProviderMessage['parts'][number]

interface SummarySourceMessage {
  role: ChatProviderMessage['role']
  parts: readonly (
    | SummaryPart
    | { type: 'text'; text: SummaryRuns }
    | (Omit<Extract<SummaryPart, { type: 'tool-result' }>, 'output'> & {
        output: SummaryRuns | { sameOutputAsRecord: number; sourceToolCallId: string }
      })
  )[]
  fragment?: { messageIndex: number; partIndex: number; offset: number; totalChars: number }
}

interface SummaryInput {
  purpose: 'summary'
  instructions: string
  history: readonly SummarySourceMessage[]
  previousSummary?: string
  thinkingEffort?: ThinkingSelection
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

interface SnipSupersededOptions {
  observations?: TurnObservations
  occurrences?: ReadonlyMap<number, readonly number[]>
  retroactivelyMutatedIndices?: Set<number>
  measurement?: ContextMeasurement
  trace?: ProjectionTraceCollector
}

interface SnipSupersededResult {
  snippedCount: number
  reclaimedTokens: number
}

class ProviderInputLimitExceeded extends Error {}

function normalizeTargetPath(path: string): string {
  return path.trim().replaceAll('\\', '/').replace(/^\.\//, '')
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

interface ToolBatchDistances {
  readonly distances: ReadonlyMap<number, number>
  readonly totalToolBatches: number
  readonly lastToolMessageIndex: number
}

function computeToolBatchDistances(history: readonly ChatProviderMessage[]): ToolBatchDistances {
  const toolIndices: number[] = []
  for (let index = 0; index < history.length; index += 1) {
    if (history[index].role === 'tool') {
      toolIndices.push(index)
    }
  }
  const distances = new Map<number, number>()
  const totalToolBatches = toolIndices.length
  for (let pos = 0; pos < totalToolBatches; pos += 1) {
    distances.set(toolIndices[pos], totalToolBatches - 1 - pos)
  }
  return {
    distances,
    totalToolBatches,
    lastToolMessageIndex: totalToolBatches > 0 ? toolIndices[totalToolBatches - 1] : -1
  }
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

type ShortenCrusherKind =
  | 'smart_crusher'
  | 'log_crusher'
  | 'head_tail_slice'
  | 'page_preview'
  | 'search_preview'
  | 'research_preview'

const LATCH_KIND_TO_TRANSFORM = {
  duplicate: 'duplicate_collapse',
  idle_ttl: 'idle_ttl_sweep',
  sawtooth_p1: 'sawtooth_phase1',
  sawtooth_p2: 'sawtooth_phase2',
  eviction: 'sawtooth_phase2'
} as const satisfies Record<BudgetLatchKind, ContextProjectionTransformKind>

function renderToolResultAtBudget(
  result: ChatProviderToolResultPart,
  budget: number,
  handle?: string,
  onCrushed?: (crusher: ShortenCrusherKind, detail: string) => void
): ChatProviderToolResultPart {
  const size = Buffer.byteLength(result.output)
  if (size <= budget) return result
  if (!result.isError) {
    if (result.toolName === 'ReadToolResult') {
      const preview = pagePreview(result)
      if (preview) {
        const rendered = preview(budget)
        if (rendered !== result) {
          onCrushed?.('page_preview', 'ReadToolResult JSON page preview')
        }
        return rendered
      }
    } else {
      const preview = searchPreview(result)
      if (preview) {
        const rendered = preview(budget)
        if (rendered !== result) {
          onCrushed?.('search_preview', `${result.toolName} whole-entry JSON preview`)
        }
        return rendered
      }
    }
  }
  if (result.toolName === 'DelegateResearch' && !result.isError) {
    const preview = researchPreview(result)?.(Math.floor(budget / 8))
    if (preview && Buffer.byteLength(preview.output) <= budget) {
      onCrushed?.('research_preview', 'DelegateResearch per-task report preview')
      return preview
    }
  }
  const shortened = shortenToolResultWithKind(result, budget, handle)
  onCrushed?.(shortened.crusher, shortened.detail)
  return shortened.part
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
  const handleSuffix =
    handles.length === 1
      ? ` handle=${handles[0]}`
      : handles.length > 1
        ? ` handles=${handles.slice(0, 4).join(',')}`
        : ''
  if (isContinuation) {
    return `[Folded into span ${fold.spanKey} (raw observations remain queryable via ReadToolResult${handleSuffix})]`
  }
  return `[Folded span ${fold.spanKey}: ${fold.gist} (raw observations remain queryable via ReadToolResult${handleSuffix})]`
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

/**
 * Applies message-index range folds (`fromMessageIndex`..`toMessageIndex`) onto a
 * shallow copy of conversation history without mutating durable journal messages.
 * All covered tool results are indexed into `observations` before folding so raw
 * evidence remains queryable via `ReadToolResult`.
 */
interface RangeFoldResult {
  readonly messages: ChatProviderMessage[]
  readonly newlyFolded: boolean
  readonly foldedSpans: readonly AppliedRangeFoldSpan[]
  readonly mapIndex: (originalIndex: number) => number
}

function identityHistoryIndex(originalIndex: number): number {
  return originalIndex
}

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

interface CallTargetKey {
  readonly kind: 'read' | 'glob' | 'grep' | 'write'
  readonly filePath?: string
  readonly exactKey: string
  readonly label: string
}

function parseCallTargetKey(toolName: string, argumentsJson: string): CallTargetKey | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(argumentsJson)
  } catch {
    return undefined
  }
  if (toolName === 'Read') {
    const parsed = ReadArgsSchema.safeParse(raw)
    if (!parsed.success) return undefined
    const filePath = normalizeTargetPath(parsed.data.file_path)
    const sliceKey = `${parsed.data.offset ?? ''}:${parsed.data.limit ?? ''}`
    return {
      kind: 'read',
      filePath,
      exactKey: `Read:${filePath}:${sliceKey}`,
      label: filePath
    }
  }
  if (toolName === 'Write' || toolName === 'Edit') {
    const parsed = WriteOrEditArgsSchema.safeParse(raw)
    if (!parsed.success) return undefined
    const filePath = normalizeTargetPath(parsed.data.file_path)
    return {
      kind: 'write',
      filePath,
      exactKey: `Write:${filePath}`,
      label: filePath
    }
  }
  if (toolName === 'Glob' || toolName === 'Grep') {
    const parsed = SearchArgsSchema.safeParse(raw)
    if (!parsed.success) return undefined
    const normalizedPath = parsed.data.path ? normalizeTargetPath(parsed.data.path) : undefined
    return {
      kind: toolName === 'Glob' ? 'glob' : 'grep',
      filePath: normalizedPath,
      exactKey: `${toolName}:${parsed.data.pattern}:${normalizedPath ?? ''}`,
      label: normalizedPath
        ? `"${parsed.data.pattern}" in ${normalizedPath}`
        : `"${parsed.data.pattern}"`
    }
  }
  return undefined
}

/**
 * Stage 3 — Zero-LLM Snip: conservatively collapses older completed read-only
 * `Glob`/`Grep`/`Read` tool results whose exact file/path was subsequently edited
 * or re-read into compact 1-line receipts with CAS handles, strictly monotonically
 * latched in `TurnObservations` so they never re-inflate on subsequent steps.
 */
function snipSupersededExplorations(
  messages: ChatProviderMessage[],
  options: SnipSupersededOptions = {}
): SnipSupersededResult {
  const { observations, occurrences, retroactivelyMutatedIndices, measurement, trace } = options
  const { lastToolMessageIndex } = computeToolBatchDistances(messages)
  if (lastToolMessageIndex <= 0) return { snippedCount: 0, reclaimedTokens: 0 }

  // Index call targets by toolCallId and track the latest completed/settled message index per key/path.
  const callTargets = new Map<string, CallTargetKey>()
  const latestMutationByPath = new Map<string, number>()
  const latestReadByExactKey = new Map<string, number>()
  const latestReadByPath = new Map<string, number>()
  const latestSearchByExactKey = new Map<string, number>()

  for (let msgIndex = 0; msgIndex < messages.length; msgIndex += 1) {
    const message = messages[msgIndex]
    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.type !== 'tool-call') continue
        const target = parseCallTargetKey(part.toolName, part.argumentsJson)
        if (target) callTargets.set(part.toolCallId, target)
      }
    } else if (message.role === 'tool') {
      for (const part of message.parts) {
        if (part.isError) continue
        const target = callTargets.get(part.toolCallId)
        if (!target) continue
        if (target.kind === 'write' && target.filePath) {
          latestMutationByPath.set(target.filePath, msgIndex)
        } else if (target.kind === 'read' && target.filePath) {
          latestReadByExactKey.set(target.exactKey, msgIndex)
          latestReadByPath.set(target.filePath, msgIndex)
        } else if (target.kind === 'glob' || target.kind === 'grep') {
          latestSearchByExactKey.set(target.exactKey, msgIndex)
        }
      }
    }
  }

  let snippedCount = 0
  let reclaimedTokens = 0

  for (let msgIndex = 0; msgIndex < lastToolMessageIndex; msgIndex += 1) {
    const message = messages[msgIndex]
    if (message.role !== 'tool') continue
    const partOccurrences = occurrences?.get(msgIndex)
    let modifiedMessage = false
    const updatedParts = message.parts.map((part, partIndex) => {
      if (part.isError) return part
      if (part.toolName !== 'Read' && part.toolName !== 'Glob' && part.toolName !== 'Grep') {
        return part
      }
      const target = callTargets.get(part.toolCallId)
      if (!target) return part

      let reason: string | undefined
      if (target.kind === 'read' && target.filePath) {
        const mutatedLater = (latestMutationByPath.get(target.filePath) ?? -1) > msgIndex
        const rereadExact = (latestReadByExactKey.get(target.exactKey) ?? -1) > msgIndex
        const rereadPath = (latestReadByPath.get(target.filePath) ?? -1) > msgIndex
        if (mutatedLater) reason = 'superseded by later edit'
        else if (rereadExact || rereadPath) reason = 'superseded by later read'
      } else if (target.kind === 'glob' || target.kind === 'grep') {
        if ((latestSearchByExactKey.get(target.exactKey) ?? -1) > msgIndex) {
          reason = 'superseded by repeated search'
        } else if (
          target.kind === 'grep' &&
          target.filePath &&
          (latestMutationByPath.get(target.filePath) ?? -1) > msgIndex
        ) {
          reason = 'superseded by later edit'
        }
      }

      if (!reason) return part

      const occurrence = partOccurrences?.[partIndex] ?? 0
      const existingSnip = observations?.getLatchedSnip(part, occurrence)
      if (existingSnip !== undefined) {
        if (part.output === existingSnip) return part
        trace?.recordSnip(msgIndex, partIndex, {
          rawBytes: Buffer.byteLength(part.output, 'utf8'),
          originalTokens: estimateTextTokens(part.output),
          artifactHandle: observations?.index(part),
          latchedFromPriorStep: true
        })
        modifiedMessage = true
        return { ...part, output: existingSnip }
      }

      const handle = observations?.index(part)
      const handleSuffix = handle ? ` ReadToolResult handle=${handle}` : ''
      const receipt = `[Snipped ${part.toolName} ${target.label} (${reason}).${handleSuffix}]`
      if (Buffer.byteLength(part.output, 'utf8') <= Buffer.byteLength(receipt, 'utf8')) {
        return part
      }

      const rawBytes = Buffer.byteLength(part.output, 'utf8')
      const beforeTokens = estimateTextTokens(part.output)
      const afterTokens = estimateTextTokens(receipt)
      if (afterTokens >= beforeTokens) return part

      observations?.latchSnip(part, receipt, occurrence)
      retroactivelyMutatedIndices?.add(msgIndex)
      trace?.recordSnip(msgIndex, partIndex, {
        rawBytes,
        originalTokens: beforeTokens,
        artifactHandle: handle,
        latchedFromPriorStep: false
      })
      modifiedMessage = true
      snippedCount += 1
      const saved = beforeTokens - afterTokens
      reclaimedTokens += saved
      if (measurement) {
        addContextMeasurementBucket(measurement, 'toolObservations', -saved)
      }
      return { ...part, output: receipt }
    })

    if (modifiedMessage) {
      messages[msgIndex] = { ...message, parts: updatedParts }
    }
  }

  return { snippedCount, reclaimedTokens }
}

/** Projects accepted values into one request; source lifetimes belong to the caller. */
function prepareTurnInput(input: TurnInput): PreparedProviderInput {
  input.signal.throwIfAborted()
  const observations = input.toolContext?.observations
  const calibrationOptions: EstimateContextOptions | undefined =
    input.calibrationFactor !== undefined
      ? { calibrationFactor: input.calibrationFactor }
      : undefined
  const rangeFolded = applyMessageRangeFolds(input.history, input.activeFolds, observations)
  const history = input.prepareMessages(rangeFolded.messages, rangeFolded.mapIndex)
  const occurrences = computeToolPartOccurrences(history, observations)
  const batchInfo = computeToolBatchDistances(history)
  const retroactivelyMutatedIndices = new Set<number>()
  if (rangeFolded.newlyFolded) {
    retroactivelyMutatedIndices.add(0)
  }
  const idleReclaimed = { tokens: 0 }
  const archivedTracker = { count: 0 }
  const trace = input.trace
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
      trace
    ),
    thinkingEffort: input.thinkingEffort,
    signal: input.signal
  }
  if (trace && rangeFolded.foldedSpans.length > 0) {
    const spanByMessage = new Map<ChatProviderMessage, AppliedRangeFoldSpan>()
    for (const span of rangeFolded.foldedSpans) {
      spanByMessage.set(span.message, span)
    }
    for (let msgIndex = 0; msgIndex < request.messages.length; msgIndex += 1) {
      const span = spanByMessage.get(request.messages[msgIndex])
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
  if (input.toolContext && input.toolsAllowed !== false)
    request.tools = input.toolContext.definitions
  let measurement = estimatePreparedContextTokens(
    request.messages,
    request.tools,
    calibrationOptions
  )
  const tokensAfterInitialProject = measurement.estimatedInputTokens

  // Stage 3 — Zero-LLM Snip runs on explicit request or idle sweeps before budget checks.
  if (input.snipSuperseded || input.idleTtlExpired) {
    const snipped = snipSupersededExplorations(request.messages, {
      observations,
      occurrences,
      retroactivelyMutatedIndices,
      measurement,
      trace
    })
    if (snipped.reclaimedTokens > 0 && input.idleTtlExpired) {
      // Already reflected in `tokensAfterInitialProject - measurement.estimatedInputTokens`.
    }
  }

  const budget = input.applicationInputBudgetTokens
  if (budget) {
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
        input.stepIndex,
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
          input.toolContext,
          input.idleTtlExpired,
          occurrences,
          retroactivelyMutatedIndices,
          batchInfo,
          input.stepIndex,
          undefined,
          input.activeFolds,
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
            input.stepIndex,
            trace
          )
        }
      }
    }
    measurement.applicationInputBudgetTokens = budget
  }
  if (archivedTracker.count > 0) {
    measurement.archivedToolInputs = archivedTracker.count
  }
  const shortened = finalizeHistory(
    history,
    request.messages,
    retroactivelyMutatedIndices,
    observations,
    trace
  )
  if (shortened) measurement.shortenedToolResults = shortened
  const reclaimedObservationTokens =
    idleReclaimed.tokens + Math.max(0, tokensAfterInitialProject - measurement.estimatedInputTokens)
  return { request, measurement, reclaimedObservationTokens }
}

function prepareTextInput(input: TextInput | SummaryInput): ChatProviderStreamInput {
  input.signal.throwIfAborted()
  const text =
    input.purpose === 'summary'
      ? renderSummarySource(input.history, input.instructions, input.previousSummary)
      : input.text
  return {
    messages: [
      { role: 'system', parts: [{ type: 'text', text: input.instructions }] },
      { role: 'user', parts: [{ type: 'text', text }] }
    ],
    thinkingEffort: input.thinkingEffort ?? 'none',
    signal: input.signal
  }
}

/**
 * Prefix-immutable tool history projection (NVlabs/SoL-Pi ObservationPack + KV-cache invariant):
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
function extractArchivedHandle(argumentsJson: string): string | undefined {
  const match = /handle=([0-9a-f]{24})/.exec(argumentsJson)
  return match?.[1]
}

function recordArchivedWriteDiffs(
  before: readonly ChatProviderMessage[],
  after: readonly ChatProviderMessage[],
  trace: ProjectionTraceCollector,
  extraTransform?: 'idle_ttl_sweep',
  latchedFromPriorStep = false
): void {
  const len = Math.min(before.length, after.length)
  for (let msgIndex = 0; msgIndex < len; msgIndex += 1) {
    const prev = before[msgIndex]
    const next = after[msgIndex]
    if (prev === next || prev.role !== 'assistant' || next.role !== 'assistant') continue
    for (let partIndex = 0; partIndex < next.parts.length; partIndex += 1) {
      const prevPart = prev.parts[partIndex]
      const nextPart = next.parts[partIndex]
      if (
        prevPart?.type === 'tool-call' &&
        nextPart?.type === 'tool-call' &&
        prevPart.argumentsJson !== nextPart.argumentsJson
      ) {
        const meta = {
          rawBytes: Buffer.byteLength(prevPart.argumentsJson, 'utf8'),
          originalTokens: estimateTextTokens(prevPart.argumentsJson),
          artifactHandle: extractArchivedHandle(nextPart.argumentsJson),
          latchedFromPriorStep
        }
        trace.recordPartTransform(msgIndex, partIndex, 'write_archived', meta)
        if (extraTransform) {
          trace.recordPartTransform(msgIndex, partIndex, extraTransform, meta)
        }
      }
    }
  }
}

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
        return { ...result, output: foldedText }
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
        return { ...result, output: latchedSnip }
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
            return preview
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

/** Keep assignment names and failures intact, even when only a few lines of each report fit. */
function researchPreview(result: ChatProviderToolResultPart) {
  try {
    const tasks = ResearchResultsSchema.parse(JSON.parse(result.output))
    return (reportBytes: number): ChatProviderToolResultPart => ({
      ...result,
      output: JSON.stringify(
        tasks.map((task) => {
          if (task.status === 'failed' || Buffer.byteLength(task.report) <= reportBytes) return task
          return {
            ...task,
            report: shortenToolResult({ ...result, output: task.report }, reportBytes).output
          }
        })
      )
    })
  } catch {
    return undefined
  }
}

/**
 * Only the projected tool arrays are editable.
 * Phase 1 performs a sawtooth high-water batch sweep across older non-newest-batch
 * observations down to 75% of budget so one prefix rewrite buys headroom for many
 * subsequent cache-stable steps. To honor the 2-turn hot window (`HOT_WINDOW_STEPS = 2`),
 * Phase 1 sweeps cold non-error (`ageSteps >= 2`) observations first, then cold errors,
 * then hot non-errors, then hot non-newest errors while leaving the newest batch intact.
 * Phase 2 runs an exact chronological binary-search shrink targeting 85% of budget
 * (sawtooth headroom) instead of 100% so subsequent steps do not thrash the prefix.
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

interface ShortenedToolResult {
  readonly part: ChatProviderToolResultPart
  readonly crusher: ShortenCrusherKind
  readonly detail: string
}

function classifyLogCrusherDetail(crushedLog: string): string {
  if (crushedLog.includes('[Crushed unified diff')) {
    return 'Unified diff crushed preserving headers & hunks'
  }
  if (crushedLog.includes('[Crushed grep output')) {
    return 'Grep listing crushed preserving per-file samples'
  }
  return 'Command log crushed preserving causal errors & summary'
}

function shortenToolResultWithKind(
  result: ChatProviderToolResultPart,
  budget: number,
  handle?: string
): ShortenedToolResult {
  // Structured JSON observation outputs use SmartCrusher so object keys, high-entropy
  // identifiers, and array boundary samples survive without producing broken JSON.
  if (!result.isError && OBSERVATION_TOOLS.has(result.toolName)) {
    const crushed = crushStructuredJsonObservation(result.output, budget, handle)
    if (crushed !== null) {
      return {
        part: { ...result, output: crushed },
        crusher: 'smart_crusher',
        detail: 'Structured JSON crushed preserving keys & boundary samples'
      }
    }
  }
  // Non-JSON bulky logs, diffs, and grep listings (including failed Bash test/build logs)
  // use deterministic evidence-preserving log crushing before falling back to head/tail slicing.
  if (OBSERVATION_TOOLS.has(result.toolName)) {
    const crushedLog = crushLogOrDiffObservation(result.output, {
      toolName: result.toolName,
      handle,
      maxBytes: budget,
      isError: result.isError
    })
    if (crushedLog !== undefined) {
      return {
        part: { ...result, output: crushedLog },
        crusher: 'log_crusher',
        detail: classifyLogCrusherDetail(crushedLog)
      }
    }
  }
  const marker = handle
    ? `\n\n[Tool output shortened. ReadToolResult handle=${handle}]\n\n`
    : TOOL_RESULT_TRUNCATION_MARKER
  const bytes = Buffer.from(result.output)
  const contentBytes = budget - Buffer.byteLength(marker)
  if (contentBytes <= 0)
    return {
      part: { ...result, output: TOOL_RESULT_TRUNCATION_MARKER.slice(0, budget) },
      crusher: 'head_tail_slice',
      detail: 'Tight budget truncation marker'
    }
  // Keep Bash output tail-biased so failing test assertions and error summaries survive shortening.
  const headRatio = result.toolName === 'Bash' ? 0.25 : 0.75
  const headBytes = Math.floor(contentBytes * headRatio)
  const tailBytes = contentBytes - headBytes
  let headEnd = headBytes
  while (headEnd > 0 && (bytes[headEnd] & 0xc0) === 0x80) headEnd -= 1
  let tailStart = bytes.byteLength - tailBytes
  while (tailStart < bytes.byteLength && (bytes[tailStart] & 0xc0) === 0x80) tailStart += 1
  return {
    part: {
      ...result,
      output: `${bytes.subarray(0, headEnd).toString()}${marker}${bytes.subarray(tailStart).toString()}`
    },
    crusher: 'head_tail_slice',
    detail:
      result.toolName === 'Bash'
        ? '25% head / 75% tail byte slice'
        : '75% head / 25% tail byte slice'
  }
}

function shortenToolResult(
  result: ChatProviderToolResultPart,
  budget: number,
  handle?: string
): ChatProviderToolResultPart {
  return shortenToolResultWithKind(result, budget, handle).part
}

/** Keep all summary evidence or refuse before dispatch; never silently accept a partial source. */
function renderSummarySource(
  messages: readonly SummarySourceMessage[],
  instructions: string,
  previousSummary?: string
): string {
  const fragments: string[] = []
  let bytes = Buffer.byteLength(instructions)
  const append = (fragment: string): void => {
    bytes += Buffer.byteLength(fragment)
    if (bytes > MAX_SUMMARY_INPUT_BYTES)
      throw new ProviderInputLimitExceeded(
        'The conversation summary input exceeds the 1 MiB application safety limit. The history is unchanged. Start a new conversation with the relevant details to continue.'
      )
    fragments.push(fragment)
  }
  if (previousSummary)
    append(
      `<previous-checkpoint>\n${JSON.stringify(previousSummary).replaceAll('<', '\\u003c')}\n</previous-checkpoint>\n`
    )
  append('<conversation>\n')
  let hasContent = false
  for (const message of messages) {
    const parts = message.parts.filter((part) => part.type !== 'reasoning')
    if (!parts.length) continue
    if (hasContent) append('\n')
    hasContent = true
    // JSON lines retain call IDs, roles and error flags without letting embedded
    // newlines or closing tags masquerade as transcript structure. Replay metadata
    // and private reasoning are deliberately outside the summarizer's evidence.
    const record = { role: message.role, parts }
    append(
      JSON.stringify(
        message.fragment ? { ...record, fragment: message.fragment } : record
      ).replaceAll('<', '\\u003c')
    )
  }
  append('\n</conversation>')
  return fragments.join('')
}

export {
  HOT_OBSERVATION_MIN_BYTES,
  HOT_WINDOW_STEPS,
  PHASE2_SAWTOOTH_TARGET_RATIO,
  prepareTextInput,
  prepareTurnInput,
  ProviderInputLimitExceeded,
  snipSupersededExplorations
}
export type {
  ActiveContextFold,
  PreparedProviderInput,
  SnipSupersededOptions,
  SnipSupersededResult,
  SummaryRun,
  SummarySourceMessage,
  TurnInput
}
