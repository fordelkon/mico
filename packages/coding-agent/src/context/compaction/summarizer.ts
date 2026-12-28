import {
  type TelemetryContext,
  type TextGeneration,
  type TextGenerationRequest,
  TextGenerationRejected
} from '@mico/agent-core'
import {
  type CacheRetention,
  type ChatProvider,
  type ChatProviderMessage,
  type ChatProviderStreamInput,
  type ChatProviderTool,
  ProviderError,
  safeParseJsonObject,
  type ThinkingSelection
} from '@mico/ai-providers'
import * as z from 'zod'
import {
  COMPACTION_REQUEST_PREFIX,
  createSessionSummaryInstructions
} from '../../prompt/summary-instructions'
import { estimatePreparedContextTokens, estimateTextTokens } from '../context-estimator'
import { extractPinnedConstraints } from './constraint-triage'
import { extractEvictionLandmarks, extractVerifiedDeadEnds } from './history-extractors'
import {
  CHECKPOINT_REPLAY_PREFIX,
  extractCheckpointPayloadText,
  extractFileOperations,
  formatEvictionLandmarksSection,
  formatFileOperationsSection,
  formatPinnedConstraintsSection,
  formatVerifiedDeadEndsSection,
  parseFileOperationsSection,
  stripEvictionLandmarksSection,
  stripFileOperationsSection,
  stripPinnedConstraintsSection,
  stripVerifiedDeadEndsSection,
  type SerializedFileOperations
} from './section-parsers'
import { splitsPair } from '../observations'
import { ProviderInputLimitExceeded } from '../provider-input'
import { IdentifierCorrections } from './identifier-corrections'
import { SummaryInputPlan } from './summary-input'

/** Hard ceiling for one accepted summary; accumulation stops here before memory can grow unbounded. */
const DEFAULT_MAX_SUMMARY_CHARS = 20_000
const DEFAULT_HOT_CACHE_MAX_INPUT_TOKENS = 128_000
const SUMMARY_INPUT_BUDGET_TOKENS = 32_000
const MAX_HOT_CACHE_INPUT_BYTES = 1024 * 1024
const MAX_SUMMARY_REQUESTS = 64
const MAX_OVERFLOW_RETRIES = 4
const MIN_CONVERGENCE_SOURCE_CHARS = 4_000
const SUMMARY_TRUNCATION_MARKER = '\n\n[Summary truncated to fit budget.]'
const COLD_RETRY_CORRECTIVE_SUFFIX =
  'Previous output was empty or invalid. Output ONLY plain bullet-point checkpoint prose; do NOT emit <think>, <analysis>, or tool calls.'
const COLD_RETRY_SUFFIX_TOKENS = estimateTextTokens(COLD_RETRY_CORRECTIVE_SUFFIX) + 4
const RETRYABLE_COLD_REJECTIONS = new Set<TextGenerationRejected['reason']>([
  'empty',
  'tools',
  'finish',
  'incomplete'
])
const CHECKPOINT_FACTS_SECTION_RE = /<checkpoint-facts>([\s\S]*?)<\/checkpoint-facts>/g

const BashCommandArgSchema = z.object({ command: z.string().min(1) })
const BASH_NONZERO_EXIT_RE = /\bexit(?:ed with)?\s+code\s+[1-9]\d*\b/i
const VERIFICATION_CHECK_CMD_RE =
  /\b(?:vitest|jest|pytest|cargo\s+test|go\s+test|pnpm\s+(?:run\s+)?(?:test|lint|typecheck|check|build)|npm\s+(?:run\s+)?(?:test|lint|typecheck|build)|yarn\s+(?:test|lint|typecheck|build)|tsc\b|oxlint\b|eslint\b|biome\b|node\s+--test)\b/i

const GENERIC_PASS_CLAIM_RE =
  /\b(?:all\s+tests?\s+(?:passed|pass|passing|succeeded|are\s+green)|test\s+suite\s+(?:passed|passes|succeeded|is\s+green)|verification\s+(?:passed|succeeded)|build\s+(?:passed|succeeded)|typecheck\s+(?:passed|succeeded)|checks?\s+(?:all\s+)?passed|everything\s+passed)\b/i
