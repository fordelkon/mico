import type {
  CacheRetention,
  ChatProviderMessage,
  ChatProviderTool,
  ThinkingSelection
} from '@mico/ai-providers'
import type {
  ContextMeasurement,
  ContextProjectionCompactionDecision,
  ContextProjectionFoldableSpan,
  ContextProjectionOptionalDecision,
  ContextProjectionPipelineSummary,
  ContextProjectionPlanFence,
  ContextProjectionSessionTaint,
  ContextProjectionSnapshot,
  ContextProjectionYoungDaly
} from '@mico/protocol'
import {
  addContextMeasurementBucket,
  clampCalibrationFactor,
  scaleCalibratedTokenCount
} from '../context-estimator'
import type { OptionalReferenceItem } from './optional-input'
import {
  formatPromptPreview,
  formatToolProjectionEntries,
  NOOP_REDACT,
  type RedactTextFn
} from './part-preview'
import {
  analyzeAnthropicWireFraming,
  buildProjectionBlocks,
  buildProjectionStepDiff,
  computeResponsesChainInfo
} from './projection-diff'
import type {
  ReplayAnchorReconcileMeta,
  ReplayAnchorReconcileResult,
  ReplayAnchors
} from './replay-anchors'
import type { ContextDraftEntry } from './ring-taggers'
import { ProjectionTraceCollector } from './trace-collector'

type ContextEntryMeta = Omit<ContextDraftEntry, 'message'>

interface OptionalAdmitSpec {
  readonly item: OptionalReferenceItem
  readonly index?: number
  readonly meta: Omit<ContextEntryMeta, 'bucket'> & {
    readonly bucket?: ContextEntryMeta['bucket']
  }
}

interface BuildContextProjectionInput {
  readonly stepIndex: number
  readonly createdAt: number
  readonly runId?: string
  readonly modelId?: string
  readonly providerId?: string
  readonly userPromptText: string
  readonly entries: readonly ContextDraftEntry[]
  readonly messages: readonly ChatProviderMessage[]
  readonly tools: readonly ChatProviderTool[] | undefined
  readonly toolChoice: 'auto' | 'none'
  readonly toolsAllowed: boolean
  readonly toolsPinnedForCache: boolean
  readonly thinkingEffort: ThinkingSelection
  readonly thinkingEffortOriginal?: ThinkingSelection
  readonly thinkingEffortOverrideReason?: string
  readonly activeExtensions?: readonly string[]
  readonly promptPreset: 'minimal' | 'frontier' | 'standard'
  readonly taskPhase: 'focused_execution' | 'verification' | 'planning_or_qa'
  readonly cacheRetention: CacheRetention
  readonly wireProtocol?: string
  readonly measurement: ContextMeasurement
  readonly trace: ProjectionTraceCollector
  readonly decisions: readonly ContextProjectionOptionalDecision[]
  readonly idleTtlExpired: boolean
  readonly idleElapsedMs?: number
  readonly cacheTtlMs?: number
  readonly midTurnSnipEnabled: boolean
  readonly reclaimedObservationTokens: number
  readonly calibrationFactor: number
  readonly calibrationSamples: number
  readonly anchorReconcile: ReplayAnchorReconcileResult
  readonly previousStepEstimatedTokens?: number
  readonly budgetExceeded?: boolean
  readonly compactionDecision?: ContextProjectionCompactionDecision
  readonly foldableSpans?: readonly ContextProjectionFoldableSpan[]
  readonly sessionTaint?: ContextProjectionSessionTaint
  readonly planFence?: ContextProjectionPlanFence
  readonly youngDaly?: ContextProjectionYoungDaly
  readonly redactText?: RedactTextFn
}

/**
 * Materializes one complete, redacted, bounded `ContextProjectionSnapshot` directly from
 * the assembled messages, declared tools, 4-stage pipeline traces, optional admission
 * decisions, and cross-step `ReplayAnchors` cache-stability result.
 */
