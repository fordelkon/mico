import type { ChatProviderMessage } from '@mico/ai-providers'
import type { ContextProjectionTransformKind } from '@mico/protocol'

interface PartTransformMeta {
  readonly rawBytes?: number
  readonly originalTokens?: number
  readonly artifactHandle?: string
  readonly foldSpanKey?: string
  readonly latchedFromPriorStep?: boolean
  readonly observationAgeSteps?: number
  readonly inHotWindow?: boolean
  readonly crusherDetail?: string
}

interface PartTransformTrace {
  rawBytes?: number
  originalTokens?: number
  readonly transforms: ContextProjectionTransformKind[]
  artifactHandle?: string
  foldSpanKey?: string
  latchedFromPriorStep?: boolean
  observationAgeSteps?: number
  inHotWindow?: boolean
  crusherDetail?: string
}

function shiftPartKeySet(keys: Set<string>, insertIndex: number, delta: number): void {
  const shifted = new Set<string>()
  for (const k of keys) {
    const sep = k.indexOf(':')
    const msgIdx = Number(k.slice(0, sep))
    const partIdx = Number(k.slice(sep + 1))
    const nextMsgIdx = msgIdx >= insertIndex ? msgIdx + delta : msgIdx
    shifted.add(`${nextMsgIdx}:${partIdx}`)
  }
  keys.clear()
  for (const k of shifted) keys.add(k)
}

/**
 * Collects per-message and per-part transformation provenance while `prepareTurnInput`
 * runs the 4-stage context pressure pipeline (ingest cap, dedup, idle-TTL sweep,
 * sawtooth eviction, SmartCrusher/LogCrusher/preview shortening, Stage-3 snip,
 * Stage-4 fold, write archival, and OpenAI Responses anchor stripping).
 */
class ProjectionTraceCollector {
  private readonly partTraces = new Map<string, PartTransformTrace>()
  private readonly anchorStrippedIndices = new Set<number>()
  private readonly snippedKeys = new Set<string>()
  private readonly newlySnippedKeys = new Set<string>()
  private readonly foldedKeys = new Set<string>()
  private readonly newlyFoldedKeys = new Set<string>()

  private key(messageIndex: number, partIndex: number): string {
    return `${messageIndex}:${partIndex}`
  }

  private ensurePart(messageIndex: number, partIndex: number): PartTransformTrace {
    const k = this.key(messageIndex, partIndex)
    let trace = this.partTraces.get(k)
    if (!trace) {
      trace = { transforms: [] }
      this.partTraces.set(k, trace)
    }
    return trace
  }

  private applyMeta(trace: PartTransformTrace, meta?: PartTransformMeta): void {
    if (!meta) return
    if (meta.rawBytes !== undefined && trace.rawBytes === undefined) {
      trace.rawBytes = meta.rawBytes
    }
    if (meta.originalTokens !== undefined && trace.originalTokens === undefined) {
      trace.originalTokens = meta.originalTokens
    }
    if (meta.artifactHandle !== undefined && trace.artifactHandle === undefined) {
      trace.artifactHandle = meta.artifactHandle
    }
    if (meta.foldSpanKey !== undefined && trace.foldSpanKey === undefined) {
      trace.foldSpanKey = meta.foldSpanKey
    }
    if (meta.latchedFromPriorStep === false) {
      trace.latchedFromPriorStep = false
    } else if (meta.latchedFromPriorStep === true && trace.latchedFromPriorStep === undefined) {
      trace.latchedFromPriorStep = true
    }
    if (meta.observationAgeSteps !== undefined) {
      trace.observationAgeSteps = meta.observationAgeSteps
    }
    if (meta.inHotWindow !== undefined) {
      trace.inHotWindow = meta.inHotWindow
    }
    if (meta.crusherDetail !== undefined) {
      trace.crusherDetail = meta.crusherDetail
    }
  }

  /** Records non-transform observation metadata (such as hot-window age) on a part. */
  recordPartMetadata(
    messageIndex: number,
    partIndex: number,
    meta: Pick<PartTransformMeta, 'observationAgeSteps' | 'inHotWindow' | 'crusherDetail'>
  ): void {
    const trace = this.ensurePart(messageIndex, partIndex)
    this.applyMeta(trace, meta)
  }