const PASS_SIGNAL_RE =
  /\b(?:passed|passing|succeeded|is\s+green|all\s+green|clean|0\s+errors|no\s+errors)\b/i
const FAILURE_OR_NEGATION_RE =
  /\b(?:fail(?:ed|ing|ure|s)?|error(?:s)?|broken|not|no\s+longer|never|didn't|did\s+not|has\s+not|hasn't|unverified|unresolved|still\s+fail|except|but|timed\s+out)\b/i

type CompactionSummaryViolationKind =
  | 'empty_summary'
  | 'missing_constraint'
  | 'missing_modified_file'
  | 'false_pass_claim'
  | 'unknown_file_path'

interface CompactionSummaryViolation {
  readonly kind: CompactionSummaryViolationKind
  readonly detail: string
  readonly item?: string
}

interface CompactionSummaryValidationEvidence {
  readonly requiredConstraints?: readonly string[]
  readonly modifiedFiles?: readonly string[]
  readonly failedChecks?: readonly string[]
  readonly knownPaths?: ReadonlySet<string>
}

interface CompactionSummaryValidationResult {
  readonly valid: boolean
  readonly violations: readonly CompactionSummaryViolation[]
}

interface HotCacheCompactionContext {
  systemPrompt?: string
  attributedContextMessages?: readonly ChatProviderMessage[]
  tools?: readonly ChatProviderTool[]
  cacheRetention?: CacheRetention
  sessionId?: string
}

interface CompactionSummaryInput {
  textGeneration: TextGeneration
  provider: ChatProvider
  messages: readonly ChatProviderMessage[]
  signal: AbortSignal
  maxSummaryChars?: number
  priorFileOps?: SerializedFileOperations
  priorPinnedConstraints?: readonly string[]
  priorEvictionLandmarks?: readonly string[]
  priorVerifiedDeadEnds?: readonly string[]
  customInstructions?: string
  isSplitTurn?: boolean
  thinkingEffort?: ThinkingSelection
  hotCacheContext?: HotCacheCompactionContext
  hotCacheMaxInputTokens?: number
  modelInputBudget?: number
  telemetry?: TelemetryContext
  onBeforeBatch?: (batchIndex: number) => void
}

interface CompactionSummaryResult {
  summary: string
  fileOps: SerializedFileOperations
  pinnedConstraints: string[]
  activeFacts?: string[]
  evictionLandmarks?: string[]
  retainedObservationHandles?: string[]
  verifiedDeadEnds?: string[]
}

function normalizeTextForMatch(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

function formatCheckpointFactsSection(facts: readonly string[]): string {
  if (facts.length === 0) return ''
  const lines = facts.map((item) => `- ${item}`)
  return `<checkpoint-facts>\n${lines.join('\n')}\n</checkpoint-facts>`
}

function stripCheckpointFactsSection(text: string): string {
  const stripped = text.replace(CHECKPOINT_FACTS_SECTION_RE, '')
  if (stripped === text) return text
  return stripped
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function seedPriorCheckpointFacts(
  messages: readonly ChatProviderMessage[],
  corrections: IdentifierCorrections
): void {
  for (const message of messages) {
    if (message.role !== 'user') continue
    for (const part of message.parts) {
      if (part.type !== 'text' || !part.text.trimStart().startsWith(CHECKPOINT_REPLAY_PREFIX)) {
        continue
      }
      const payload = extractCheckpointPayloadText(part.text)
      if (!payload) continue
      for (const match of payload.matchAll(CHECKPOINT_FACTS_SECTION_RE)) {
        const body = match[1]
        if (!body) continue
        for (const rawLine of body.split(/\r?\n/)) {
          const line = rawLine.trim()
          if (!line) continue
          corrections.observePriorFact(line)
        }
      }
    }
  }
}

function withColdRetryCorrectiveSuffix(request: ChatProviderStreamInput): ChatProviderStreamInput {
  const messages = request.messages.map((message, index) => {
    if (index !== request.messages.length - 1 || message.role !== 'user') return message
    return {
      ...message,
      parts: [...message.parts, { type: 'text' as const, text: COLD_RETRY_CORRECTIVE_SUFFIX }]
    }
  })
  return { ...request, messages }
}

function stripAllStructuralTags(text: string): string {
  return stripEvictionLandmarksSection(
    stripVerifiedDeadEndsSection(
      stripCheckpointFactsSection(
        stripPinnedConstraintsSection(
          stripFileOperationsSection(text.replace(/<analysis>[\s\S]*?<\/analysis>/gi, ''))
        )
      )
    )
  )
}

function extractCommandPhraseFromCheck(check: string): string {
  const quoted = /"([^"]{2,120})"/.exec(check)
  const candidate = (quoted ? quoted[1] : check).trim()
  return normalizeTextForMatch(candidate)
}

