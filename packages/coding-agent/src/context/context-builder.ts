import type {
  CacheRetention,
  ChatProviderMessage,
  ChatProviderTool,
  ThinkingSelection
} from '@mico/ai-providers'
import * as z from 'zod'
import type {
  ContextMeasurement,
  ContextProjectionBlock,
  ContextProjectionBucket,
  ContextProjectionCacheStatus,
  ContextProjectionCheckpointSections,
  ContextProjectionCompactionDecision,
  ContextProjectionDiffStatus,
  ContextProjectionFoldableSpan,
  ContextProjectionMemoryDriftCounts,
  ContextProjectionMemorySlotEntry,
  ContextProjectionMemorySlots,
  ContextProjectionOptionalDecision,
  ContextProjectionPart,
  ContextProjectionPipelineSummary,
  ContextProjectionPlanFence,
  ContextProjectionPromptSection,
  ContextProjectionRing,
  ContextProjectionSessionTaint,
  ContextProjectionSnapshot,
  ContextProjectionSourceKind,
  ContextProjectionStepDiff,
  ContextProjectionTool,
  ContextProjectionTransformKind,
  ContextProjectionYoungDaly
} from '../contracts'
import { COMPACTION_REQUEST_PREFIX } from '../prompt/summary-instructions'
import {
  parseEvictionLandmarksSection,
  parseFileOperationsSection,
  parsePinnedConstraintsSection,
  parseSessionConstraintsSection,
  parseVerifiedDeadEndsSection
} from './compaction/cut-point'
import { clampCalibrationFactor, estimateTextTokens } from './context-estimator'
import { computeMessageDigest, type ReplayAnchorReconcileResult } from './replay-anchors'

const MAX_PROJECTION_PART_CHARS = 32_768
const REDACT_SCAN_OVERHEAD_CHARS = 512
const MAX_TOOL_DESCRIPTION_PREVIEW_CHARS = 220
const MAX_USER_PROMPT_PREVIEW_CHARS = 180

const PROJECT_GUIDANCE_WRAPPER_PREFIX =
  'Context for the current user request; does not replace that request.'

const VERIFICATION_GATE_UNVERIFIED_RE =
  /^You modified [^\n]+(?: without running a passing test\/verification command since the last edit\.|, and required verification check\(s\) have not all passed)/

const REPEATED_TOOL_OSCILLATION_RE =
  /^The tools? "[^"]+" (?:has|have) failed with identical arguments \d+ times recently\./

const CHECKPOINT_REPLAY_JSON_RE = /\n("[\s\S]*")$/
const OBSERVATION_HANDLE_RE = /(?:ReadToolResult\s+handle=|\[handle=)([a-f0-9]{24})/gi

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

interface ContextDraftEntry {
  readonly message: ChatProviderMessage
  readonly ring: ContextProjectionRing
  readonly source: ContextProjectionSourceKind
  readonly bucket: ContextProjectionBucket
  readonly label: string
  readonly detail?: string
  readonly sections?: readonly ContextProjectionPromptSection[]
}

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

interface RedactionOutcome {
  readonly text: string
  readonly redactedCount: number
}

type RedactTextFn = (text: string) => RedactionOutcome

const NOOP_REDACT: RedactTextFn = (text) => ({ text, redactedCount: 0 })

interface CachedPartMetrics {
  readonly rawText: string
  readonly projectedBytes: number
  readonly estimatedTokens: number
  readonly boundedText: string
  readonly truncated: boolean
  readonly redactedSecretsCount: number
  readonly hasMemoryHints: boolean
}

const partMetricsCacheByRedactor = new WeakMap<
  RedactTextFn,
  WeakMap<MessagePart, CachedPartMetrics>
>()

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

interface TruncatedTextResult {
  readonly text: string
  readonly truncated: boolean
}

function sliceUtf16Safe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = maxChars
  if (end > 0) {
    const before = text.charCodeAt(end - 1)
    if (before >= 0xd800 && before <= 0xdbff) end -= 1
  }
  return text.slice(0, end)
}

