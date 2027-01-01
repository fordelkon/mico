import type { ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import type { ContextMeasurement, ContextProjectionSnapshot } from '@mico/protocol'
import { scaleCalibratedTokenCount } from '../budget/calibration'
import { addContextMeasurementBucket } from '../budget/estimator'
import type { OptionalReferenceItem } from './optional-input'
import {
  type BuildContextProjectionInput,
  buildContextProjectionSnapshot
} from '../diagnostics/projection-snapshot'
import type {
  ReplayAnchorReconcileMeta,
  ReplayAnchorReconcileResult,
  ReplayAnchors
} from '../replay/replay-anchors'
import type { ContextDraftEntry } from './ring-taggers'
import { ProjectionTraceCollector } from '../diagnostics/trace-collector'

type ContextEntryMeta = Omit<ContextDraftEntry, 'message'>

interface OptionalAdmitSpec {
  readonly item: OptionalReferenceItem
  readonly index?: number
  readonly meta: Omit<ContextEntryMeta, 'bucket'> & {
    readonly bucket?: ContextEntryMeta['bucket']
  }
}

/**
 * Dynamic ring-aware context assembler (`ContextBuilder`).
 * Enforces 1:1 alignment across `entries`, `boundMessages`, `boundMeasurement`,
 * `_trace`, and `rawEstimatedInputTokens` by construction across Ring-1 static prefix,
 * quarantined constraints, conversation history, Step-1 dynamic references, and
 * tail-latched scoped guidance/meters.
 */
class ContextBuilder {
  private readonly entries: ContextDraftEntry[] = []
  private readonly _trace?: ProjectionTraceCollector
  private _dynamicInsertIndex?: number
  private boundMessages?: ChatProviderMessage[]
  private boundMeasurement?: ContextMeasurement
  private calibrationFactor?: number
  private _rawEstimatedInputTokens = 0

  constructor(options?: { readonly trace?: ProjectionTraceCollector }) {
    this._trace = options?.trace
  }

  get trace(): ProjectionTraceCollector | undefined {
    return this._trace
  }

  get length(): number {
    return this.entries.length
  }

  get dynamicInsertIndex(): number {
    return this._dynamicInsertIndex ?? this.entries.length
  }

  get rawEstimatedInputTokens(): number {
    return this._rawEstimatedInputTokens
  }

  add(entry: ContextDraftEntry): void {
    this.entries.push(entry)
    if (this.boundMessages) {
      this.boundMessages.push(entry.message)
    }
  }

  markDynamicInsertIndex(): void {
    this._dynamicInsertIndex = this.entries.length
  }

  toMessages(): ChatProviderMessage[] {
    return this.entries.map((entry) => entry.message)
  }

  /**
   * Binds the projected provider message array and measurement back onto this builder,
   * asserting exact 1:1 length alignment and refreshing entry message references after
   * the compression pipeline transforms tool outputs/inputs.
   */
  bindProjected(
    messages: ChatProviderMessage[],
    measurement?: ContextMeasurement,
    options?: {
      readonly calibrationFactor?: number
      readonly rawEstimatedInputTokens?: number
    }
  ): void {
    if (messages.length !== this.entries.length) {
      throw new Error(
        `ContextBuilder.bindProjected length mismatch: expected ${this.entries.length} entries, received ${messages.length} projected messages.`
      )
    }
    this.boundMessages = messages
    this.boundMeasurement = measurement
    this.calibrationFactor = options?.calibrationFactor
    if (options?.rawEstimatedInputTokens !== undefined) {
      this._rawEstimatedInputTokens = options.rawEstimatedInputTokens
    } else if (measurement !== undefined) {
      this._rawEstimatedInputTokens = measurement.estimatedInputTokens
    }
    for (let i = 0; i < messages.length; i += 1) {
      if (this.entries[i].message !== messages[i]) {
        this.entries[i] = { ...this.entries[i], message: messages[i] }
      }
    }
  }

  /**
   * Splices `entry` at `index` (clamped once) across `entries`, `boundMessages`,
   * `_dynamicInsertIndex`, and `_trace` atomically. Returns the clamped insertion index.
   */
  insertAt(index: number, entry: ContextDraftEntry): number {
    const clamped = Math.max(0, Math.min(index, this.entries.length))
    this.entries.splice(clamped, 0, entry)
    if (this.boundMessages) {
      this.boundMessages.splice(clamped, 0, entry.message)
    }
    if (this._dynamicInsertIndex !== undefined && clamped <= this._dynamicInsertIndex) {
      this._dynamicInsertIndex += 1
    }
    this._trace?.shiftFrom(clamped, 1)
    return clamped
  }

  /**
   * Budget-checks an optional context item against the bound measurement using the
   * calibrated cost, atomically updates the measurement bucket + uncalibrated raw token
   * total, and splices/appends the entry across `entries`, `boundMessages`, and `_trace`.
   */
  tryAdmit(spec: OptionalAdmitSpec): boolean {
    const { item, index, meta } = spec
    const measurement = this.boundMeasurement
    if (measurement) {
      const effectiveCost = scaleCalibratedTokenCount(item.cost, this.calibrationFactor)
      const { estimatedInputTokens, applicationInputBudgetTokens } = measurement
      if (
        applicationInputBudgetTokens &&
        estimatedInputTokens + effectiveCost > applicationInputBudgetTokens
      ) {
        return false
      }
      addContextMeasurementBucket(measurement, item.bucket, effectiveCost)
    }
    this._rawEstimatedInputTokens += item.cost
    const entry: ContextDraftEntry = {
      message: item.message,
      ring: meta.ring,
      source: meta.source,
      bucket: meta.bucket ?? item.bucket,
      label: meta.label,
      detail: meta.detail,
      sections: meta.sections
    }
    if (index === undefined) {
      this.add(entry)
    } else {
      this.insertAt(index, entry)
    }
    return true
  }

  /**
   * Runs `ReplayAnchors.reconcile` against the bound outgoing messages and syncs every
   * anchor-stripped message back onto `entries[idx].message`.
   */
  reconcileAnchors(
    anchors: ReplayAnchors,
    tools: readonly ChatProviderTool[] | undefined,
    hasExternalContext: boolean,
    meta?: ReplayAnchorReconcileMeta
  ): ReplayAnchorReconcileResult {
    const messages = this.boundMessages ?? this.toMessages()
    const result = anchors.reconcile(messages, tools, hasExternalContext, meta)
    for (const idx of result.strippedMessageIndices) {
      if (idx < this.entries.length && this.entries[idx].message !== messages[idx]) {
        this.entries[idx] = { ...this.entries[idx], message: messages[idx] }
      }
    }
    return result
  }

  getMessages(): ChatProviderMessage[] {
    return this.boundMessages ?? this.toMessages()
  }

  getEntries(): readonly ContextDraftEntry[] {
    return this.entries
  }

  buildSnapshot(
    input: Omit<BuildContextProjectionInput, 'entries' | 'messages' | 'measurement' | 'trace'> & {
      readonly measurement?: ContextMeasurement
      readonly trace?: ProjectionTraceCollector
    }
  ): ContextProjectionSnapshot {
    const measurement = input.measurement ?? this.boundMeasurement
    if (!measurement) {
      throw new Error(
        'ContextBuilder.buildSnapshot requires a bound measurement or explicit input.measurement.'
      )
    }
    const trace = input.trace ?? this._trace ?? new ProjectionTraceCollector()
    return buildContextProjectionSnapshot({
      ...input,
      entries: this.entries,
      messages: this.getMessages(),
      measurement,
      trace
    })
  }
}

export { ContextBuilder }
export type { ContextEntryMeta, OptionalAdmitSpec }