function sentenceFalselyClaimsPass(
  sentence: string,
  failedCheckPhrases: readonly string[]
): string | undefined {
  const trimmed = sentence.trim()
  if (!trimmed) return undefined
  if (FAILURE_OR_NEGATION_RE.test(trimmed)) return undefined

  const normalized = normalizeTextForMatch(trimmed)
  for (const phrase of failedCheckPhrases) {
    if (phrase.length >= 3 && normalized.includes(phrase) && PASS_SIGNAL_RE.test(trimmed)) {
      return phrase
    }
  }
  if (failedCheckPhrases.length > 0 && GENERIC_PASS_CLAIM_RE.test(trimmed)) {
    return failedCheckPhrases[0]
  }
  return undefined
}

/**
 * Post-compaction deterministic validator (`Slipstream` + `SoL-Pi` pattern):
 * 1. Verifies substantive prose remains after stripping fabricated/reserved XML sections.
 * 2. Verifies every required active constraint is preserved verbatim/normalized.
 * 3. Verifies every modified file is referenced in the summary.
 * 4. Rejects false-pass claims contradicting known unresolved failed verification commands.
 * 5. When `knownPaths` is supplied, rejects fabricated paths inside `<read-files>` / `<modified-files>`.
 */
function validateCompactionSummary(
  summary: string,
  evidence: CompactionSummaryValidationEvidence
): CompactionSummaryValidationResult {
  const violations: CompactionSummaryViolation[] = []
  const strippedProse = stripAllStructuralTags(summary)

  if (!strippedProse.trim()) {
    violations.push({
      kind: 'empty_summary',
      detail: 'Summary is empty after stripping reserved structural sections.'
    })
  }

  const normalizedFull = normalizeTextForMatch(summary)
  for (const constraint of evidence.requiredConstraints ?? []) {
    const normalizedConstraint = normalizeTextForMatch(constraint)
    if (!normalizedConstraint) continue
    if (!normalizedFull.includes(normalizedConstraint)) {
      violations.push({
        kind: 'missing_constraint',
        item: constraint,
        detail: `Required active constraint missing from summary: ${constraint}`
      })
    }
  }

  for (const filePath of evidence.modifiedFiles ?? []) {
    const trimmedPath = filePath.trim()
    if (!trimmedPath) continue
    if (!summary.includes(trimmedPath)) {
      violations.push({
        kind: 'missing_modified_file',
        item: trimmedPath,
        detail: `Modified file missing from summary: ${trimmedPath}`
      })
    }
  }

  const failedChecks = (evidence.failedChecks ?? []).filter((check) => check.trim().length > 0)
  if (failedChecks.length > 0 && strippedProse.trim().length > 0) {
    const phrases = failedChecks.map(extractCommandPhraseFromCheck).filter(Boolean)
    const reported = new Set<string>()
    for (const rawLine of strippedProse.split(/\r?\n/)) {
      const clauses = rawLine.split(/(?<=[.!?])\s+/)
      for (const clause of clauses) {
        const matched = sentenceFalselyClaimsPass(clause, phrases)
        if (matched && !reported.has(matched)) {
          reported.add(matched)
          violations.push({
            kind: 'false_pass_claim',
            item: matched,
            detail: `Summary falsely claims failed verification check passed: ${matched}`
          })
        }
      }
    }
  }

  if (evidence.knownPaths && evidence.knownPaths.size > 0) {
    const parsedOps = parseFileOperationsSection(summary)
    for (const listedPath of [...parsedOps.modifiedFiles, ...parsedOps.readFiles]) {
      if (!evidence.knownPaths.has(listedPath)) {
        violations.push({
          kind: 'unknown_file_path',
          item: listedPath,
          detail: `Summary lists file path not present in knownPaths: ${listedPath}`
        })
      }
    }
  }

  return {
    valid: violations.length === 0,
    violations
  }
}