  recordPartTransform(
    messageIndex: number,
    partIndex: number,
    transform: ContextProjectionTransformKind,
    meta?: PartTransformMeta
  ): void {
    const trace = this.ensurePart(messageIndex, partIndex)
    if (!trace.transforms.includes(transform)) {
      trace.transforms.push(transform)
    }
    this.applyMeta(trace, meta)
  }

  recordSnip(messageIndex: number, partIndex: number, meta?: PartTransformMeta): void {
    const k = this.key(messageIndex, partIndex)
    this.snippedKeys.add(k)
    if (meta?.latchedFromPriorStep !== true) {
      this.newlySnippedKeys.add(k)
    }
    this.recordPartTransform(messageIndex, partIndex, 'stage3_snip', meta)
  }

  recordFold(messageIndex: number, partIndex: number, meta?: PartTransformMeta): void {
    const k = this.key(messageIndex, partIndex)
    this.foldedKeys.add(k)
    if (meta?.latchedFromPriorStep !== true) {
      this.newlyFoldedKeys.add(k)
    }
    this.recordPartTransform(messageIndex, partIndex, 'stage4_fold', meta)
  }

  recordAnchorStripped(messageIndex: number): void {
    this.anchorStrippedIndices.add(messageIndex)
  }

  /**
   * Clears tool-result part traces before a second `projectToolHistory` pass (e.g. after
   * `archiveWrites` frees room) while preserving assistant `write_archived` and user range-fold traces.
   */
  clearToolResultTraces(messages: readonly ChatProviderMessage[]): void {
    for (const k of this.partTraces.keys()) {
      const sep = k.indexOf(':')
      const msgIdx = Number(k.slice(0, sep))
      if (messages[msgIdx]?.role === 'tool') {
        this.partTraces.delete(k)
        this.snippedKeys.delete(k)
        this.newlySnippedKeys.delete(k)
        this.foldedKeys.delete(k)
        this.newlyFoldedKeys.delete(k)
      }
    }
  }

  /** Shifts recorded indices forward when an optional entry is spliced in at `insertIndex`. */
  shiftFrom(insertIndex: number, delta = 1): void {
    if (delta === 0) return
    const shiftedParts = new Map<string, PartTransformTrace>()
    for (const [k, trace] of this.partTraces) {
      const sep = k.indexOf(':')
      const msgIdx = Number(k.slice(0, sep))
      const partIdx = Number(k.slice(sep + 1))
      const nextMsgIdx = msgIdx >= insertIndex ? msgIdx + delta : msgIdx
      shiftedParts.set(this.key(nextMsgIdx, partIdx), trace)
    }
    this.partTraces.clear()
    for (const [k, trace] of shiftedParts) this.partTraces.set(k, trace)

    shiftPartKeySet(this.snippedKeys, insertIndex, delta)
    shiftPartKeySet(this.newlySnippedKeys, insertIndex, delta)
    shiftPartKeySet(this.foldedKeys, insertIndex, delta)
    shiftPartKeySet(this.newlyFoldedKeys, insertIndex, delta)

    const shiftedAnchors = new Set<number>()
    for (const idx of this.anchorStrippedIndices) {
      shiftedAnchors.add(idx >= insertIndex ? idx + delta : idx)
    }
    this.anchorStrippedIndices.clear()
    for (const idx of shiftedAnchors) this.anchorStrippedIndices.add(idx)
  }

  getPartTrace(messageIndex: number, partIndex: number): PartTransformTrace | undefined {
    return this.partTraces.get(this.key(messageIndex, partIndex))
  }

  isAnchorStripped(messageIndex: number): boolean {
    return this.anchorStrippedIndices.has(messageIndex)
  }

  get snippedCount(): number {
    return this.snippedKeys.size
  }

  get newlySnippedCount(): number {
    return this.newlySnippedKeys.size
  }

  get foldedCount(): number {
    return this.foldedKeys.size
  }

  get newlyFoldedCount(): number {
    return this.newlyFoldedKeys.size
  }
}

export type { PartTransformMeta, PartTransformTrace }
export { ProjectionTraceCollector }