function buildContextProjectionSnapshot(
  input: BuildContextProjectionInput
): ContextProjectionSnapshot {
  const redact: RedactTextFn = input.redactText ?? NOOP_REDACT
  const userPromptPreview = formatPromptPreview(input.userPromptText, redact)
  const effectiveCalibrationFactor =
    input.calibrationSamples > 0 ? clampCalibrationFactor(input.calibrationFactor) : 1

  const {
    blocks,
    addedBlocks,
    modifiedBlocks,
    totalRedactedSecrets: blockSecrets
  } = buildProjectionBlocks({
    messages: input.messages,
    entries: input.entries,
    trace: input.trace,
    anchorReconcile: input.anchorReconcile,
    effectiveCalibrationFactor,
    redact
  })

  const { tools, redactedSecretsCount: toolSecrets } = formatToolProjectionEntries(
    input.tools,
    input.measurement,
    redact,
    effectiveCalibrationFactor
  )
  const totalRedactedSecrets = blockSecrets + toolSecrets

  const effectiveToolsPinnedForCache =
    input.wireProtocol === 'ollama' && (!input.toolsAllowed || input.toolChoice === 'none')
      ? false
      : input.toolsPinnedForCache

  const wireNotes: string[] = []
  const pipeline: ContextProjectionPipelineSummary = {
    promptPreset: input.promptPreset,
    taskPhase: input.taskPhase,
    cacheRetention: input.cacheRetention,
    toolChoice: input.toolChoice,
    toolsAllowed: input.toolsAllowed,
    toolsPinnedForCache: effectiveToolsPinnedForCache,
    toolCount: tools.length,
    thinkingEffort: input.thinkingEffort,
    idleTtlExpired: input.idleTtlExpired,
    midTurnSnipEnabled: input.midTurnSnipEnabled,
    snippedCount: input.trace.snippedCount,
    newlySnippedCount: input.trace.newlySnippedCount,
    foldedCount: input.trace.foldedCount,
    newlyFoldedCount: input.trace.newlyFoldedCount,
    shortenedToolResults: input.measurement.shortenedToolResults ?? 0,
    archivedToolInputs: input.measurement.archivedToolInputs ?? 0,
    reclaimedObservationTokens: Math.max(0, Math.trunc(input.reclaimedObservationTokens)),
    calibrationFactor: input.calibrationFactor,
    calibrationSamples: input.calibrationSamples,
    firstDivergenceIndex: input.anchorReconcile.firstDivergenceIndex,
    toolsDigestChanged: input.anchorReconcile.toolsDigestChanged,
    prefixCacheStableBlocks: input.anchorReconcile.prefixCacheStableBlocks
  }

  if (
    input.thinkingEffortOriginal !== undefined &&
    input.thinkingEffortOriginal !== input.thinkingEffort
  ) {
    pipeline.thinkingEffortOriginal = input.thinkingEffortOriginal
    pipeline.thinkingEffortOverrideReason =
      input.thinkingEffortOverrideReason ??
      `Overridden from ${input.thinkingEffortOriginal} to ${input.thinkingEffort}`
  }
  if (input.activeExtensions && input.activeExtensions.length > 0) {
    pipeline.activeExtensions = [...input.activeExtensions]
  }
  if (input.idleElapsedMs !== undefined) {
    pipeline.idleElapsedMs = Math.max(0, Math.trunc(input.idleElapsedMs))
  }
  if (input.cacheTtlMs !== undefined) {
    pipeline.cacheTtlMs = Math.max(0, Math.trunc(input.cacheTtlMs))
  }
  if (input.budgetExceeded === true) {
    pipeline.budgetExceeded = true
  }

  if (input.wireProtocol !== undefined) {
    pipeline.wireProtocol = input.wireProtocol
    if (input.wireProtocol === 'anthropic-compatible') {
      const anthropic = analyzeAnthropicWireFraming(
        input.messages,
        blocks,
        input.tools,
        input.cacheRetention
      )
      if (anthropic.breakpoints) pipeline.anthropicCacheBreakpointIndices = anthropic.breakpoints
      wireNotes.push(...anthropic.notes)
    } else if (input.wireProtocol === 'openai-responses') {
      const chain = computeResponsesChainInfo(input.messages, input.modelId)
      pipeline.responsesPreviousResponseId = chain.previousResponseId
      if (chain.deltaStartIndex !== undefined) {
        pipeline.responsesDeltaStartIndex = chain.deltaStartIndex
      }
      wireNotes.push(...chain.notes)
    } else if (
      input.wireProtocol === 'ollama' &&
      (!input.toolsAllowed || input.toolChoice === 'none')
    ) {
      wireNotes.push('Ollama drops tool schemas when toolChoice=none.')
    }
  }
  if (wireNotes.length > 0) {
    pipeline.wireNotes = wireNotes
  }
  if (totalRedactedSecrets > 0) {
    pipeline.totalRedactedSecrets = totalRedactedSecrets
  }

  const stepDiff = buildProjectionStepDiff({
    stepIndex: input.stepIndex,
    estimatedInputTokens: input.measurement.estimatedInputTokens,
    previousStepEstimatedTokens: input.previousStepEstimatedTokens,
    idleTtlExpired: input.idleTtlExpired,
    anchorReconcile: input.anchorReconcile,
    blocks,
    addedBlocks,
    modifiedBlocks
  })
  if (stepDiff !== undefined) {
    pipeline.stepDiff = stepDiff
  }

  if (input.compactionDecision !== undefined) {
    pipeline.compactionDecision = input.compactionDecision
  }
  if (input.foldableSpans && input.foldableSpans.length > 0) {
    pipeline.foldableSpans = [...input.foldableSpans]
  }
  if (input.sessionTaint !== undefined) {
    pipeline.sessionTaint = { ...input.sessionTaint }
  }
  if (input.planFence !== undefined) {
    const sanitizedPlanFence: ContextProjectionPlanFence = {
      nextCount: input.planFence.nextCount,
      blockerCount: input.planFence.blockerCount,
      staleFiles: [...input.planFence.staleFiles],
      staleMemories: [...input.planFence.staleMemories]
    }
    if (input.planFence.goal !== undefined) {
      sanitizedPlanFence.goal = redact(input.planFence.goal).text
    }
    pipeline.planFence = sanitizedPlanFence
  }
  if (input.youngDaly !== undefined) {
    pipeline.youngDaly = { ...input.youngDaly }
  }

  const snapshot: ContextProjectionSnapshot = {
    schemaVersion: 1,
    stepIndex: input.stepIndex,
    createdAt: input.createdAt,
    userPromptPreview,
    measurement: input.measurement,
    pipeline,
    decisions: [...input.decisions],
    tools,
    blocks
  }
  if (input.runId !== undefined) snapshot.runId = input.runId
  if (input.modelId !== undefined) snapshot.modelId = input.modelId
  if (input.providerId !== undefined) snapshot.providerId = input.providerId
  return snapshot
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

export { buildContextProjectionSnapshot, ContextBuilder }
export type { BuildContextProjectionInput, ContextEntryMeta, OptionalAdmitSpec }