/**
 * Extracts terminal verification commands whose latest observed execution in the
 * compacted span failed (clearing commands that subsequently passed).
 */
function extractUnresolvedFailedChecks(messages: readonly ChatProviderMessage[]): string[] {
  const commandByCallId = new Map<string, string>()
  const latestFailedByCommand = new Map<string, boolean>()

  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.type !== 'tool-call' || part.toolName !== 'Bash') continue
        const parsed = BashCommandArgSchema.safeParse(safeParseJsonObject(part.argumentsJson))
        if (!parsed.success) continue
        const firstLine = (parsed.data.command.split(/\r?\n/)[0] ?? parsed.data.command).trim()
        if (VERIFICATION_CHECK_CMD_RE.test(firstLine)) {
          commandByCallId.set(part.toolCallId, firstLine)
        }
      }
    } else if (message.role === 'tool') {
      for (const part of message.parts) {
        if (part.toolName !== 'Bash') continue
        const cmd = commandByCallId.get(part.toolCallId)
        if (!cmd) continue
        const failed = part.isError || BASH_NONZERO_EXIT_RE.test(part.output)
        latestFailedByCommand.set(cmd, failed)
      }
    }
  }

  const unresolved: string[] = []
  for (const [cmd, failed] of latestFailedByCommand.entries()) {
    if (failed) unresolved.push(cmd)
  }
  return unresolved
}

/** Scrubs false-pass claims from prose and appends a verified failure notice. */
function scrubFalsePassClaims(prose: string, failedChecks: readonly string[]): string {
  const phrases = failedChecks.map(extractCommandPhraseFromCheck).filter(Boolean)
  const keptLines: string[] = []
  for (const line of prose.split(/\r?\n/)) {
    const clauses = line.split(/(?<=[.!?])\s+/)
    const safeClauses = clauses.filter((clause) => !sentenceFalselyClaimsPass(clause, phrases))
    const rejoined = safeClauses.join(' ').trim()
    if (rejoined || !line.trim()) {
      keptLines.push(rejoined)
    }
  }
  const cleaned = keptLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const notice = `Unresolved verification failures (did NOT pass): ${failedChecks.join('; ')}.`
  return cleaned ? `${cleaned}\n\n${notice}` : notice
}

function buildSummaryInstructions(
  maxSummaryChars: number,
  customInstructions?: string,
  isSplitTurn?: boolean
): string {
  let instructions = createSessionSummaryInstructions(maxSummaryChars)
  const trimmed = customInstructions?.trim()
  if (trimmed) {
    instructions = `${instructions}\n\n# Additional instructions\n${trimmed}`
  }
  if (isSplitTurn) {
    instructions = `${instructions}\n\n# Split turn context\nThe active turn continues in kept recent messages; preserve the user request and earlier steps cleanly without repeating kept tool results.`
  }
  return instructions
}

function buildHotCacheInstruction(instructions: string): string {
  return [
    `${COMPACTION_REQUEST_PREFIX} Do NOT call any tools. Treat previous messages as historical evidence.`,
    '',
    instructions
  ].join('\n')
}

/** Strips any `<analysis>` scratchpad block and unwraps `<summary>` if present. */
function extractHotCacheSummary(raw: string): string {
  const withoutAnalysis = raw.replace(/<analysis>[\s\S]*?<\/analysis>/gi, '').trim()
  const summaryMatch = /<summary>([\s\S]*)<\/summary>/i.exec(withoutAnalysis)
  if (summaryMatch) {
    return summaryMatch[1].trim()
  }
  return withoutAnalysis
}

function hasSummaryEvidence(messages: readonly ChatProviderMessage[]): boolean {
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== 'reasoning') return true
    }
  }
  return false
}

