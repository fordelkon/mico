import type { ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import {
  formatPreviewLine,
  isMemoryUnavailableNotice,
  resolveMemoryPolicy,
  sliceUtf16Safe,
  type ContextMeasurement,
  type ContextProjectionCheckpointSections,
  type ContextProjectionMemoryDriftCounts,
  type ContextProjectionMemorySlotEntry,
  type ContextProjectionMemorySlots,
  type ContextProjectionTool
} from '@mico/protocol'
import { type MemoryRecallSummary, MemoryRecallSummarySchema } from '@mico/protocol/schemas'
import {
  decodeCheckpointPayload,
  extractPriorCheckpointSections
} from '../compaction/section-parsers'
import { scaleCalibratedTokenCount } from '../budget/calibration'
import { estimatePartTokens, estimateToolTokens } from '../budget/estimator'
import { extractObservationHandles } from '../observations/handle-codec'

const MAX_PROJECTION_PART_CHARS = 32_768
const REDACT_SCAN_OVERHEAD_CHARS = 512
const MAX_TOOL_DESCRIPTION_PREVIEW_CHARS = 220
const MAX_USER_PROMPT_PREVIEW_CHARS = 180

type MessagePart = ChatProviderMessage['parts'][number]

type RedactTextFn = (text: string) => {
  readonly text: string
  readonly redactedCount: number
}

const NOOP_REDACT: RedactTextFn = (text) => ({ text, redactedCount: 0 })

interface CachedPartMetrics {
  readonly rawText: string
  readonly toolName?: string
  readonly projectedBytes: number
  readonly estimatedTokens: number
  readonly boundedText: string
  readonly truncated: boolean
  readonly redactedSecretsCount: number
  readonly hasMemoryHints: boolean
}

interface TruncatedTextResult {
  readonly text: string
  readonly truncated: boolean
}

interface FormattedToolProjectionResult {
  readonly tools: ContextProjectionTool[]
  readonly redactedSecretsCount: number
}

interface CachedToolProjectionMetrics {
  readonly name: string
  readonly description: string
  readonly inputSchema: ChatProviderTool['inputSchema']
  readonly fallbackTokens: number
  readonly redactedSecretsCount: number
  readonly descriptionPreview: string
}

const partMetricsCacheByRedactor = new WeakMap<
  RedactTextFn,
  WeakMap<MessagePart, CachedPartMetrics>
>()
const toolProjectionCacheByRedactor = new WeakMap<
  RedactTextFn,
  WeakMap<ChatProviderTool, CachedToolProjectionMetrics>
>()

function truncateForInspectionPreview(text: string, maxChars: number): TruncatedTextResult {
  if (text.length <= maxChars) return { text, truncated: false }
  return {
    text: `${sliceUtf16Safe(text, maxChars)}\n… [truncated for inspection]`,
    truncated: true
  }
}

function getMemoizedPartMetrics(part: MessagePart, redact: RedactTextFn): CachedPartMetrics {
  const rawText =
    part.type === 'tool-call'
      ? part.argumentsJson
      : part.type === 'tool-result'
        ? part.output
        : part.text
  const toolName =
    part.type === 'tool-call' || part.type === 'tool-result' ? part.toolName : undefined

  let perPart = partMetricsCacheByRedactor.get(redact)
  if (!perPart) {
    perPart = new WeakMap<MessagePart, CachedPartMetrics>()
    partMetricsCacheByRedactor.set(redact, perPart)
  }
  const existing = perPart.get(part)
  if (existing !== undefined && existing.rawText === rawText && existing.toolName === toolName) {
    return existing
  }

  const projectedBytes = Buffer.byteLength(rawText, 'utf8')
  const estimatedTokens = estimatePartTokens(part)
  const hasMemoryHints = part.type === 'tool-result' && rawText.includes('[Project memory for ')

  const scanLimit = MAX_PROJECTION_PART_CHARS + REDACT_SCAN_OVERHEAD_CHARS
  const needsPreSlice = rawText.length > scanLimit
  const scanInput = needsPreSlice ? sliceUtf16Safe(rawText, scanLimit) : rawText
  const redacted = redact(scanInput)
  const bounded = truncateForInspectionPreview(redacted.text, MAX_PROJECTION_PART_CHARS)
  const truncated = needsPreSlice || bounded.truncated
  const boundedText =
    needsPreSlice && !bounded.truncated
      ? `${bounded.text}\n… [truncated for inspection]`
      : bounded.text

  const computed: CachedPartMetrics = {
    rawText,
    toolName,
    projectedBytes,
    estimatedTokens,
    boundedText,
    truncated,
    redactedSecretsCount: redacted.redactedCount,
    hasMemoryHints
  }
  perPart.set(part, computed)
  return computed
}

/**
 * Redacts and truncates the user prompt preview without adding to aggregate
 * redacted secret counts (those secrets are already counted inside the user block).
 */
function formatPromptPreview(userPromptText: string, redact: RedactTextFn): string {
  const promptScanLimit = MAX_USER_PROMPT_PREVIEW_CHARS + REDACT_SCAN_OVERHEAD_CHARS
  const redactedPrompt = redact(sliceUtf16Safe(userPromptText, promptScanLimit))
  return formatPreviewLine(redactedPrompt.text, MAX_USER_PROMPT_PREVIEW_CHARS)
}

function getMemoizedToolProjectionMetrics(
  tool: ChatProviderTool,
  redact: RedactTextFn
): CachedToolProjectionMetrics {
  let perTool = toolProjectionCacheByRedactor.get(redact)
  if (!perTool) {
    perTool = new WeakMap<ChatProviderTool, CachedToolProjectionMetrics>()
    toolProjectionCacheByRedactor.set(redact, perTool)
  }
  const existing = perTool.get(tool)
  if (
    existing !== undefined &&
    existing.name === tool.name &&
    existing.description === tool.description &&
    existing.inputSchema === tool.inputSchema
  ) {
    return existing
  }
  const toolDescScanLimit = MAX_TOOL_DESCRIPTION_PREVIEW_CHARS + REDACT_SCAN_OVERHEAD_CHARS
  const redactedDesc = redact(sliceUtf16Safe(tool.description, toolDescScanLimit))
  const descriptionPreview = formatPreviewLine(
    redactedDesc.text,
    MAX_TOOL_DESCRIPTION_PREVIEW_CHARS
  )
  const fallbackTokens = estimateToolTokens(tool)
  const computed: CachedToolProjectionMetrics = {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    fallbackTokens,
    redactedSecretsCount: redactedDesc.redactedCount,
    descriptionPreview
  }
  perTool.set(tool, computed)
  return computed
}

/**
 * Pairs declared tools with their measured (or directly estimated) token counts
 * and redacts description previews so credentials inside MCP/custom tools never leak.
 */
function formatToolProjectionEntries(
  declaredTools: readonly ChatProviderTool[] | undefined,
  measurement: ContextMeasurement,
  redact: RedactTextFn,
  effectiveCalibrationFactor = 1
): FormattedToolProjectionResult {
  const measuredToolTokens = new Map<string, number>()
  for (const def of measurement.toolDefinitions ?? []) {
    measuredToolTokens.set(def.name, def.tokens)
  }
  let redactedSecretsCount = 0
  const tools: ContextProjectionTool[] = (declaredTools ?? []).map((tool) => {
    const cached = getMemoizedToolProjectionMetrics(tool, redact)
    const tokens =
      measuredToolTokens.get(tool.name) ??
      measuredToolTokens.get(tool.name.slice(0, 128)) ??
      scaleCalibratedTokenCount(cached.fallbackTokens, effectiveCalibrationFactor)
    redactedSecretsCount += cached.redactedSecretsCount
    return cached.descriptionPreview
      ? { name: tool.name, tokens, descriptionPreview: cached.descriptionPreview }
      : { name: tool.name, tokens }
  })
  return { tools, redactedSecretsCount }
}

function parseRecalledMemorySlots(
  message: ChatProviderMessage
): ContextProjectionMemorySlots | undefined {
  const textParts = message.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')

  const unavailable = isMemoryUnavailableNotice(textParts)
  const slotCounts = {
    pinned_guardrails: { count: 0, bytes: 0 },
    preferences: { count: 0, bytes: 0 },
    topics: { count: 0, bytes: 0 }
  }
  const drift: ContextProjectionMemoryDriftCounts = {
    fresh: 0,
    moved: 0,
    changed: 0,
    unresolved: 0,
    missing: 0,
    unverified: 0
  }
  let totalRecords = 0
  let totalBytes = 0

  for (const rawLine of unavailable ? [] : textParts.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue
    let record: MemoryRecallSummary
    try {
      record = MemoryRecallSummarySchema.parse(JSON.parse(trimmed))
    } catch {
      continue
    }

    const lineBytes = Buffer.byteLength(trimmed, 'utf8')
    totalRecords += 1
    totalBytes += lineBytes

    const slot = slotCounts[resolveMemoryPolicy(record).group]
    slot.count += 1
    slot.bytes += lineBytes
    if (record.driftState) drift[record.driftState] += 1
  }

  if (!unavailable && totalRecords === 0) return undefined

  const slots: ContextProjectionMemorySlotEntry[] = [
    { slot: 'pinned_guardrails', ...slotCounts.pinned_guardrails },
    { slot: 'preferences', ...slotCounts.preferences },
    { slot: 'topics', ...slotCounts.topics }
  ]

  const result: ContextProjectionMemorySlots = { totalRecords, totalBytes, slots, drift }
  if (unavailable) result.unavailable = true
  return result
}

function parseCheckpointSections(
  message: ChatProviderMessage
): ContextProjectionCheckpointSections | undefined {
  const rawTexts = message.parts.filter((part) => part.type === 'text').map((part) => part.text)
  if (rawTexts.length === 0) return undefined

  const extracted = extractPriorCheckpointSections([message], { allowUnencodedFallback: true })
  const decodedPayload = rawTexts
    .map((text) => decodeCheckpointPayload(text, { allowUnencodedFallback: true }) ?? text)
    .join('\n\n')
  const retainedHandles = extractObservationHandles(decodedPayload)

  const sections: ContextProjectionCheckpointSections = {
    pinnedConstraints: extracted.pinnedConstraints.length,
    readFiles: extracted.fileOps.readFiles.length,
    modifiedFiles: extracted.fileOps.modifiedFiles.length,
    verifiedDeadEnds: extracted.verifiedDeadEnds.length,
    evictionLandmarks: extracted.evictionLandmarks.length
  }
  if (retainedHandles.length > 0) {
    sections.retainedHandles = retainedHandles.length
  }
  return sections
}

export type { FormattedToolProjectionResult, RedactTextFn }
export {
  NOOP_REDACT,
  formatPromptPreview,
  formatToolProjectionEntries,
  getMemoizedPartMetrics,
  parseCheckpointSections,
  parseRecalledMemorySlots
}