function truncateUtf16Safe(text: string, maxChars: number): TruncatedTextResult {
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

function scaleCalibratedTokenCount(tokens: number, factor: number): number {
  if (tokens <= 0) return 0
  if (factor === 1) return tokens
  return Math.max(1, Math.round(tokens * factor))
}

function getMemoizedPartMetrics(part: MessagePart, redact: RedactTextFn): CachedPartMetrics {
  const rawText =
    part.type === 'tool-call'
      ? part.argumentsJson
      : part.type === 'tool-result'
        ? part.output
        : part.text

  let perPart = partMetricsCacheByRedactor.get(redact)
  if (!perPart) {
    perPart = new WeakMap<MessagePart, CachedPartMetrics>()
    partMetricsCacheByRedactor.set(redact, perPart)
  }
  const existing = perPart.get(part)
  if (existing !== undefined && existing.rawText === rawText) {
    return existing
  }

  const projectedBytes = Buffer.byteLength(rawText, 'utf8')
  const estimatedTokens =
    part.type === 'tool-call' || part.type === 'tool-result'
      ? estimateTextTokens(part.toolName) + estimateTextTokens(rawText)
      : estimateTextTokens(rawText)
  const hasMemoryHints = part.type === 'tool-result' && rawText.includes('[Project memory for ')

  const scanLimit = MAX_PROJECTION_PART_CHARS + REDACT_SCAN_OVERHEAD_CHARS
  const needsPreSlice = rawText.length > scanLimit
  const scanInput = needsPreSlice ? sliceUtf16Safe(rawText, scanLimit) : rawText
  const redacted = redact(scanInput)
  const bounded = truncateUtf16Safe(redacted.text, MAX_PROJECTION_PART_CHARS)
  const truncated = needsPreSlice || bounded.truncated
  const boundedText =
    needsPreSlice && !bounded.truncated
      ? `${bounded.text}\n… [truncated for inspection]`
      : bounded.text

  const computed: CachedPartMetrics = {
    rawText,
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

function stripGuidanceWrapper(text: string): string {
  const trimmed = text.trimStart()
  if (trimmed.startsWith(PROJECT_GUIDANCE_WRAPPER_PREFIX)) {
    return trimmed.slice(PROJECT_GUIDANCE_WRAPPER_PREFIX.length).trimStart()
  }
  return trimmed
}

function extractScopedGuidancePath(candidate: string): string | undefined {
  const scopedMatch = /^Scoped project instructions from ([^\n:]+)/.exec(candidate)
  if (scopedMatch?.[1]) return scopedMatch[1].trim()
  const designMatch = /^Design tokens from ([^\n:]+)/.exec(candidate)
  if (designMatch?.[1]) return designMatch[1].trim()
  return undefined
}

function countAttachedDocuments(message: ChatProviderMessage): number {
  let count = 0
  for (const part of message.parts) {
    if (part.type !== 'text') continue
    const matches = part.text.match(/<document name="[^"]+">/g)
    if (matches) count += matches.length
  }
  return count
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
  const trimmed = text.trim()
  if (trimmed.startsWith('Historical conversation checkpoint:')) {
    const match = CHECKPOINT_REPLAY_JSON_RE.exec(trimmed)
    if (match) {
      try {
        const parsed = z.string().safeParse(JSON.parse(match[1]))
        if (parsed.success) return parsed.data
      } catch {
        // Fall through to raw text.
      }
    }
  }
  return text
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

  const retainedHandles = new Set<string>()
  for (const match of decodedPayload.matchAll(OBSERVATION_HANDLE_RE)) {
    const handle = match[1]?.toLowerCase()
    if (handle) retainedHandles.add(handle)
  }

  const sections: ContextProjectionCheckpointSections = {
    pinnedConstraints: pinnedSet.size,
    readFiles: fileOps.readFiles.length,
    modifiedFiles: fileOps.modifiedFiles.length,
    verifiedDeadEnds: verifiedDeadEnds.length,
    evictionLandmarks: evictionLandmarks.length
  }
  if (retainedHandles.size > 0) {
    sections.retainedHandles = retainedHandles.size
  }
  return sections
}

interface ClassifyHistoryEntryOptions {
  readonly extensionInjectedMessages?: ReadonlySet<ChatProviderMessage>
  readonly continuationPromptTexts?: ReadonlySet<string>
}

interface HistoryTurnCounters {
  userTurns: number
  assistantTurns: number
}

/**
 * Classifies one replay/history message into an explicit tagged `ContextDraftEntry`
 * without losing its provenance (extension snapshot, checkpoint, explicit skill,
 * folded span, verification gate, spec critic, output recovery, tool failure guard,
 * extension context, steering message, user turn, assistant reply, or tool results).
 */
function classifyHistoryEntry(
  message: ChatProviderMessage,
  indexInHistory: number,
  boundary: number,
  counters: HistoryTurnCounters,
  options?: ClassifyHistoryEntryOptions
): ContextDraftEntry {
  if (message.role === 'system') {
    return {
      message,
      ring: 'ring1_system',
      source: 'system_prompt',
      bucket: 'systemAndTools',
      label: 'System prompt'
    }
  }

  if (message.role === 'tool') {
    const toolNames = [...new Set(message.parts.map((part) => part.toolName))]
    const errorCount = message.parts.filter((part) => part.isError).length
    const nameList =
      toolNames.slice(0, 3).join(', ') + (toolNames.length > 3 ? ` +${toolNames.length - 3}` : '')
    const detailParts = [
      `${message.parts.length} ${message.parts.length === 1 ? 'result' : 'results'}`
    ]
    if (errorCount > 0) detailParts.push(`${errorCount} ${errorCount === 1 ? 'error' : 'errors'}`)
    return {
      message,
      ring: 'history',
      source: 'tool_result',
      bucket: 'toolObservations',
      label: toolNames.length > 0 ? `Tool result: ${nameList}` : 'Tool result',
      detail: detailParts.join(', ')
    }
  }

  if (message.role === 'assistant') {
    counters.assistantTurns += 1
    const toolCalls = message.parts.filter((part) => part.type === 'tool-call')
    const hasReasoning = message.parts.some((part) => part.type === 'reasoning')
    const hasText = message.parts.some(
      (part) => part.type === 'text' && part.text.trim().length > 0
    )
    const detailParts: string[] = []
    if (hasReasoning) detailParts.push('thinking')
    if (hasText) detailParts.push('text')
    if (toolCalls.length > 0) {
      const names = [...new Set(toolCalls.map((call) => call.toolName))]
      detailParts.push(
        `${toolCalls.length} tool ${toolCalls.length === 1 ? 'call' : 'calls'} (${names.slice(0, 3).join(', ')})`
      )
    }
    const primaryBucket: ContextProjectionBucket =
      toolCalls.length > 0 && !hasText
        ? 'toolObservations'
        : hasReasoning && !hasText && toolCalls.length === 0
          ? 'reasoning'
          : 'conversationText'
    return {
      message,
      ring: 'history',
      source: 'assistant_message',
      bucket: primaryBucket,
      label: `Assistant reply #${counters.assistantTurns}`,
      detail: detailParts.length > 0 ? detailParts.join(', ') : undefined
    }
  }

  // User-role message inside history: detect structured & synthetic sources accurately
  // even when replayed at `index < boundary` in Turn 2+.
  const firstText = message.parts.find((part) => part.type === 'text')?.text ?? ''
  const candidate = stripGuidanceWrapper(firstText)
  const postBoundaryRing: ContextProjectionRing = indexInHistory >= boundary ? 'tail' : 'history'

  if (candidate.startsWith('[Folded span ')) {
    const spanMatch = /^\[Folded span ([^:\]]+)/.exec(candidate)
    return {
      message,
      ring: 'history',
      source: 'folded_span',
      bucket: 'toolObservations',
      label: spanMatch?.[1] ? `Folded span: ${spanMatch[1]}` : 'Folded exploration span',
      detail: 'Stage-4 FoldContext overlay'
    }
  }

  if (
    candidate.startsWith('Workspace snapshot (') ||
    candidate.startsWith('Workspace context snapshot')
  ) {
    return {
      message,
      ring: 'extension',
      source: 'workspace_snapshot',
      bucket: 'workspaceGuidance',
      label: 'Workspace snapshot',
      detail: 'Extension pre-step snapshot'
    }
  }

  if (candidate.startsWith('Historical conversation checkpoint')) {
    const hasQuarantinedConstraints = message.parts.some(
      (part) => part.type === 'text' && part.text.includes('<session-constraints>')
    )
    return {
      message,
      ring: 'checkpoint',
      source: 'compaction_checkpoint',
      bucket: 'compactionCheckpoint',
      label: 'Compaction checkpoint',
      detail: hasQuarantinedConstraints
        ? 'Includes quarantined <session-constraints>'
        : 'Historical conversation summary'
    }
  }

  if (candidate.startsWith('[Branch summary]')) {
    return {
      message,
      ring: 'checkpoint',
      source: 'compaction_checkpoint',
      bucket: 'compactionCheckpoint',
      label: 'Branch summary',
      detail: 'Historical branch summary'
    }
  }

  if (candidate.startsWith('The user explicitly invoked this skill.')) {
    const skillMatch = /Skill:\s*([^\n]+)/i.exec(candidate) ?? /Name:\s*([^\n]+)/i.exec(candidate)
    return {
      message,
      ring: 'history',
      source: 'explicit_skill',
      bucket: 'skillsAndMcpCatalog',
      label: skillMatch?.[1] ? `Invoked skill: ${skillMatch[1].trim()}` : 'Invoked skill',
      detail: 'Explicit $skill instructions'
    }
  }

  if (candidate.startsWith('<session-constraints>')) {
    return {
      message,
      ring: 'quarantine',
      source: 'session_constraints',
      bucket: 'conversationText',
      label: 'Quarantined constraints',
      detail: 'Protected outside checkpoint wrapper'
    }
  }

  if (
    candidate.startsWith('Scoped project instructions from ') ||
    candidate.startsWith('Design tokens from ')
  ) {
    const scopedPath = extractScopedGuidancePath(candidate)
    return {
      message,
      ring: 'tail',
      source: 'scoped_guidance',
      bucket: 'workspaceGuidance',
      label: scopedPath ? `Scoped guidance: ${scopedPath}` : 'Scoped guidance',
      detail: 'Lazy tail-latched instruction'
    }
  }

  if (candidate.startsWith('Output token limit hit.')) {
    return {
      message,
      ring: postBoundaryRing,
      source: 'output_recovery',
      bucket: 'conversationText',
      label: 'Output token recovery',
      detail: 'Model loop max_tokens continuation prompt'
    }
  }

  if (
    candidate.startsWith('The same tool requests failed repeatedly.') ||
    REPEATED_TOOL_OSCILLATION_RE.test(candidate)
  ) {
    return {
      message,
      ring: postBoundaryRing,
      source: 'tool_failure_warning',
      bucket: 'conversationText',
      label: 'Tool failure guard',
      detail: candidate.includes('Tools are disabled')
        ? 'Tools disabled after repeated failures'
        : 'Repeated tool failure warning'
    }
  }

  if (
    candidate.startsWith(
      'Independent specification audit found concrete defect(s) in your modified files:'
    )
  ) {
    return {
      message,
      ring: 'extension',
      source: 'spec_critic',
      bucket: 'conversationText',
      label: 'Spec critic audit',
      detail: 'L3 independent specification gap report'
    }
  }

  if (
    candidate.startsWith('Verification gate blocked completion:') ||
    VERIFICATION_GATE_UNVERIFIED_RE.test(candidate) ||
    candidate.startsWith('Before concluding, carefully audit your changes in ') ||
    candidate.startsWith('Your response contains ungrounded file:line citation(s):')
  ) {
    return {
      message,
      ring: 'extension',
      source: 'verification_gate',
      bucket: 'conversationText',
      label: 'Verification gate',
      detail: candidate.startsWith('Your response contains ungrounded')
        ? 'Ungrounded file:line citation audit'
        : candidate.startsWith('Before concluding, carefully audit')
          ? 'Pre-completion specification self-audit'
          : 'Unverified edit / anti-cheat gate'
    }
  }

  if (candidate.startsWith('[Runtime meter:')) {
    return {
      message,
      ring: 'tail',
      source: 'runtime_meter',
      bucket: 'conversationText',
      label: 'Transient runtime meter',
      detail: formatPreviewLine(candidate, 80) || undefined
    }
  }

  if (
    candidate.startsWith('Repeated file changes without an intervening check.') ||
    candidate.startsWith('[Convergence warning:') ||
    candidate.startsWith('[Derivation currency warning:') ||
    candidate.startsWith('MCP tools are unavailable')
  ) {
    return {
      message,
      ring: postBoundaryRing,
      source: 'runtime_warning',
      bucket: candidate.startsWith('MCP tools') ? 'skillsAndMcpCatalog' : 'conversationText',
      label: candidate.startsWith('Repeated file changes')
        ? 'Verification nudge'
        : candidate.startsWith('MCP tools')
          ? 'MCP unavailable notice'
          : candidate.startsWith('[Convergence warning:')
            ? 'Convergence warning'
            : 'PlanFence currency warning',
      detail: 'Runtime notice'
    }
  }

  if (candidate.startsWith(COMPACTION_REQUEST_PREFIX)) {
    return {
      message,
      ring: postBoundaryRing,
      source: 'continuation_prompt',
      bucket: 'conversationText',
      label: 'Compaction prompt',
      detail: 'Internal compaction instruction'
    }
  }

  if (
    candidate.startsWith('Remembered user and project context') ||
    candidate.startsWith('Saved memory reference')
  ) {
    return {
      message,
      ring: 'dynamic',
      source: 'recalled_memory',
      bucket: 'recalledMemory',
      label: 'Recalled memory (4-slot)',
      detail: 'MVCC TypeRetrieve snapshot'
    }
  }

  if (
    candidate.startsWith('Historical task progress from before the conversation checkpoint.') ||
    candidate.startsWith('Saved task handoff')
  ) {
    return {
      message,
      ring: 'dynamic',
      source: 'task_handoff',
      bucket: 'recalledMemory',
      label: 'PlanFence task handoff',
      detail: 'Checkpoint progress reminder'
    }
  }

  if (
    candidate.startsWith('MCP server capability map') ||
    candidate.startsWith('Available MCP') ||
    candidate.startsWith('MCP tools are available')
  ) {
    return {
      message,
      ring: 'ring1_static',
      source: 'mcp_server_map',
      bucket: 'skillsAndMcpCatalog',
      label: 'L0 MCP server map',
      detail: 'Ring-1 immutable server overview'
    }
  }

  if (candidate.startsWith('Skill discovery data') || candidate.startsWith('Available skills')) {
    return {
      message,
      ring: 'ring1_static',
      source: 'skill_catalog',
      bucket: 'skillsAndMcpCatalog',
      label: 'L0 skill domain map',
      detail: 'Skill discovery metadata'
    }
  }

  if (
    candidate.startsWith('Project instructions supplied by the user') ||
    candidate.startsWith('Project instruction diagnostic')
  ) {
    return {
      message,
      ring: 'ring1_static',
      source: 'root_guidance',
      bucket: 'workspaceGuidance',
      label: 'Root project guidance',
      detail: 'AGENTS.md / CLAUDE.md'
    }
  }

  if (options?.extensionInjectedMessages?.has(message)) {
    return {
      message,
      ring: 'extension',
      source: 'extension_context',
      bucket: 'conversationText',
      label: 'Extension context',
      detail: formatPreviewLine(firstText, 80) || 'Injected by extension hook'
    }
  }

  if (options?.continuationPromptTexts?.has(firstText.trim())) {
    return {
      message,
      ring: 'extension',
      source: 'continuation_prompt',
      bucket: 'conversationText',
      label: 'Extension continuation prompt',
      detail: formatPreviewLine(firstText, 80) || undefined
    }
  }

  // Post-boundary user message during a multi-step turn is a live user steering message.
  if (indexInHistory >= boundary) {
    return {
      message,
      ring: 'tail',
      source: 'steering',
      bucket: 'conversationText',
      label: 'Live steering',
      detail: formatPreviewLine(firstText, 80) || undefined
    }
  }

  counters.userTurns += 1
  const docCount = countAttachedDocuments(message)
  const detailParts: string[] = []
  if (docCount > 0)
    detailParts.push(`${docCount} attached ${docCount === 1 ? 'document' : 'documents'}`)
  const preview = formatPreviewLine(firstText, 72)
  if (preview && detailParts.length === 0) detailParts.push(preview)
  return {
    message,
    ring: 'history',
    source: 'user_message',
    bucket: 'conversationText',
    label: `User prompt #${counters.userTurns}`,
    detail: detailParts.length > 0 ? detailParts.join(', ') : undefined
  }
}

function createTaggedDynamicEntry(message: ChatProviderMessage): ContextDraftEntry {
  const firstText = message.parts.find((part) => part.type === 'text')?.text ?? ''
  const candidate = stripGuidanceWrapper(firstText)
  if (
    candidate.startsWith('Remembered user and project context') ||
    candidate.startsWith('Saved memory reference')
  ) {
    return {
      message,
      ring: 'dynamic',
      source: 'recalled_memory',
      bucket: 'recalledMemory',
      label: 'Recalled memory (4-slot)',
      detail: candidate.includes('Saved memory is unavailable')
        ? 'Saved memory unavailable notice'
        : 'MVCC TypeRetrieve snapshot'
    }
  }
  if (
    candidate.startsWith('Historical task progress from before the conversation checkpoint.') ||
    candidate.startsWith('Saved task handoff')
  ) {
    return {
      message,
      ring: 'dynamic',
      source: 'task_handoff',
      bucket: 'recalledMemory',
      label: 'PlanFence task handoff',
      detail: 'Checkpoint progress reminder'
    }
  }
  if (candidate.startsWith('Skill discovery data') || candidate.startsWith('Available skills')) {
    return {
      message,
      ring: 'dynamic',
      source: 'skill_suggestions',
      bucket: 'skillsAndMcpCatalog',
      label: 'Hybrid BM25 skill suggestions',
      detail: 'Top matched skills for prompt'
    }
  }
  if (
    candidate.startsWith('[Convergence warning:') ||
    candidate.startsWith('[Derivation currency warning:') ||
    candidate.startsWith('MCP tools are unavailable')
  ) {
    return {
      message,
      ring: 'dynamic',
      source: 'runtime_warning',
      bucket: candidate.startsWith('MCP tools') ? 'skillsAndMcpCatalog' : 'conversationText',
      label: candidate.startsWith('MCP tools')
        ? 'MCP unavailable notice'
        : candidate.startsWith('[Convergence warning:')
          ? 'Convergence warning'
          : 'PlanFence currency warning',
      detail: 'Runtime dynamic notice'
    }
  }
  return {
    message,
    ring: 'dynamic',
    source: 'runtime_warning',
    bucket: 'conversationText',
    label: 'Dynamic turn context',
    detail: formatPreviewLine(candidate, 72) || undefined
  }
}

function createTaggedStaticEntry(message: ChatProviderMessage): ContextDraftEntry {
  const firstText = message.parts.find((part) => part.type === 'text')?.text ?? ''
  const candidate = stripGuidanceWrapper(firstText)
  if (
    candidate.startsWith('Project instructions supplied by the user') ||
    candidate.startsWith('Project instruction diagnostic')
  ) {
    return {
      message,
      ring: 'ring1_static',
      source: 'root_guidance',
      bucket: 'workspaceGuidance',
      label: 'Root project guidance',
      detail: 'AGENTS.md / CLAUDE.md (Ring-1 immutable)'
    }
  }
  if (
    candidate.startsWith('MCP server capability map') ||
    candidate.startsWith('Available MCP') ||
    candidate.startsWith('MCP tools are available')
  ) {
    return {
      message,
      ring: 'ring1_static',
      source: 'mcp_server_map',
      bucket: 'skillsAndMcpCatalog',
      label: 'L0 MCP server map',
      detail: 'Ring-1 immutable server overview'
    }
  }
  if (candidate.startsWith('Available skills') || candidate.startsWith('Skill discovery')) {
    return {
      message,
      ring: 'ring1_static',
      source: 'skill_catalog',
      bucket: 'skillsAndMcpCatalog',
      label: 'L0 skill domain map',
      detail: 'Ring-1 immutable skill catalog'
    }
  }
  return {
    message,
    ring: 'ring1_static',
    source: 'project_references',
    bucket: 'workspaceGuidance',
    label: 'Project references',
    detail: 'Workspace preferences & references'
  }
}

function createTaggedScopedGuidanceEntry(message: ChatProviderMessage): ContextDraftEntry {
  const firstText = message.parts.find((part) => part.type === 'text')?.text ?? ''
  const candidate = stripGuidanceWrapper(firstText)
  const scopedPath = extractScopedGuidancePath(candidate)
  const isDesign = candidate.startsWith('Design tokens from ')
  return {
    message,
    ring: 'tail',
    source: 'scoped_guidance',
    bucket: 'workspaceGuidance',
    label: scopedPath
      ? `${isDesign ? 'Design tokens' : 'Scoped guidance'}: ${scopedPath}`
      : isDesign
        ? 'Scoped DESIGN.md tokens'
        : 'Scoped AGENTS.md guidance',
    detail: 'Lazy tail-latched (preserves earlier KV-cache prefix)'
  }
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

interface AnthropicWireAnalysis {
  readonly breakpoints?: number[]
  readonly notes: string[]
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

interface ResponsesChainInfo {
  readonly previousResponseId: string | null
  readonly deltaStartIndex?: number
  readonly notes: string[]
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
  let totalRedactedSecrets = 0

  // Redact userPromptPreview without adding it to totalRedactedSecrets (avoids double-counting
  // secrets already present and counted in the user message block).
  const promptScanLimit = MAX_USER_PROMPT_PREVIEW_CHARS + REDACT_SCAN_OVERHEAD_CHARS
  const redactedPrompt = redact(sliceUtf16Safe(input.userPromptText, promptScanLimit))
  const userPromptPreview = formatPreviewLine(redactedPrompt.text, MAX_USER_PROMPT_PREVIEW_CHARS)

  const effectiveCalibrationFactor =
    input.calibrationSamples > 0 ? clampCalibrationFactor(input.calibrationFactor) : 1
  const anchorStrippedByReconcile = new Set(input.anchorReconcile.strippedMessageIndices)
  const prevDigests = input.anchorReconcile.previousDigests
  const prevBlockCount = input.anchorReconcile.previousStepBlockCount

  let addedBlocks = 0
  let modifiedBlocks = 0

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
      const metrics = getMemoizedPartMetrics(part, redact)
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
          effectiveCalibrationFactor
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
      calibratedTokens: scaleCalibratedTokenCount(blockTokens, effectiveCalibrationFactor),
      rawBytes: blockRawBytes,
      projectedBytes: blockProjectedBytes,
      cacheStatus,
      blockDigest,
      transforms: [...blockTransforms],
      parts
    }
    if (entry.detail !== undefined) {
      const redactedDetail = redact(entry.detail)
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

  // Pair declared tools with their token counts from measurement (or direct estimate),
  // redacting description previews so no credentials inside MCP/custom tool descriptions leak.
  const measuredToolTokens = new Map<string, number>()
  for (const def of input.measurement.toolDefinitions ?? []) {
    measuredToolTokens.set(def.name, def.tokens)
  }
  const toolDescScanLimit = MAX_TOOL_DESCRIPTION_PREVIEW_CHARS + REDACT_SCAN_OVERHEAD_CHARS
  const tools: ContextProjectionTool[] = (input.tools ?? []).map((tool) => {
    const tokens =
      measuredToolTokens.get(tool.name) ??
      estimateTextTokens(tool.name) +
        estimateTextTokens(tool.description) +
        estimateTextTokens(JSON.stringify(tool.inputSchema) ?? '')
    const redactedDesc = redact(sliceUtf16Safe(tool.description, toolDescScanLimit))
    totalRedactedSecrets += redactedDesc.redactedCount
    const preview = formatPreviewLine(redactedDesc.text, MAX_TOOL_DESCRIPTION_PREVIEW_CHARS)
    return preview
      ? { name: tool.name, tokens, descriptionPreview: preview }
      : { name: tool.name, tokens }
  })

  const effectiveToolsPinnedForCache =
    input.wireProtocol === 'ollama' && !input.toolsAllowed ? false : input.toolsPinnedForCache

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
    } else if (input.wireProtocol === 'ollama' && !input.toolsAllowed) {
      wireNotes.push('Ollama drops tool schemas when toolChoice=none.')
    }
  }
  if (wireNotes.length > 0) {
    pipeline.wireNotes = wireNotes
  }
  if (totalRedactedSecrets > 0) {
    pipeline.totalRedactedSecrets = totalRedactedSecrets
  }

  if (input.anchorReconcile.hasPreviousStep) {
    const prevTokens =
      input.previousStepEstimatedTokens ?? input.anchorReconcile.previousEstimatedTokens
    const stepDiff: ContextProjectionStepDiff = {
      previousStepIndex:
        input.anchorReconcile.previousStepIndex ?? Math.max(1, input.stepIndex - 1),
      addedBlocks,
      modifiedBlocks,
      unchangedPrefixBlocks: input.anchorReconcile.prefixCacheStableBlocks,
      tokenDelta: prevTokens !== undefined ? input.measurement.estimatedInputTokens - prevTokens : 0
    }
    const baseReason = input.anchorReconcile.divergenceReason
    if (baseReason) {
      stepDiff.divergenceReason =
        input.idleTtlExpired && input.anchorReconcile.firstDivergenceIndex !== null
          ? `${baseReason} (idle-TTL sweep)`
          : baseReason
    } else if (input.anchorReconcile.firstDivergenceIndex !== null) {
      const divergedBlock = blocks[input.anchorReconcile.firstDivergenceIndex]
      stepDiff.divergenceReason = divergedBlock
        ? `Block #${divergedBlock.index} (${divergedBlock.label}) changed`
        : `Block #${input.anchorReconcile.firstDivergenceIndex} changed`
    }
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
 * Maintains exact 1-to-1 provenance (`ContextDraftEntry[]`) aligned with the outgoing
 * `ChatProviderMessage[]` across Ring-1 static prefix, quarantined constraints,
 * conversation history, Step-1 dynamic references, and tail-latched scoped guidance/meters.
 */
class ContextBuilder {
  private readonly entries: ContextDraftEntry[] = []
  private readonly decisions: ContextProjectionOptionalDecision[] = []
  private _dynamicInsertIndex?: number

  add(entry: ContextDraftEntry): void {
    this.entries.push(entry)
  }

  insertAt(index: number, entry: ContextDraftEntry): void {
    const clamped = Math.max(0, Math.min(index, this.entries.length))
    this.entries.splice(clamped, 0, entry)
    if (this._dynamicInsertIndex !== undefined && clamped <= this._dynamicInsertIndex) {
      this._dynamicInsertIndex += 1
    }
  }

  markDynamicInsertIndex(): void {
    this._dynamicInsertIndex = this.entries.length
  }

  get dynamicInsertIndex(): number {
    return this._dynamicInsertIndex ?? this.entries.length
  }

  recordDecision(decision: ContextProjectionOptionalDecision): void {
    this.decisions.push(decision)
  }

  getMessages(): ChatProviderMessage[] {
    return this.entries.map((entry) => entry.message)
  }

  getEntries(): readonly ContextDraftEntry[] {
    return this.entries
  }

  getDecisions(): readonly ContextProjectionOptionalDecision[] {
    return this.decisions
  }
}

export {
  buildContextProjectionSnapshot,
  classifyHistoryEntry,
  ContextBuilder,
  createTaggedDynamicEntry,
  createTaggedScopedGuidanceEntry,
  createTaggedStaticEntry,
  MAX_PROJECTION_PART_CHARS,
  parseCheckpointSections,
  parseRecalledMemorySlots,
  ProjectionTraceCollector
}
export type {
  BuildContextProjectionInput,
  ClassifyHistoryEntryOptions,
  ContextDraftEntry,
  HistoryTurnCounters,
  PartTransformMeta,
  RedactionOutcome,
  RedactTextFn
}
