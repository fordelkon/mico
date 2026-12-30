import type { CacheRetention, ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import type {
  ContextProjectionBlock,
  ContextProjectionCacheStatus,
  ContextProjectionDiffStatus,
  ContextProjectionPart,
  ContextProjectionStepDiff,
  ContextProjectionTransformKind
} from '@mico/protocol'
import { estimateTextTokens } from '@mico/coding-agent/primitives'
import { computeMessageDigest, type ReplayAnchorReconcileResult } from '../replay-anchors'
import {
  getMemoizedPartMetrics,
  parseCheckpointSections,
  parseRecalledMemorySlots,
  type RedactTextFn,
  scaleCalibratedTokenCount
} from './artifact-preview'
import type { ContextDraftEntry } from './ring-taggers'
import {
  type PartTransformMeta,
  type PartTransformTrace,
  ProjectionTraceCollector
} from './trace-collector'

const COMPRESSION_TRANSFORMS = new Set<ContextProjectionTransformKind>([
  'ingest_cap',
  'duplicate_collapse',
  'idle_ttl_sweep',
  'sawtooth_phase1',
  'sawtooth_phase2',
  'smart_crusher',
  'log_crusher',
  'head_tail_slice',
  'page_preview',
  'search_preview',
  'research_preview',
  'stage3_snip',
  'stage4_fold',
  'write_archived'
])

interface AnthropicWireAnalysis {
  readonly breakpoints?: number[]
  readonly notes: string[]
}

interface ResponsesChainInfo {
  readonly previousResponseId: string | null
  readonly deltaStartIndex?: number
  readonly notes: string[]
}

interface BuildProjectionBlocksInput {
  readonly messages: readonly ChatProviderMessage[]
  readonly entries: readonly ContextDraftEntry[]
  readonly trace: ProjectionTraceCollector
  readonly anchorReconcile: ReplayAnchorReconcileResult
  readonly effectiveCalibrationFactor: number
  readonly redact: RedactTextFn
}

interface BuildProjectionBlocksResult {
  readonly blocks: ContextProjectionBlock[]
  readonly addedBlocks: number
  readonly modifiedBlocks: number
  readonly totalRedactedSecrets: number
}

interface BuildProjectionStepDiffInput {
  readonly stepIndex: number
  readonly estimatedInputTokens: number
  readonly previousStepEstimatedTokens?: number
  readonly idleTtlExpired: boolean
  readonly anchorReconcile: ReplayAnchorReconcileResult
  readonly blocks: readonly ContextProjectionBlock[]
  readonly addedBlocks: number
  readonly modifiedBlocks: number
}

function hasAnthropicCacheablePart(message: ChatProviderMessage): boolean {
  if (message.role === 'tool') {
    return message.parts.some((part) => part.type === 'tool-result')
  }
  if (message.role === 'user') {
    return message.parts.some((part) => part.type === 'text')
  }
  return false
}

/**
 * Computes Anthropic `cache_control` user-message breakpoint indices and wire framing
 * notes matching `packages/ai-providers/src/adapters/anthropic-compatible.ts` (system +
 * tools[last] only when present, plus up to 2 latest merged wire user turns).
 */
function analyzeAnthropicWireFraming(
  messages: readonly ChatProviderMessage[],
  blocks: readonly ContextProjectionBlock[],
  tools: readonly ChatProviderTool[] | undefined,
  cacheRetention: CacheRetention
): AnthropicWireAnalysis {
  const notes: string[] = []
  let breakpoints: number[] | undefined

  if (cacheRetention !== 'none') {
    const found: number[] = []
    let inUserGroup = false
    for (let i = messages.length - 1; i >= 0 && found.length < 2; i -= 1) {
      const msg = messages[i]
      if (msg.role === 'user' || msg.role === 'tool') {
        if (!inUserGroup && hasAnthropicCacheablePart(msg)) {
          found.push(i)
          inUserGroup = true
        }
      } else if (msg.role === 'assistant') {
        inUserGroup = false
      }
    }
    breakpoints = found.reverse()

    const hasSystem = messages.some(
      (msg) =>
        msg.role === 'system' &&
        msg.parts.some((part) => part.type === 'text' && part.text.length > 0)
    )
    const hasTools = Boolean(tools?.length)
    const targets: string[] = []
    if (hasSystem) targets.push('system')
    if (hasTools) targets.push('tools[last]')
    if (breakpoints.length > 0) {
      targets.push(`messages[${breakpoints.join(', ')}]`)
    }
    if (targets.length > 0) {
      const ttl = cacheRetention === 'long' ? '1h' : '5m'
      notes.push(`Anthropic cache_control (${ttl} TTL) anchored on ${targets.join(' + ')}.`)
    }
  }

  let mergedRunCount = 0
  let currentRunLength = 0
  let runtimeMeterMergedIntoTool = false
  let runtimeMeterMergedIntoUser = false

  for (let i = 0; i < messages.length; i += 1) {
    const role = messages[i].role
    if (role === 'system') continue
    if (role === 'user' || role === 'tool') {
      currentRunLength += 1
      if (blocks[i]?.source === 'runtime_meter' && currentRunLength >= 2) {
        const prevRole = messages[i - 1]?.role
        if (prevRole === 'tool') runtimeMeterMergedIntoTool = true
        else if (prevRole === 'user') runtimeMeterMergedIntoUser = true
      }
    } else {
      if (currentRunLength >= 2) mergedRunCount += 1
      currentRunLength = 0
    }
  }
  if (currentRunLength >= 2) mergedRunCount += 1

  if (runtimeMeterMergedIntoTool) {
    notes.push(
      '[Runtime meter] merges into the preceding tool_result wire user turn on Anthropic Messages.'
    )
  } else if (runtimeMeterMergedIntoUser) {
    notes.push('[Runtime meter] merges into the preceding wire user turn on Anthropic Messages.')
  }
  if (mergedRunCount > 0) {
    const noun = mergedRunCount === 1 ? 'run' : 'runs'
    notes.push(
      `Anthropic wire framing merges ${mergedRunCount} consecutive user/tool block ${noun} into combined user turns.`
    )
  }

  return breakpoints !== undefined ? { breakpoints, notes } : { notes }
}

function computeResponsesChainInfo(
  messages: readonly ChatProviderMessage[],
  activeModelId?: string
): ResponsesChainInfo {
  const notes: string[] = []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message.role !== 'assistant' || message.replay?.provider !== 'openai-responses') {
      continue
    }
    const providerMismatch =
      message.provider !== undefined && message.provider !== 'openai-responses'
    const modelMismatch =
      activeModelId !== undefined &&
      message.modelId !== undefined &&
      message.modelId !== activeModelId
    if (providerMismatch || modelMismatch) {
      const origin = message.modelId ?? message.provider ?? 'another model'
      notes.push(
        `Responses anchor ${message.replay.responseId} at block #${i} belongs to ${origin} (active: ${activeModelId ?? 'openai-responses'}) and will be stripped by transformMessages.`
      )
      return { previousResponseId: null, notes }
    }
    return {
      previousResponseId: message.replay.responseId,
      deltaStartIndex: i + 1,
      notes
    }
  }
  return { previousResponseId: null, notes }
}