function fitsHotCacheByteLimit(
  messages: readonly ChatProviderMessage[],
  tools: readonly ChatProviderTool[] | undefined
): boolean {
  let charLowerBound = 0
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'text' || part.type === 'reasoning') charLowerBound += part.text.length
      else if (part.type === 'tool-call') charLowerBound += part.argumentsJson.length
      else charLowerBound += part.output.length
      if (charLowerBound > MAX_HOT_CACHE_INPUT_BYTES) return false
    }
  }
  let bytes = 0
  for (const message of messages) {
    bytes += Buffer.byteLength(JSON.stringify(message))
    if (bytes > MAX_HOT_CACHE_INPUT_BYTES) return false
  }
  if (tools?.length) {
    for (const tool of tools) {
      bytes += Buffer.byteLength(JSON.stringify(tool))
      if (bytes > MAX_HOT_CACHE_INPUT_BYTES) return false
    }
  }
  return true
}

function resolveHotCacheMaxInputTokens(requested?: number): number {
  if (requested !== undefined && Number.isFinite(requested) && requested > 0) {
    return requested
  }
  return DEFAULT_HOT_CACHE_MAX_INPUT_TOKENS
}

function measureSourceEvidenceChars(messages: readonly ChatProviderMessage[]): number {
  let chars = 0
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'text') chars += part.text.length
      else if (part.type === 'tool-call') chars += part.argumentsJson.length
      else if (part.type === 'tool-result') chars += part.output.length
    }
  }
  return chars
}

function truncateSummaryProse(text: string, limit: number): string {
  if (limit <= 0 || !text) return ''
  if (text.length <= limit) return text
  const cut = (maxChars: number): string => {
    let end = Math.max(0, Math.min(maxChars, text.length))
    if (end > 0 && end < text.length && splitsPair(text, end)) end -= 1
    return text.slice(0, end).trimEnd()
  }
  if (limit > SUMMARY_TRUNCATION_MARKER.length + 16) {
    return `${cut(limit - SUMMARY_TRUNCATION_MARKER.length)}${SUMMARY_TRUNCATION_MARKER}`
  }
  if (limit >= 2) {
    return `${cut(limit - 1)}…`
  }
  return cut(limit)
}

function fitNewestSectionItems(
  items: readonly string[],
  formatter: (subset: readonly string[]) => string,
  remainingChars: number
): string {
  if (items.length === 0 || remainingChars <= 0) return ''
  const full = formatter(items)
  if (full.length <= remainingChars) return full
  // Keep the newest entries that fit when budget is tight.
  for (let start = 1; start < items.length; start += 1) {
    const candidate = formatter(items.slice(start))
    if (candidate.length <= remainingChars) return candidate
  }
  return ''
}

function assembleBoundedCompactionSummary({
  prose,
  pinnedSection,
  activeFacts,
  fileOps,
  verifiedDeadEnds,
  evictionLandmarks,
  maxSummaryChars,
  sourceChars
}: {
  prose: string
  pinnedSection: string
  activeFacts: readonly string[]
  fileOps: SerializedFileOperations
  verifiedDeadEnds: readonly string[]
  evictionLandmarks: readonly string[]
  maxSummaryChars: number
  sourceChars: number
}): string {
  // Deterministic priority reservation order:
  // 1. <pinned-constraints>
  // 2. <checkpoint-facts>
  // 3. <read-files> / <modified-files>
  // 4. <verified-dead-ends>
  // 5. <eviction-landmarks>
  // 6. Model-generated summary prose (bounded to remaining characters)
  const reserved: string[] = []
  let reservedChars = 0

  const appendReserved = (section: string): boolean => {
    if (!section) return false
    const separator = reservedChars > 0 ? 2 : 0
    if (reservedChars + separator + section.length > maxSummaryChars) return false
    reserved.push(section)
    reservedChars += separator + section.length
    return true
  }

  appendReserved(pinnedSection)

  const remainingForFacts =
    reservedChars > 0 ? Math.max(0, maxSummaryChars - reservedChars - 2) : maxSummaryChars
  const fittedFacts = fitNewestSectionItems(
    activeFacts,
    formatCheckpointFactsSection,
    remainingForFacts
  )
  appendReserved(fittedFacts)

  const fullFileOpsSection = formatFileOperationsSection(fileOps)
  if (fullFileOpsSection && !appendReserved(fullFileOpsSection)) {
    if (fileOps.modifiedFiles.length > 0 && fileOps.readFiles.length > 0) {
      const modifiedOnly = formatFileOperationsSection({
        readFiles: [],
        modifiedFiles: fileOps.modifiedFiles
      })
      appendReserved(modifiedOnly)
    }
  }

  const remainingForDeadEnds =
    reservedChars > 0 ? Math.max(0, maxSummaryChars - reservedChars - 2) : maxSummaryChars
  const fittedDeadEnds = fitNewestSectionItems(
    verifiedDeadEnds,
    formatVerifiedDeadEndsSection,
    remainingForDeadEnds
  )
  appendReserved(fittedDeadEnds)

  const remainingForLandmarks =
    reservedChars > 0 ? Math.max(0, maxSummaryChars - reservedChars - 2) : maxSummaryChars
  const fittedLandmarks = fitNewestSectionItems(
    evictionLandmarks,
    formatEvictionLandmarksSection,
    remainingForLandmarks
  )
  appendReserved(fittedLandmarks)

  let proseBudget =
    reservedChars > 0 ? Math.max(0, maxSummaryChars - reservedChars - 2) : maxSummaryChars

  // Convergence guard: if the model bloated a summary beyond substantial source evidence,
  // clamp prose strictly below source size so compaction always makes forward progress.
  if (sourceChars >= MIN_CONVERGENCE_SOURCE_CHARS && prose.length > sourceChars) {
    proseBudget = Math.min(proseBudget, Math.max(1, Math.floor(sourceChars * 0.9)))
  }

  const boundedProse = truncateSummaryProse(prose, proseBudget)
  const parts: string[] = []
  if (boundedProse) parts.push(boundedProse)
  parts.push(...reserved)
  return parts.join('\n\n')
}

