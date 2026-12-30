import type { ChatProviderMessage } from '@mico/ai-providers'
import type { ContextMeasurement } from '@mico/protocol/schemas'
import * as z from 'zod'
import {
  addContextMeasurementBucket,
  estimatePreparedContextTokens,
  estimateTextTokens
} from '@mico/coding-agent/primitives'
import type { TurnObservations } from '../../observations/observations'
import type { ProjectionTraceCollector } from '../world-state/trace-collector'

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

interface ActiveContextFold {
  readonly spanKey: string
  readonly gist: string
  readonly coveredToolCallIds?: readonly string[]
  readonly fromMessageIndex?: number
  readonly toMessageIndex?: number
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

interface ToolBatchDistances {
  readonly distances: ReadonlyMap<number, number>
  readonly totalToolBatches: number
  readonly lastToolMessageIndex: number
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

interface CallTargetKey {
  readonly kind: 'read' | 'glob' | 'grep' | 'write'
  readonly filePath?: string
  readonly exactKey: string
  readonly label: string
}

function normalizeTargetPath(path: string): string {
  return path.trim().replaceAll('\\', '/').replace(/^\.\//, '')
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

function identityHistoryIndex(originalIndex: number): number {
  return originalIndex
}

/**
 * Stage 4 working-view overlay: applies message-index range folds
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

export type {
  ActiveContextFold,
  AppliedRangeFoldSpan,
  RangeFoldResult,
  SnipSupersededOptions,
  SnipSupersededResult,
  ToolBatchDistances
}
export {
  applyMessageRangeFolds,
  computeToolBatchDistances,
  formatFoldedSpanNotice,
  recordArchivedWriteDiffs,
  recordRangeFoldTraces,
  snipSupersededExplorations
}