function buildProjectionBlocks(input: BuildProjectionBlocksInput): BuildProjectionBlocksResult {
  const anchorStrippedByReconcile = new Set(input.anchorReconcile.strippedMessageIndices)
  const prevDigests = input.anchorReconcile.previousDigests
  const prevBlockCount = input.anchorReconcile.previousStepBlockCount

  let addedBlocks = 0
  let modifiedBlocks = 0
  let totalRedactedSecrets = 0

  const blocks: ContextProjectionBlock[] = input.messages.map((message, index) => {
    const entry = input.entries[index] ?? {
      message,
      ring: message.role === 'system' ? 'ring1_system' : 'history',
      source:
        message.role === 'system'
          ? 'system_prompt'
          : message.role === 'tool'
            ? 'tool_result'
            : message.role === 'assistant'
              ? 'assistant_message'
              : 'user_message',
      bucket:
        message.role === 'system'
          ? 'systemAndTools'
          : message.role === 'tool'
            ? 'toolObservations'
            : 'conversationText',
      label: `${message.role} message #${index + 1}`
    }

    const blockTransforms = new Set<ContextProjectionTransformKind>()
    let blockRawBytes = 0
    let blockProjectedBytes = 0
    let blockTokens = estimateTextTokens(message.role)
    let blockPartsRedactedCount = 0

    const parts: ContextProjectionPart[] = message.parts.map((part, partIndex) => {
      const partTrace = input.trace.getPartTrace(index, partIndex)
      const metrics = getMemoizedPartMetrics(part, input.redact)
      const rawBytes = partTrace?.rawBytes ?? metrics.projectedBytes

      blockRawBytes += rawBytes
      blockProjectedBytes += metrics.projectedBytes
      blockTokens += metrics.estimatedTokens
      blockPartsRedactedCount += metrics.redactedSecretsCount
      totalRedactedSecrets += metrics.redactedSecretsCount

      const transforms: ContextProjectionTransformKind[] = partTrace
        ? [...partTrace.transforms]
        : []
      for (const transform of transforms) blockTransforms.add(transform)

      const projectedPart: ContextProjectionPart = {
        type: part.type,
        text: metrics.boundedText,
        rawBytes,
        projectedBytes: metrics.projectedBytes,
        estimatedTokens: metrics.estimatedTokens,
        calibratedTokens: scaleCalibratedTokenCount(
          metrics.estimatedTokens,
          input.effectiveCalibrationFactor
        ),
        transforms
      }
      if (metrics.truncated) projectedPart.truncated = true
      if (part.type === 'tool-call' || part.type === 'tool-result') {
        projectedPart.toolCallId = part.toolCallId
        projectedPart.toolName = part.toolName
      }
      if (part.type === 'tool-result') {
        projectedPart.isError = part.isError
      }
      if (partTrace?.originalTokens !== undefined) {
        projectedPart.originalTokens = partTrace.originalTokens
      }
      if (partTrace?.artifactHandle !== undefined) {
        projectedPart.artifactHandle = partTrace.artifactHandle
      }
      if (partTrace?.foldSpanKey !== undefined) {
        projectedPart.foldSpanKey = partTrace.foldSpanKey
      }
      if (partTrace?.latchedFromPriorStep === true) {
        projectedPart.latchedFromPriorStep = true
      }
      if (partTrace?.observationAgeSteps !== undefined) {
        projectedPart.observationAgeSteps = partTrace.observationAgeSteps
      }
      if (partTrace?.inHotWindow !== undefined) {
        projectedPart.inHotWindow = partTrace.inHotWindow
      }
      if (partTrace?.crusherDetail !== undefined) {
        projectedPart.crusherDetail = partTrace.crusherDetail
      }
      if (metrics.hasMemoryHints) {
        projectedPart.hasMemoryHints = true
      }
      if (metrics.redactedSecretsCount > 0) {
        projectedPart.redactedSecretsCount = metrics.redactedSecretsCount
      }
      return projectedPart
    })

    const anchorStripped =
      input.trace.isAnchorStripped(index) || anchorStrippedByReconcile.has(index)
    if (anchorStripped) {
      blockTransforms.add('anchor_stripped')
    }

    const blockDigest =
      index < input.anchorReconcile.currentDigests.length
        ? input.anchorReconcile.currentDigests[index]
        : computeMessageDigest(message)

    const cacheStable = input.anchorReconcile.hasPreviousStep
      ? !input.anchorReconcile.toolsDigestChanged &&
        index < input.anchorReconcile.prefixCacheStableBlocks
      : undefined

    let cacheStatus: ContextProjectionCacheStatus
    if (!input.anchorReconcile.hasPreviousStep) {
      cacheStatus = 'cold'
    } else if (input.anchorReconcile.toolsDigestChanged) {
      cacheStatus = 'diverged'
    } else if (index < input.anchorReconcile.prefixCacheStableBlocks) {
      cacheStatus = 'cached_prefix'
    } else if (input.anchorReconcile.firstDivergenceIndex === null && index >= prevBlockCount) {
      cacheStatus = 'appended_tail'
    } else {
      cacheStatus = 'diverged'
    }

    let diffStatus: ContextProjectionDiffStatus | undefined
    if (input.anchorReconcile.hasPreviousStep) {
      if (index >= prevBlockCount) {
        diffStatus = 'added'
        addedBlocks += 1
      } else if (prevDigests !== undefined && prevDigests[index] === blockDigest) {
        diffStatus = 'unchanged'
      } else {
        const hasCompression =
          blockRawBytes > blockProjectedBytes &&
          [...blockTransforms].some((transform) => COMPRESSION_TRANSFORMS.has(transform))
        diffStatus = hasCompression ? 'compressed' : 'modified'
        modifiedBlocks += 1
      }
    }

    const block: ContextProjectionBlock = {
      index,
      role: message.role,
      ring: entry.ring,
      source: entry.source,
      bucket: entry.bucket,
      label: entry.label,
      estimatedTokens: blockTokens,
      calibratedTokens: scaleCalibratedTokenCount(blockTokens, input.effectiveCalibrationFactor),
      rawBytes: blockRawBytes,
      projectedBytes: blockProjectedBytes,
      cacheStatus,
      blockDigest,
      transforms: [...blockTransforms],
      parts
    }
    if (entry.detail !== undefined) {
      const redactedDetail = input.redact(entry.detail)
      block.detail = redactedDetail.text
      const extraDetailSecrets = Math.max(0, redactedDetail.redactedCount - blockPartsRedactedCount)
      totalRedactedSecrets += extraDetailSecrets
    }
    if (cacheStable !== undefined) block.cacheStable = cacheStable
    if (diffStatus !== undefined) block.diffStatus = diffStatus
    if (anchorStripped) block.anchorStripped = true
    if (entry.sections && entry.sections.length > 0) {
      block.sections = [...entry.sections]
    }
    if (entry.source === 'recalled_memory') {
      const memorySlots = parseRecalledMemorySlots(message)
      if (memorySlots) block.memorySlots = memorySlots
    }
    if (entry.source === 'compaction_checkpoint') {
      const checkpointSections = parseCheckpointSections(message)
      if (checkpointSections) block.checkpointSections = checkpointSections
    }
    return block
  })

  return {
    blocks,
    addedBlocks,
    modifiedBlocks,
    totalRedactedSecrets
  }
}