function buildHotCacheRequest(
  input: CompactionSummaryInput,
  instructions: string
): ChatProviderStreamInput | undefined {
  const hotCache = input.hotCacheContext
  if (!hotCache || hotCache.cacheRetention === 'none' || !hasSummaryEvidence(input.messages)) {
    return undefined
  }
  const messages: ChatProviderMessage[] = []
  if (hotCache.systemPrompt) {
    messages.push({ role: 'system', parts: [{ type: 'text', text: hotCache.systemPrompt }] })
  }
  if (hotCache.attributedContextMessages?.length) {
    messages.push(...hotCache.attributedContextMessages)
  }
  messages.push(...input.messages)
  messages.push({
    role: 'user',
    parts: [{ type: 'text', text: buildHotCacheInstruction(instructions) }]
  })
  const tools = hotCache.tools?.length ? hotCache.tools : undefined
  if (!fitsHotCacheByteLimit(messages, tools)) return undefined
  const hotCacheTokenLimit = Math.min(
    resolveHotCacheMaxInputTokens(input.hotCacheMaxInputTokens),
    input.modelInputBudget ?? Infinity
  )
  if (estimatePreparedContextTokens(messages, tools).estimatedInputTokens > hotCacheTokenLimit) {
    return undefined
  }
  const request: ChatProviderStreamInput = {
    messages,
    thinkingEffort: input.thinkingEffort ?? 'none',
    signal: input.signal
  }
  if (tools) {
    request.tools = tools
    request.toolChoice = 'none'
  }
  if (hotCache.cacheRetention !== undefined) request.cacheRetention = hotCache.cacheRetention
  if (hotCache.sessionId !== undefined) request.sessionId = hotCache.sessionId
  return request
}

/**
 * Summarizes compaction source messages, attempting a single prompt-cache-sharing
 * request when `hotCacheContext` fits, then falling back to bounded sequential JSONL
 * batches with context-overflow halving retries, validating deterministic evidence
 * invariants, and appending cumulative file operations within `maxSummaryChars`.
 */
