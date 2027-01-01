import type { ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'
import {
  sliceUtf16Safe,
  type ContextMeasurement,
  type ContextProjectionCheckpointSections,
  type ContextProjectionMemoryDriftCounts,
  type ContextProjectionMemorySlotEntry,
  type ContextProjectionMemorySlots,
  type ContextProjectionTool
} from '@mico/protocol'
import * as z from 'zod'
import {
  decodeCheckpointPayload,
  parseEvictionLandmarksSection,
  parseFileOperationsSection,
  parsePinnedConstraintsSection,
  parseSessionConstraintsSection,
  parseVerifiedDeadEndsSection
} from '../compaction/section-parsers'
import {
  estimatePartTokens,
  estimateToolTokens,
  scaleCalibratedTokenCount
} from '../context-estimator'
import { extractObservationHandles } from '../observations/handle-codec'

const MAX_PROJECTION_PART_CHARS = 32_768
const REDACT_SCAN_OVERHEAD_CHARS = 512
const MAX_TOOL_DESCRIPTION_PREVIEW_CHARS = 220
const MAX_USER_PROMPT_PREVIEW_CHARS = 180

const MemorySummaryLineSchema = z.object({
  scope: z.string().optional(),
  key: z.string().optional(),
  category: z.string().optional(),
  summary: z.string().optional(),
  verificationState: z.string().optional(),
  knowledgeClass: z.string().optional(),
  enforcement: z.string().optional(),
  pinned: z.boolean().optional(),
  driftState: z
    .enum(['fresh', 'moved', 'changed', 'unresolved', 'missing', 'unverified'])
    .optional()
})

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

function formatPreviewLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${sliceUtf16Safe(collapsed, maxChars - 1)}…`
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

  if (textParts.includes('Saved memory is unavailable')) {
    return {
      totalRecords: 0,
      totalBytes: 0,
      slots: [
        { slot: 'pinned_guardrails', count: 0, bytes: 0 },
        { slot: 'preferences', count: 0, bytes: 0 },
        { slot: 'topics', count: 0, bytes: 0 }
      ],
      drift: {
        fresh: 0,
        moved: 0,
        changed: 0,
        unresolved: 0,
        missing: 0,
        unverified: 0
      },
      unavailable: true
    }
  }

  const slotCounts = {
    pinned_guardrails: { count: 0, bytes: 0 },
    preferences: { count: 0, bytes: 0 },
    topics: { count: 0, bytes: 0 },
    other: { count: 0, bytes: 0 }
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

  for (const rawLine of textParts.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue
    let parsedJson: z.infer<typeof MemorySummaryLineSchema>
    try {
      const checked = MemorySummaryLineSchema.safeParse(JSON.parse(trimmed))
      if (!checked.success) continue
      parsedJson = checked.data
    } catch {
      continue
    }
    if (!parsedJson.key && !parsedJson.summary && !parsedJson.category) continue

    const lineBytes = Buffer.byteLength(trimmed, 'utf8')
    totalRecords += 1
    totalBytes += lineBytes

    if (
      parsedJson.pinned === true ||
      parsedJson.enforcement === 'hard_guardrail' ||
      parsedJson.knowledgeClass === 'constraint'
    ) {
      slotCounts.pinned_guardrails.count += 1
      slotCounts.pinned_guardrails.bytes += lineBytes
    } else if (
      parsedJson.category === 'user' ||
      parsedJson.category === 'feedback' ||
      parsedJson.knowledgeClass === 'preference' ||
      parsedJson.enforcement === 'default_policy' ||
      parsedJson.enforcement === 'soft_style'
    ) {
      slotCounts.preferences.count += 1
      slotCounts.preferences.bytes += lineBytes
    } else if (
      parsedJson.category === 'project' ||
      parsedJson.category === 'reference' ||
      parsedJson.knowledgeClass === 'procedural' ||
      parsedJson.knowledgeClass === 'belief' ||
      parsedJson.knowledgeClass === 'episodic'
    ) {
      slotCounts.topics.count += 1
      slotCounts.topics.bytes += lineBytes
    } else {
      slotCounts.other.count += 1
      slotCounts.other.bytes += lineBytes
    }

    const summary = parsedJson.summary ?? ''
    let state: keyof ContextProjectionMemoryDriftCounts
    if (parsedJson.driftState !== undefined) {
      state = parsedJson.driftState
    } else if (summary.includes('[Stale memory:')) {
      if (/\b(?:missing|deleted|outside workspace|not found)\b/i.test(summary)) {
        state = 'missing'
      } else if (/\b(?:ambiguous|unresolved)\b/i.test(summary)) {
        state = 'unresolved'
      } else {
        state = 'changed'
      }
    } else if (summary.includes('(code moved:')) {
      state = 'moved'
    } else if (parsedJson.verificationState === 'unverified') {
      state = 'unverified'
    } else {
      state = 'fresh'
    }
    drift[state] += 1
  }

  if (totalRecords === 0) return undefined

  const slots: ContextProjectionMemorySlotEntry[] = [
    { slot: 'pinned_guardrails', ...slotCounts.pinned_guardrails },
    { slot: 'preferences', ...slotCounts.preferences },
    { slot: 'topics', ...slotCounts.topics }
  ]
  if (slotCounts.other.count > 0) {
    slots.push({ slot: 'other', ...slotCounts.other })
  }

  return {
    totalRecords,
    totalBytes,
    slots,
    drift
  }
}

function decodeCheckpointPartText(text: string): string {
  return decodeCheckpointPayload(text, { allowUnencodedFallback: true }) ?? text
}

function parseCheckpointSections(
  message: ChatProviderMessage
): ContextProjectionCheckpointSections | undefined {
  const rawTexts = message.parts.filter((part) => part.type === 'text').map((part) => part.text)
  if (rawTexts.length === 0) return undefined

  const decodedPayload = rawTexts.map(decodeCheckpointPartText).join('\n\n')
  const rawCombined = rawTexts.join('\n\n')

  const pinnedSet = new Set<string>()
  for (const item of parsePinnedConstraintsSection(decodedPayload)) {
    pinnedSet.add(item.toLowerCase())
  }
  for (const item of parseSessionConstraintsSection(rawCombined)) {
    pinnedSet.add(item.toLowerCase())
  }
  const fileOps = parseFileOperationsSection(decodedPayload)
  const verifiedDeadEnds = parseVerifiedDeadEndsSection(decodedPayload)
  const evictionLandmarks = parseEvictionLandmarksSection(decodedPayload)
  const retainedHandles = extractObservationHandles(decodedPayload)

  const sections: ContextProjectionCheckpointSections = {
    pinnedConstraints: pinnedSet.size,
    readFiles: fileOps.readFiles.length,
    modifiedFiles: fileOps.modifiedFiles.length,
    verifiedDeadEnds: verifiedDeadEnds.length,
    evictionLandmarks: evictionLandmarks.length
  }
  if (retainedHandles.length > 0) {
    sections.retainedHandles = retainedHandles.length
  }
  return sections
}

export type { FormattedToolProjectionResult, RedactTextFn }
export {
  NOOP_REDACT,
  formatPreviewLine,
  formatPromptPreview,
  formatToolProjectionEntries,
  getMemoizedPartMetrics,
  parseCheckpointSections,
  parseRecalledMemorySlots
}