function buildProjectionStepDiff(
  input: BuildProjectionStepDiffInput
): ContextProjectionStepDiff | undefined {
  if (!input.anchorReconcile.hasPreviousStep) return undefined
  const prevTokens =
    input.previousStepEstimatedTokens ?? input.anchorReconcile.previousEstimatedTokens
  const stepDiff: ContextProjectionStepDiff = {
    previousStepIndex: input.anchorReconcile.previousStepIndex ?? Math.max(1, input.stepIndex - 1),
    addedBlocks: input.addedBlocks,
    modifiedBlocks: input.modifiedBlocks,
    unchangedPrefixBlocks: input.anchorReconcile.prefixCacheStableBlocks,
    tokenDelta: prevTokens !== undefined ? input.estimatedInputTokens - prevTokens : 0
  }
  const baseReason = input.anchorReconcile.divergenceReason
  if (baseReason) {
    stepDiff.divergenceReason =
      input.idleTtlExpired && input.anchorReconcile.firstDivergenceIndex !== null
        ? `${baseReason} (idle-TTL sweep)`
        : baseReason
  } else if (input.anchorReconcile.firstDivergenceIndex !== null) {
    const divergedBlock = input.blocks[input.anchorReconcile.firstDivergenceIndex]
    stepDiff.divergenceReason = divergedBlock
      ? `Block #${divergedBlock.index} (${divergedBlock.label}) changed`
      : `Block #${input.anchorReconcile.firstDivergenceIndex} changed`
  }
  return stepDiff
}

export type {
  AnthropicWireAnalysis,
  BuildProjectionBlocksInput,
  BuildProjectionBlocksResult,
  BuildProjectionStepDiffInput,
  PartTransformMeta,
  PartTransformTrace,
  ResponsesChainInfo
}
export {
  analyzeAnthropicWireFraming,
  buildProjectionBlocks,
  buildProjectionStepDiff,
  computeResponsesChainInfo,
  ProjectionTraceCollector
}
