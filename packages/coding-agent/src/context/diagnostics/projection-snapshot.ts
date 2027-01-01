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
import { clampCalibrationFactor } from '../budget/calibration'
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
import type { ReplayAnchorReconcileResult } from '../replay/replay-anchors'
import type { ContextDraftEntry } from '../assembly/ring-taggers'
import type { ProjectionTraceCollector } from './trace-collector'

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
 * the assembled messages, declared tools, 4-pass pipeline traces, optional admission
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

  const wireNotes: string[] = []
  const pipeline: ContextProjectionPipelineSummary = {
    promptPreset: input.promptPreset,
    taskPhase: input.taskPhase,
    cacheRetention: input.cacheRetention,
    toolChoice: input.toolChoice,
    toolsAllowed: input.toolsAllowed,
    toolsPinnedForCache: input.toolsPinnedForCache,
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

export { buildContextProjectionSnapshot }
export type { BuildContextProjectionInput }