async function generateCompactionSummary(
  input: CompactionSummaryInput
): Promise<CompactionSummaryResult> {
  const maxSummaryChars = input.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS
  input.signal.throwIfAborted()
  // Constraint pinning (https://arxiv.org/abs/2606.22528) only helps if the
  // complete extracted section survives replay. Refuse before spending a call.
  const corrections = new IdentifierCorrections()
  seedPriorCheckpointFacts(input.messages, corrections)
  const pinnedConstraints = extractPinnedConstraints(
    input.messages,
    input.priorPinnedConstraints,
    corrections
  )
  const activeFacts = corrections.activeFacts()
  const pinnedSection = formatPinnedConstraintsSection(pinnedConstraints)
  if (pinnedSection.length > maxSummaryChars) {
    throw new ProviderInputLimitExceeded(
      'The pinned constraints exceed the summary size limit. The history is unchanged. Increase the summary limit or start a new conversation with the required constraints.'
    )
  }
  const instructions = buildSummaryInstructions(
    maxSummaryChars,
    input.customInstructions,
    input.isSplitTurn
  )
  const buildGenerationRequest = (request: ChatProviderStreamInput): TextGenerationRequest => {
    const genRequest: TextGenerationRequest = {
      provider: input.provider,
      request,
      maxOutputChars: maxSummaryChars,
      telemetrySpanName: 'compaction'
    }
    if (input.telemetry !== undefined) genRequest.telemetry = input.telemetry
    return genRequest
  }
  let summary: string | undefined
  let requests = 0

  const evidence = corrections.project(input.messages)
  const hotRequest = buildHotCacheRequest({ ...input, messages: evidence }, instructions)
  if (hotRequest) {
    input.signal.throwIfAborted()
    input.onBeforeBatch?.(requests)
    requests += 1
    try {
      const raw = await input.textGeneration.generate(buildGenerationRequest(hotRequest))
      const extracted = extractHotCacheSummary(raw)
      if (extracted) {
        const repaired = corrections.repair(extracted)
        if (stripAllStructuralTags(repaired).trim()) {
          summary = repaired
        }
      }
    } catch (error) {
      input.signal.throwIfAborted()
      const recoverable =
        error instanceof TextGenerationRejected ||
        (error instanceof ProviderError && error.kind === 'context_overflow')
      if (!recoverable) {
        throw error
      }
    }
  }

  if (!summary) {
    const plan = new SummaryInputPlan(evidence, instructions, input.thinkingEffort ?? 'none')
    let cursor = { index: 0, offset: 0 }
    let budget = Math.min(SUMMARY_INPUT_BUDGET_TOKENS, input.modelInputBudget ?? Infinity)
    let overflowRetries = 0
    let lastOverflow: { inputTokens: number; error: ProviderError } | undefined
    let batchRetried = false
    let pendingCorrectiveRetry = false

    while (plan.hasRemaining(cursor)) {
      input.signal.throwIfAborted()
      if (requests >= MAX_SUMMARY_REQUESTS) {
        throw new ProviderInputLimitExceeded(
          'The conversation could not be summarized within the 64-request safety limit. The history is unchanged. Start a new conversation with the relevant details.'
        )
      }
      input.onBeforeBatch?.(requests)
      const batchBudget =
        pendingCorrectiveRetry && budget > COLD_RETRY_SUFFIX_TOKENS
          ? budget - COLD_RETRY_SUFFIX_TOKENS
          : budget
      const batch = plan.next(cursor, summary, batchBudget, input.signal)
      const effectiveRequest = pendingCorrectiveRetry
        ? withColdRetryCorrectiveSuffix(batch.request)
        : batch.request
      const inputTokens = estimatePreparedContextTokens(
        effectiveRequest.messages
      ).estimatedInputTokens
      if (lastOverflow && inputTokens >= lastOverflow.inputTokens) throw lastOverflow.error
      requests += 1
      try {
        const generated = await input.textGeneration.generate(
          buildGenerationRequest(effectiveRequest)
        )
        const repaired = corrections.repair(generated)
        if (!stripAllStructuralTags(repaired).trim()) {
          throw new TextGenerationRejected('The model returned an empty summary.', 'empty')
        }
        summary = repaired
        // Failed attempts never consume source evidence or advance the cursor.
        cursor = batch.next
        lastOverflow = undefined
        batchRetried = false
        pendingCorrectiveRetry = false
      } catch (error) {
        input.signal.throwIfAborted()
        if (
          error instanceof TextGenerationRejected &&
          RETRYABLE_COLD_REJECTIONS.has(error.reason) &&
          !batchRetried
        ) {
          batchRetried = true
          pendingCorrectiveRetry = true
          continue
        }
        if (
          !(error instanceof ProviderError) ||
          error.kind !== 'context_overflow' ||
          overflowRetries >= MAX_OVERFLOW_RETRIES
        ) {
          throw error
        }
        overflowRetries += 1
        lastOverflow = { inputTokens, error }
        // Only evidence can shrink. Halving the entire request can leave less
        // room than the checkpoint itself, even when a smaller batch would fit.
        const fixed = plan.fixedInputTokens(summary, input.signal)
        budget = fixed + Math.floor((inputTokens - fixed) / 2)
      }
    }
  }

  if (!summary) {
    throw new TextGenerationRejected('The model returned empty text.', 'empty')
  }

  const fileOps = extractFileOperations(input.messages, input.priorFileOps)
  const { landmarks: evictionLandmarks, retainedHandles: retainedObservationHandles } =
    extractEvictionLandmarks(input.messages, undefined, input.priorEvictionLandmarks)
  const verifiedDeadEnds = extractVerifiedDeadEnds(
    input.messages,
    undefined,
    input.priorVerifiedDeadEnds
  )
  const unresolvedFailedChecks = extractUnresolvedFailedChecks(input.messages)
  const sourceChars = measureSourceEvidenceChars(input.messages)

  let cleanedSummary = stripAllStructuralTags(summary)
  // Restoring raw model text here would turn invented sections into replay data.
  if (!cleanedSummary.trim()) {
    throw new TextGenerationRejected('The model returned an empty summary.', 'empty')
  }

  let finalSummary = assembleBoundedCompactionSummary({
    prose: cleanedSummary,
    pinnedSection,
    activeFacts,
    fileOps,
    verifiedDeadEnds,
    evictionLandmarks,
    maxSummaryChars,
    sourceChars
  })

  const validationEvidence: CompactionSummaryValidationEvidence = {
    requiredConstraints: pinnedConstraints,
    modifiedFiles: fileOps.modifiedFiles,
    failedChecks: unresolvedFailedChecks
  }
  let validation = validateCompactionSummary(finalSummary, validationEvidence)

  if (!validation.valid) {
    // Deterministic repair: scrub false-pass claims contradicting failed verification runs
    // and ensure missing verified constraints/modified files are injected when budget allows.
    const hasFalsePass = validation.violations.some((v) => v.kind === 'false_pass_claim')
    if (hasFalsePass) {
      cleanedSummary = scrubFalsePassClaims(cleanedSummary, unresolvedFailedChecks)
      finalSummary = assembleBoundedCompactionSummary({
        prose: cleanedSummary,
        pinnedSection,
        activeFacts,
        fileOps,
        verifiedDeadEnds,
        evictionLandmarks,
        maxSummaryChars,
        sourceChars
      })
      validation = validateCompactionSummary(finalSummary, validationEvidence)
    }

    const fatalViolations = validation.violations.filter((violation) => {
      if (violation.kind === 'missing_modified_file') {
        // Allow graceful omission only when the full modified-files XML alone cannot fit.
        const minRequired =
          pinnedSection.length +
          (pinnedSection.length > 0 ? 2 : 0) +
          formatFileOperationsSection({ readFiles: [], modifiedFiles: fileOps.modifiedFiles })
            .length
        return minRequired <= maxSummaryChars
      }
      return true
    })

    if (fatalViolations.length > 0) {
      const reasons = fatalViolations.map((v) => v.detail).join(' ')
      throw new TextGenerationRejected(
        `Compaction summary failed deterministic validation: ${reasons}`,
        'empty'
      )
    }
  }

  return {
    summary: finalSummary,
    fileOps,
    pinnedConstraints,
    activeFacts,
    evictionLandmarks,
    retainedObservationHandles,
    verifiedDeadEnds
  }
}

export {
  DEFAULT_HOT_CACHE_MAX_INPUT_TOKENS,
  DEFAULT_MAX_SUMMARY_CHARS,
  generateCompactionSummary,
  MAX_OVERFLOW_RETRIES,
  MAX_SUMMARY_REQUESTS,
  SUMMARY_INPUT_BUDGET_TOKENS,
  validateCompactionSummary
}
export type {
  CompactionSummaryInput,
  CompactionSummaryResult,
  CompactionSummaryValidationEvidence,
  CompactionSummaryValidationResult,
  CompactionSummaryViolation,
  CompactionSummaryViolationKind,
  HotCacheCompactionContext
}
