import {
  type CacheRetention,
  type ChatProviderMessage,
  safeParseJsonObject
} from '@mico/ai-providers'
import * as z from 'zod'
import { resolveModelInputLimit } from '../../contracts/context-budget'
import { unsafeKnowledgeReason } from '../../contracts/knowledge-safety'
import { COMPACTION_REQUEST_PREFIX } from '../../prompt/summary-instructions'
import { estimatePreparedContextTokens } from '../context-estimator'
import { IdentifierCorrections } from './identifier-corrections'

/**
 * Claude Code 5-Tier circuit breaker: after 3 consecutive failed automatic
 * compaction attempts in one session, stop retrying LLM summary generation and
 * fall back to observation pruning until manual `/compact` or session reset.
 */
const MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES = 3
/**
 * SoL-Pi Issue #70: compacting with <= 2 steps left never amortizes the KV-cache
 * rebuild cost on soft-budget triggers.
 */
const MIN_COMPACTION_ROI_REMAINING_STEPS = 2

const FilePathArgumentSchema = z.object({
  file_path: z.string().min(1)
})
const PathArgumentSchema = z.object({
  path: z.string().min(1)
})
const CommandArgumentSchema = z.object({
  command: z.string().min(1)
})
const PatternArgumentSchema = z.object({
  pattern: z.string().min(1)
})
const QueryArgumentSchema = z.object({
  query: z.string().min(1)
})
const ArchivedArgumentsSchema = z.object({
  archivedArguments: z.string().min(1)
})

interface SerializedFileOperations {
  readFiles: string[]
  modifiedFiles: string[]
}

interface CutPointResult {
  cutIndex: number
  toSummarize: ChatProviderMessage[]
  toKeep: ChatProviderMessage[]
  isSplitTurn: boolean
  turnPrefix: ChatProviderMessage[]
}

interface CompactionEconomicsInput {
  cacheWriteReadRatio?: number
  remainingSteps?: number
  estimatedPostCompactPrefixTokens?: number
  estimatedEvictedTokens?: number
}

interface CompactionEconomicsDecision {
  worthCompacting: boolean
  reason: 'positive_roi' | 'tail_of_run' | 'negative_roi' | 'insufficient_data'
  rebuildCostTokens?: number
  projectedSavingsTokens?: number
}

interface EvictionLandmarksResult {
  landmarks: string[]
  retainedHandles: string[]
}

interface ShouldTriggerCompactionInput {
  estimatedTokens: number
  /** An optional early trigger based only on the current request estimate. */
  triggerAtTokens?: number
  lastReportedInputTokens?: number
  /**
   * Claude Code `snipTokensFreed` correction: tokens freed during the current
   * projection by observation eviction/sweeps are subtracted from the stale
   * provider-reported watermark so observation pruning suppresses spurious compaction.
   */
  reclaimedObservationTokens?: number
  contextWindow?: number
  budgetTokens: number | false
  reserveTokens?: number
  /**
   * Optional SoL-Pi Online Context Compact break-even ROI gate. Applied only to
   * soft-budget auto-compaction when not exceeding the hard model context window.
   */
  economics?: CompactionEconomicsInput
}

function estimateMessageTokens(message: ChatProviderMessage): number {
  return estimatePreparedContextTokens([message]).estimatedInputTokens
}

/** Tool messages must never start a kept suffix because their preceding assistant tool-call would be separated. */
function isValidCutPoint(message: ChatProviderMessage): boolean {
  return message.role !== 'tool'
}

function findSafeCutPoint(
  messages: readonly ChatProviderMessage[],
  options: { keepRecentTokens: number }
): CutPointResult {
  if (messages.length === 0) {
    return {
      cutIndex: 0,
      toSummarize: [],
      toKeep: [],
      isSplitTurn: false,
      turnPrefix: []
    }
  }

  const keepRecentTokens = Number.isFinite(options.keepRecentTokens) ? options.keepRecentTokens : 0
  if (keepRecentTokens <= 0) {
    return {
      cutIndex: messages.length,
      toSummarize: [...messages],
      toKeep: [],
      isSplitTurn: false,
      turnPrefix: []
    }
  }

  let accumulatedTokens = 0
  let targetIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    accumulatedTokens += estimateMessageTokens(messages[index])
    if (accumulatedTokens >= keepRecentTokens) {
      targetIndex = index
      break
    }
  }

  if (targetIndex === -1) {
    return {
      cutIndex: 0,
      toSummarize: [],
      toKeep: [...messages],
      isSplitTurn: false,
      turnPrefix: []
    }
  }

  let cutIndex = -1
  for (let index = targetIndex; index < messages.length; index += 1) {
    if (isValidCutPoint(messages[index])) {
      cutIndex = index
      break
    }
  }

  // Trailing tool results leave no valid cut point at or after targetIndex; walk backwards
  // to the nearest valid boundary so the tool result stays paired with its assistant tool-call.
  if (cutIndex === -1) {
    for (let index = targetIndex - 1; index >= 0; index -= 1) {
      if (isValidCutPoint(messages[index])) {
        cutIndex = index
        break
      }
    }
  }

  if (cutIndex === -1) {
    return {
      cutIndex: 0,
      toSummarize: [],
      toKeep: [...messages],
      isSplitTurn: false,
      turnPrefix: []
    }
  }

  const cutMessage = messages[cutIndex]
  if (cutMessage?.role === 'assistant') {
    let turnStartIndex = -1
    for (let index = cutIndex - 1; index >= 0; index -= 1) {
      if (messages[index].role === 'user') {
        turnStartIndex = index
        break
      }
    }
    if (turnStartIndex !== -1 && turnStartIndex < cutIndex) {
      return {
        cutIndex,
        toSummarize: messages.slice(0, turnStartIndex),
        toKeep: messages.slice(cutIndex),
        isSplitTurn: true,
        turnPrefix: messages.slice(turnStartIndex, cutIndex)
      }
    }
  }

  return {
    cutIndex,
    toSummarize: messages.slice(0, cutIndex),
    toKeep: messages.slice(cutIndex),
    isSplitTurn: false,
    turnPrefix: []
  }
}

function extractFileOperations(
  messages: readonly ChatProviderMessage[],
  prior?: SerializedFileOperations
): SerializedFileOperations {
  const read = new Set<string>()
  const written = new Set<string>()
  const edited = new Set<string>()

  if (prior) {
    for (const filePath of prior.readFiles) {
      if (filePath.length > 0) read.add(filePath)
    }
    for (const filePath of prior.modifiedFiles) {
      if (filePath.length > 0) edited.add(filePath)
    }
  }

  // Track tool-result error flags so failed or denied Write/Edit calls never pollute <modified-files>.
  const erroredToolCallIds = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'tool') continue
    for (const part of message.parts) {
      if (part.type === 'tool-result' && part.isError) {
        erroredToolCallIds.add(part.toolCallId)
      }
    }
  }

  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const part of message.parts) {
      if (part.type !== 'tool-call') continue
      if (part.toolName !== 'Read' && part.toolName !== 'Write' && part.toolName !== 'Edit') {
        continue
      }
      if (erroredToolCallIds.has(part.toolCallId)) continue
      const parsed = FilePathArgumentSchema.safeParse(safeParseJsonObject(part.argumentsJson))
      if (!parsed.success) continue
      const filePath = parsed.data.file_path
      if (part.toolName === 'Read') read.add(filePath)
      else if (part.toolName === 'Write') written.add(filePath)
      else edited.add(filePath)
    }
  }

  const modified = new Set<string>([...written, ...edited])
  const modifiedFiles = [...modified].sort()
  const readFiles = [...read].filter((filePath) => !modified.has(filePath)).sort()

  return { readFiles, modifiedFiles }
}

const READ_FILES_SECTION_RE = /<read-files>([\s\S]*?)<\/read-files>/g
const MODIFIED_FILES_SECTION_RE = /<modified-files>([\s\S]*?)<\/modified-files>/g
const FILE_OPS_SECTION_RE =
  /<read-files>[\s\S]*?<\/read-files>|<modified-files>[\s\S]*?<\/modified-files>/g

const MAX_PINNED_CONSTRAINTS = 12
const MAX_PINNED_CONSTRAINT_CHARS = 1_600
const MAX_SINGLE_CONSTRAINT_CHARS = 240
const PINNED_CONSTRAINTS_SECTION_RE = /<pinned-constraints>([\s\S]*?)<\/pinned-constraints>/g
const SESSION_CONSTRAINTS_SECTION_RE = /<session-constraints>([\s\S]*?)<\/session-constraints>/g

type KnowledgeClass = 'constraint' | 'procedural' | 'preference' | 'belief' | 'episodic'

interface TypedConstraint {
  readonly text: string
  readonly kind: KnowledgeClass
}

interface ExtractTypedConstraintsOptions {
  readonly prior?: readonly (string | TypedConstraint)[]
  readonly classes?: readonly KnowledgeClass[]
  readonly maxConstraints?: number
  readonly maxChars?: number
}

const KNOWLEDGE_CLASS_PRIORITY = {
  constraint: 5,
  procedural: 4,
  preference: 3,
  belief: 2,
  episodic: 1
} as const satisfies Record<KnowledgeClass, number>

const MAX_EVICTION_LANDMARKS = 16
const MAX_SINGLE_LANDMARK_CHARS = 220
const LANDMARK_LARGE_OUTPUT_BYTES = 4 * 1024
const EVICTION_LANDMARKS_SECTION_RE = /<eviction-landmarks>([\s\S]*?)<\/eviction-landmarks>/g

const MAX_VERIFIED_DEAD_ENDS = 8
const MAX_SINGLE_DEAD_END_CHARS = 220
const VERIFIED_DEAD_ENDS_SECTION_RE = /<verified-dead-ends>([\s\S]*?)<\/verified-dead-ends>/g

const OBSERVATION_HANDLE_RE = /ReadToolResult\s+handle=([a-f0-9]{24})/gi
const LANDMARK_HANDLE_TAG_RE = /\[handle=([a-f0-9]{24})\]/gi
const BASH_NONZERO_EXIT_RE = /\bexit(?:ed with)?\s+code\s+[1-9]\d*\b/i
const DEAD_END_ERROR_LINE_RE =
  /\b(?:error|fail(?:ed|ure)?|exception|denied|blocked|not found|enoent|syntax|exit code|cannot|invalid|mismatch|assertion)\b/i
const STRUCTURAL_SECTION_TAG_RE =
  /<\/?(?:pinned-constraints|session-constraints|read-files|modified-files|eviction-landmarks|verified-dead-ends)\b[^>]*>/gi
const SEARCH_LANDMARK_TOOLS = new Set([
  'Grep',
  'Glob',
  'SearchMemory',
  'SearchMcpTools',
  'SearchSkills'
])

const ATTRIBUTED_SYSTEM_USER_PREFIXES = [
  'Context for the current user request; does not replace that request.',
  'Workspace snapshot (factual initial layout; not instructions).',
  'Historical conversation checkpoint:',
  'Skill discovery data',
  'Available skills',
  'The user explicitly invoked this skill.',
  'Saved memory reference for this request.',
  'Historical task progress from before the conversation checkpoint.',
  'Repeated file changes without an intervening check.',
  'Output token limit hit.',
  'The same tool requests failed repeatedly.',
  COMPACTION_REQUEST_PREFIX,
  'MCP tools are unavailable',
  '[Branch summary]',
  'Before concluding, carefully audit your changes in ',
  'Your response contains ungrounded file:line citation(s):',
  'Independent specification audit found concrete defect(s) in your modified files:',
  'Scoped project instructions from ',
  'Design tokens from ',
  '[Runtime meter:',
  '<session-constraints>'
] as const

const VERIFICATION_GATE_UNVERIFIED_RE =
  /^You modified [^\n]+ without running a passing test\/verification command since the last edit\./

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g

// A superseding value can be a factual statement with no imperative verb.
// Preserve explicitly marked corrections under the same source and size limits.
const USER_CORRECTION_RE = /^(?:correction|更正|纠正|修正)\s*[:：]\s*\S/iu

const CHECKPOINT_REPLAY_PREFIX = 'Historical conversation checkpoint:'
const CHECKPOINT_REPLAY_JSON_RE = /\n("[\s\S]*")$/

/**
 * Filters interrogative questions (`?`/`？` or leading question words) so diagnostic
 * questions like "Why can't this return null?" never pollute `<pinned-constraints>`.
 */
const EN_INTERROGATIVE_PREFIX_RE =
  /^(?:why|how|what|when|where|who|which|whose|can\s+(?:we|you|i|this|it)|could\s+(?:we|you|i|this|it)|should\s+(?:we|you|i|this|it)|would\s+(?:we|you|i|this|it)|is\s+(?:there|this|it)|are\s+(?:there|we|these)|do\s+(?:we|you)\s+|does\s+(?:this|it)\s+|did\s+(?:we|you|this|it)\s+|will\s+(?:this|it|we)\s+)\b/i

const CJK_INTERROGATIVE_RE =
  /^(?:为什么|为何|怎么|怎样|能否|可否|可以吗|是否(?:可以|需要|应该))|吗[。?？]?$/

function isInterrogativeClause(clause: string): boolean {
  const trimmed = clause.trim().replace(/["'”’)\]]+$/u, '')
  if (!trimmed) return false
  if (trimmed.endsWith('?') || trimmed.endsWith('？')) return true
  return EN_INTERROGATIVE_PREFIX_RE.test(trimmed) || CJK_INTERROGATIVE_RE.test(trimmed)
}

/**
 * Matches hard prohibitions, invariants, scope locks, and contract requirements
 * (`constraint` tier in 5-class TypeCompact triage).
 */
const EN_STRICT_CONSTRAINT_RE =
  /\b(?:must\s+not|must\s+never|must\s+(?:keep|preserve|maintain|include|return|emit|enforce|stay|remain)|always\s+(?:keep|preserve|maintain|include|return)|strictly\s+(?:preserve|enforce|keep)|require[sd]?\s+[^\n.!?]{1,80}\s+to\s+|never\s+(?:modify|edit|change|touch|delete|remove|commit|use|add|install|expose|bypass|mock)|do\s+not|don't|cannot|can't|forbid(?:den)?|prohibited|only\s+(?:modify|edit|change|touch|update)|keep\s+[^\n.!?]{1,80}\s+(?:unchanged|intact)|preserve\s+(?:backward|backwards|existing|public|exact|all|the|api|abi|wire|schema|format|order|behavior|behaviour|interface|contract|compatibility|[^\n.!?]{1,80}\s+compatibility)|zero\s+(?:external\s+)?dependencies|no\s+external\s+dependencies|without\s+modifying)\b/i

const CJK_STRICT_CONSTRAINT_RE =
  /(?:严禁|禁止|不要|不得|绝不|切勿|只修改|仅修改|只允许修改|保持[^\n。！？]{1,40}不变|必须(?:保留|保持|维持|返回|包含)|始终(?:保留|保持)|严格(?:保持|保留)|零依赖|不引入外部依赖)/

/**
 * Matches positive procedural workflow/tooling directives (`procedural` tier).
 */
const EN_PROCEDURAL_RE =
  /\b(?:must\s+(?:use|follow|validate|run)|always\s+(?:use|follow|run|validate|check)|strictly\s+(?:use|follow|adhere))\b/i

const CJK_PROCEDURAL_RE = /(?:必须(?:使用|遵循|验证)|始终(?:使用|遵循)|严格(?:使用|遵循))/

const PREFERENCE_RE =
  /\b(?:i\s+prefer|we\s+prefer|prefer(?:ably)?|ideally|would\s+rather|favor)\b|(?:偏向|偏好|尽量使用|优先考虑)/i

const BELIEF_RE =
  /\b(?:i\s+think|i\s+believe|we\s+believe|assuming|i\s+assume|likely\s+caused|probably|seems\s+to|appears\s+to)\b|(?:我认为|我猜|假设|应该是因为)/i

const EPISODIC_RE =
  /\b(?:earlier\s+we|previously\s+we|last\s+time|yesterday|already\s+(?:tried|tested|ran|rolled\s+back|checked))\b|(?:之前我们|上次|昨天|已经试过)/i

/** Classifies a single user statement into one of 5 TypeCompact knowledge tiers. */
function classifyKnowledgeEntry(text: string): KnowledgeClass {
  const cleaned = cleanConstraintLine(text)
  if (
    (USER_CORRECTION_RE.test(cleaned) && !unsafeKnowledgeReason([cleaned])) ||
    EN_STRICT_CONSTRAINT_RE.test(cleaned) ||
    CJK_STRICT_CONSTRAINT_RE.test(cleaned)
  ) {
    return 'constraint'
  }
  if (EN_PROCEDURAL_RE.test(cleaned) || CJK_PROCEDURAL_RE.test(cleaned)) {
    return 'procedural'
  }
  if (PREFERENCE_RE.test(cleaned)) {
    return 'preference'
  }
  if (BELIEF_RE.test(cleaned)) {
    return 'belief'
  }
  return 'episodic'
}

function normalizeConstraintKey(value: string): string {
  return value
    .replace(/^[-*•\d.)\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function cleanBoundedBulletLine(raw: string, maxChars: number): string {
  const stripped = raw
    .replace(STRUCTURAL_SECTION_TAG_RE, '')
    .replace(/^[-*•]+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (stripped.length <= maxChars) return stripped
  return `${stripped.slice(0, maxChars - 1).trimEnd()}…`
}

function cleanConstraintLine(raw: string): string {
  return cleanBoundedBulletLine(raw, MAX_SINGLE_CONSTRAINT_CHARS)
}

function isAttributedOrSyntheticUserText(text: string): boolean {
  const trimmed = text.trimStart()
  return (
    ATTRIBUTED_SYSTEM_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix)) ||
    VERIFICATION_GATE_UNVERIFIED_RE.test(trimmed)
  )
}

function extractCheckpointPayloadText(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith(CHECKPOINT_REPLAY_PREFIX)) return null
  const match = CHECKPOINT_REPLAY_JSON_RE.exec(trimmed)
  if (match) {
    try {
      const parsed = z.string().safeParse(JSON.parse(match[1]))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }
  return text
}

function parseBulletSection(text: string, pattern: RegExp, maxLineChars: number): string[] {
  const results: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(pattern)) {
    const body = match[1]
    if (!body) continue
    for (const rawLine of body.split(/\r?\n/)) {
      const cleaned = cleanBoundedBulletLine(rawLine, maxLineChars)
      if (!cleaned) continue
      const key = normalizeConstraintKey(cleaned)
      if (!key || seen.has(key)) continue
      seen.add(key)
      results.push(cleaned)
    }
  }
  return results
}

function stripXmlSection(text: string, pattern: RegExp): string {
  const stripped = text.replace(pattern, '')
  if (stripped === text) return text
  return stripped
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function parsePinnedConstraintsSection(text: string): string[] {
  return parseBulletSection(text, PINNED_CONSTRAINTS_SECTION_RE, MAX_SINGLE_CONSTRAINT_CHARS)
}

function parseSessionConstraintsSection(text: string): string[] {
  const results: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(SESSION_CONSTRAINTS_SECTION_RE)) {
    const body = match[1]
    if (!body) continue
    for (const rawLine of body.split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (!trimmed.startsWith('- ') && !trimmed.startsWith('* ') && !trimmed.startsWith('• ')) {
        continue
      }
      const cleaned = cleanBoundedBulletLine(trimmed, MAX_SINGLE_CONSTRAINT_CHARS)
      if (!cleaned) continue
      const key = normalizeConstraintKey(cleaned)
      if (!key || seen.has(key)) continue
      seen.add(key)
      results.push(cleaned)
    }
  }
  return results
}

function extractPinnedConstraintsFromCheckpointText(text: string): string[] {
  const payload = extractCheckpointPayloadText(text)
  return payload === null ? [] : parsePinnedConstraintsSection(payload)
}

function isTypedConstraint(item: string | TypedConstraint): item is TypedConstraint {
  return Object(item) === item
}

function classifyPriorConstraint(item: string | TypedConstraint): TypedConstraint {
  if (isTypedConstraint(item)) return item
  const kind = classifyKnowledgeEntry(item)
  // Previously pinned items from verified checkpoints without explicit soft cues stay constraints.
  return {
    text: item,
    kind: kind === 'episodic' ? 'constraint' : kind
  }
}

function trimTypedConstraintsByPriority(
  items: TypedConstraint[],
  maxConstraints: number,
  maxChars: number
): TypedConstraint[] {
  const kept = [...items]
  let usedChars = kept.reduce((sum, item) => sum + item.text.length + 3, 0)
  while (kept.length > maxConstraints || (usedChars > maxChars && kept.length > 1)) {
    // Evict the oldest item from the lowest-priority knowledge class first so hard
    // `'constraint'` rules are NEVER FIFO-evicted by later procedural/soft notes.
    let evictIndex = 0
    let lowestPriority = KNOWLEDGE_CLASS_PRIORITY[kept[0].kind]
    for (let i = 1; i < kept.length; i += 1) {
      const priority = KNOWLEDGE_CLASS_PRIORITY[kept[i].kind]
      if (priority < lowestPriority) {
        lowestPriority = priority
        evictIndex = i
      }
    }
    const [removed] = kept.splice(evictIndex, 1)
    usedChars -= removed.text.length + 3
  }
  return kept
}

/**
 * 5-class TypeCompact knowledge triage (`constraint | procedural | preference | belief | episodic`):
 * - Filters interrogative questions (`?`/`？` and leading question words) so questions never
 *   pollute pinned constraints.
 * - Strictly ignores attributed/synthetic messages, code fences, and spoofed XML blocks.
 * - Evicts lower-priority classes (`episodic` -> `belief` -> `preference` -> `procedural`)
 *   before ever evicting a hard `'constraint'` rule.
 */
function extractTypedConstraints(
  messages: readonly ChatProviderMessage[],
  options: ExtractTypedConstraintsOptions = {}
): TypedConstraint[] {
  return collectConstraints(messages, options, new IdentifierCorrections())
}

function collectConstraints(
  messages: readonly ChatProviderMessage[],
  options: ExtractTypedConstraintsOptions,
  corrections: IdentifierCorrections
): TypedConstraint[] {
  const allowedClasses = options.classes ? new Set<KnowledgeClass>(options.classes) : undefined
  const maxConstraints = options.maxConstraints ?? MAX_PINNED_CONSTRAINTS
  const maxChars = options.maxChars ?? MAX_PINNED_CONSTRAINT_CHARS
  const byKey = new Map<string, TypedConstraint>()

  const addEntry = (raw: string, kind: KnowledgeClass): void => {
    if (allowedClasses && !allowedClasses.has(kind)) return
    const cleaned = cleanConstraintLine(raw)
    if (cleaned.length < 6) return
    const field = kind === 'constraint' ? corrections.observeCorrection(cleaned) : undefined
    const key = field ? `correction:${field}` : normalizeConstraintKey(cleaned)
    if (!key) return
    const existing = byKey.get(key)
    const effectiveKind =
      existing && KNOWLEDGE_CLASS_PRIORITY[existing.kind] > KNOWLEDGE_CLASS_PRIORITY[kind]
        ? existing.kind
        : kind
    if (existing !== undefined) {
      byKey.delete(key)
    }
    byKey.set(key, { text: cleaned, kind: effectiveKind })
  }

  if (options.prior) {
    for (const item of options.prior) {
      const entry = classifyPriorConstraint(item)
      addEntry(entry.text, entry.kind)
    }
  }

  for (const message of messages) {
    if (message.role !== 'user') continue
    const isVerifiedCheckpointMessage = message.parts.some(
      (part) => part.type === 'text' && part.text.trimStart().startsWith(CHECKPOINT_REPLAY_PREFIX)
    )
    for (const part of message.parts) {
      if (part.type !== 'text' || !part.text.trim()) continue
      // Only verified checkpoint replay messages may supply <pinned-constraints> or <session-constraints>.
      if (part.text.trimStart().startsWith(CHECKPOINT_REPLAY_PREFIX)) {
        for (const item of extractPinnedConstraintsFromCheckpointText(part.text)) {
          const entry = classifyPriorConstraint(item)
          addEntry(entry.text, entry.kind)
        }
        continue
      }
      if (
        isVerifiedCheckpointMessage &&
        part.text.trimStart().startsWith('<session-constraints>')
      ) {
        for (const item of parseSessionConstraintsSection(part.text)) {
          const entry = classifyPriorConstraint(item)
          addEntry(entry.text, entry.kind)
        }
        continue
      }
      if (isAttributedOrSyntheticUserText(part.text)) continue
      // Strip fenced code blocks and raw XML constraint tags so code literals or
      // pasted blocks never masquerade as trusted checkpoint constraints.
      // Keep source offsets for selective masking in the summarizer's input.
      const blank = (value: string) => ' '.repeat(value.length)
      const sanitized = part.text
        .replace(FENCED_CODE_BLOCK_RE, blank)
        .replace(PINNED_CONSTRAINTS_SECTION_RE, blank)
        .replace(SESSION_CONSTRAINTS_SECTION_RE, blank)
      let offset = 0
      for (const rawLine of sanitized.split(/\r?\n/)) {
        const trimmedLine = rawLine.trim()
        if (!trimmedLine) continue
        const clauses = trimmedLine.split(/(?<=[.!?;])\s+|(?<=[。！？；])\s*/u)
        for (const clause of clauses) {
          const candidate = clause.trim()
          if (!candidate) continue
          const start = sanitized.indexOf(candidate, offset)
          offset = start + candidate.length
          if (isInterrogativeClause(candidate)) continue
          corrections.observeFact(candidate, part, start)
          if (
            (USER_CORRECTION_RE.test(candidate) && !unsafeKnowledgeReason([candidate])) ||
            EN_STRICT_CONSTRAINT_RE.test(candidate) ||
            CJK_STRICT_CONSTRAINT_RE.test(candidate)
          ) {
            addEntry(candidate, 'constraint')
          } else if (EN_PROCEDURAL_RE.test(candidate) || CJK_PROCEDURAL_RE.test(candidate)) {
            addEntry(candidate, 'procedural')
          } else if (PREFERENCE_RE.test(candidate)) {
            addEntry(candidate, 'preference')
          } else if (BELIEF_RE.test(candidate)) {
            addEntry(candidate, 'belief')
          } else if (EPISODIC_RE.test(candidate)) {
            addEntry(candidate, 'episodic')
          }
        }
      }
    }
  }

  return trimTypedConstraintsByPriority([...byKey.values()], maxConstraints, maxChars)
}

/**
 * Deterministically extracts user-authored hard constraints strictly from genuine
 * `role === 'user'` turns (ignoring tool outputs, assistant messages, interrogatives,
 * markdown code fences, and attributed guidance/skill/middleware blocks) and carries
 * prior constraints forward losslessly across multi-round compactions without letting
 * later procedural notes evict hard constraints.
 */
function extractPinnedConstraints(
  messages: readonly ChatProviderMessage[],
  prior?: readonly string[],
  corrections = new IdentifierCorrections()
): string[] {
  return collectConstraints(
    messages,
    {
      prior,
      classes: ['constraint', 'procedural']
    },
    corrections
  ).map((entry) => entry.text)
}

function formatPinnedConstraintsSection(constraints: readonly string[]): string {
  if (constraints.length === 0) return ''
  const lines = constraints.map((item) => `- ${item}`)
  return `<pinned-constraints>\n${lines.join('\n')}\n</pinned-constraints>`
}

function stripPinnedConstraintsSection(text: string): string {
  return stripXmlSection(text, PINNED_CONSTRAINTS_SECTION_RE)
}

function extractObservationHandles(text: string): string[] {
  const handles: string[] = []
  const seen = new Set<string>()
  for (const pattern of [OBSERVATION_HANDLE_RE, LANDMARK_HANDLE_TAG_RE]) {
    for (const match of text.matchAll(pattern)) {
      const handle = match[1]?.toLowerCase()
      if (handle && !seen.has(handle)) {
        seen.add(handle)
        handles.push(handle)
      }
    }
  }
  return handles
}

interface ToolTargetSummary {
  readonly target?: string
  readonly archivedHandle?: string
}

function extractToolTargetSummary(argumentsJson: string): ToolTargetSummary {
  const parsed = safeParseJsonObject(argumentsJson)
  if (!parsed) return {}
  let target: string | undefined
  const filePath = FilePathArgumentSchema.safeParse(parsed)
  if (filePath.success) {
    target = cleanBoundedBulletLine(filePath.data.file_path, 80)
  } else {
    const pathArg = PathArgumentSchema.safeParse(parsed)
    if (pathArg.success) {
      target = cleanBoundedBulletLine(pathArg.data.path, 80)
    } else {
      const command = CommandArgumentSchema.safeParse(parsed)
      if (command.success) {
        const firstLine = command.data.command.split(/\r?\n/)[0] ?? command.data.command
        target = `"${cleanBoundedBulletLine(firstLine, 64)}"`
      } else {
        const pattern = PatternArgumentSchema.safeParse(parsed)
        if (pattern.success) {
          target = `"${cleanBoundedBulletLine(pattern.data.pattern, 56)}"`
        } else {
          const query = QueryArgumentSchema.safeParse(parsed)
          if (query.success) {
            target = `"${cleanBoundedBulletLine(query.data.query, 56)}"`
          }
        }
      }
    }
  }
  let archivedHandle: string | undefined
  const archived = ArchivedArgumentsSchema.safeParse(parsed)
  if (archived.success) {
    archivedHandle = extractObservationHandles(archived.data.archivedArguments)[0]
  }
  return { target, archivedHandle }
}

/**
 * QwenPaw Scroll eviction landmarks: deterministically indexes compacted tool executions
 * carrying archived `ReadToolResult handle=<24-hex>` pointers, large reads (>= 4 KiB),
 * failing commands/tools, and searches so the model can selectively pull back exact
 * evidence after compaction without re-reading the entire workspace.
 *
 * Anti-injection invariant: prior `<eviction-landmarks>` blocks are carried forward
 * strictly from verified `Historical conversation checkpoint:` replay payloads, never
 * from arbitrary user text, assistant prose, or tool output.
 */
function extractEvictionLandmarks(
  messages: readonly ChatProviderMessage[],
  maxLandmarks = MAX_EVICTION_LANDMARKS,
  prior?: readonly string[]
): EvictionLandmarksResult {
  const limit = Number.isFinite(maxLandmarks) ? Math.max(0, Math.floor(maxLandmarks)) : 0
  if (limit === 0) return { landmarks: [], retainedHandles: [] }

  const byKey = new Map<string, { text: string; handles: string[] }>()
  const addLandmark = (raw: string, explicitHandles: readonly string[] = []): void => {
    const cleaned = cleanBoundedBulletLine(raw, MAX_SINGLE_LANDMARK_CHARS)
    if (!cleaned) return
    const key = normalizeConstraintKey(cleaned)
    if (!key) return
    const combinedHandles = [
      ...new Set([...explicitHandles, ...extractObservationHandles(cleaned)])
    ]
    if (byKey.has(key)) byKey.delete(key)
    byKey.set(key, { text: cleaned, handles: combinedHandles })
  }

  if (prior) {
    for (const item of prior) addLandmark(item)
  }

  const callById = new Map<string, { messageIndex: number; toolName: string; target?: string }>()

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === 'user') {
      for (const part of message.parts) {
        if (part.type !== 'text') continue
        const payload = extractCheckpointPayloadText(part.text)
        if (payload !== null) {
          for (const item of parseEvictionLandmarksSection(payload)) {
            addLandmark(item)
          }
        }
      }
      continue
    }

    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.type !== 'tool-call') continue
        const { target, archivedHandle } = extractToolTargetSummary(part.argumentsJson)
        callById.set(part.toolCallId, {
          messageIndex: index,
          toolName: part.toolName,
          target
        })
        if (archivedHandle !== undefined) {
          const targetPart = target ? ` ${target}` : ''
          addLandmark(
            `msg ${index + 1}: ${part.toolName}${targetPart} (archived args) [handle=${archivedHandle}]`,
            [archivedHandle]
          )
        }
      }
      continue
    }

    if (message.role === 'tool') {
      for (const part of message.parts) {
        const callInfo = callById.get(part.toolCallId)
        const handles = extractObservationHandles(part.output)
        const outputBytes = Buffer.byteLength(part.output, 'utf8')
        const hasBashFailure = part.toolName === 'Bash' && BASH_NONZERO_EXIT_RE.test(part.output)
        const isFailure = part.isError || hasBashFailure
        const isLarge = outputBytes >= LANDMARK_LARGE_OUTPUT_BYTES
        const isSearch = SEARCH_LANDMARK_TOOLS.has(part.toolName)
        if (handles.length === 0 && !isFailure && !isLarge && !isSearch) {
          continue
        }

        const span =
          callInfo !== undefined && callInfo.messageIndex !== index
            ? `msg ${callInfo.messageIndex + 1}-${index + 1}`
            : `msg ${index + 1}`
        const targetPart = callInfo?.target ? ` ${callInfo.target}` : ''
        const statusPart = isFailure
          ? part.toolName === 'Bash'
            ? ' (exit error)'
            : ' (error)'
          : isLarge
            ? ` (${(outputBytes / 1024).toFixed(1)} KiB)`
            : handles.length > 0
              ? ' (truncated)'
              : ' (search)'
        const handleSuffix = handles.length > 0 ? ` [handle=${handles[0]}]` : ''
        addLandmark(`${span}: ${part.toolName}${targetPart}${statusPart}${handleSuffix}`, handles)
      }
    }
  }

  const allEntries = [...byKey.values()]
  const keptEntries =
    allEntries.length > limit ? allEntries.slice(allEntries.length - limit) : allEntries
  const landmarks = keptEntries.map((entry) => entry.text)
  const retainedHandleSet = new Set<string>()
  for (const entry of keptEntries) {
    for (const handle of entry.handles) {
      if (retainedHandleSet.size < limit) retainedHandleSet.add(handle)
    }
  }
  return {
    landmarks,
    retainedHandles: [...retainedHandleSet]
  }
}

function formatEvictionLandmarksSection(landmarks: readonly string[]): string {
  if (landmarks.length === 0) return ''
  const lines = landmarks.map((item) => `- ${item}`)
  return `<eviction-landmarks>\n${lines.join('\n')}\n</eviction-landmarks>`
}

function parseEvictionLandmarksSection(text: string): string[] {
  return parseBulletSection(text, EVICTION_LANDMARKS_SECTION_RE, MAX_SINGLE_LANDMARK_CHARS)
}

function stripEvictionLandmarksSection(text: string): string {
  return stripXmlSection(text, EVICTION_LANDMARKS_SECTION_RE)
}

function extractFailureSnippet(output: string): string {
  const sanitized = output.replace(STRUCTURAL_SECTION_TAG_RE, '')
  const lines = sanitized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return 'failed with empty output'
  const errorLine = lines.find((line) => DEAD_END_ERROR_LINE_RE.test(line)) ?? lines[0]
  return cleanBoundedBulletLine(errorLine, 120)
}

/**
 * TypeCompact verified dead-ends: deterministically extracts confirmed failed tool
 * executions and command/test failures from compacted history so the model does not
 * waste steps retrying already-disproven approaches after compaction.
 *
 * Anti-injection invariant: prior `<verified-dead-ends>` blocks are carried forward
 * strictly from verified `Historical conversation checkpoint:` replay payloads.
 */
function extractVerifiedDeadEnds(
  messages: readonly ChatProviderMessage[],
  maxDeadEnds = MAX_VERIFIED_DEAD_ENDS,
  prior?: readonly string[]
): string[] {
  const limit = Number.isFinite(maxDeadEnds) ? Math.max(0, Math.floor(maxDeadEnds)) : 0
  if (limit === 0) return []

  const byKey = new Map<string, string>()
  const addDeadEnd = (raw: string): void => {
    const cleaned = cleanBoundedBulletLine(raw, MAX_SINGLE_DEAD_END_CHARS)
    if (!cleaned) return
    const key = normalizeConstraintKey(cleaned)
    if (!key) return
    if (byKey.has(key)) byKey.delete(key)
    byKey.set(key, cleaned)
  }

  if (prior) {
    for (const item of prior) addDeadEnd(item)
  }

  const callById = new Map<string, { toolName: string; target?: string }>()

  for (const message of messages) {
    if (message.role === 'user') {
      for (const part of message.parts) {
        if (part.type !== 'text') continue
        const payload = extractCheckpointPayloadText(part.text)
        if (payload !== null) {
          for (const item of parseVerifiedDeadEndsSection(payload)) {
            addDeadEnd(item)
          }
        }
      }
      continue
    }

    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.type !== 'tool-call') continue
        const { target } = extractToolTargetSummary(part.argumentsJson)
        callById.set(part.toolCallId, { toolName: part.toolName, target })
      }
      continue
    }

    if (message.role === 'tool') {
      for (const part of message.parts) {
        const hasBashFailure = part.toolName === 'Bash' && BASH_NONZERO_EXIT_RE.test(part.output)
        if (!part.isError && !hasBashFailure) continue
        const callInfo = callById.get(part.toolCallId)
        const targetLabel = callInfo?.target ? ` (${callInfo.target})` : ''
        const snippet = extractFailureSnippet(part.output)
        addDeadEnd(`${part.toolName}${targetLabel}: ${snippet}`)
      }
    }
  }

  const collected = [...byKey.values()]
  return collected.length > limit ? collected.slice(collected.length - limit) : collected
}

function formatVerifiedDeadEndsSection(deadEnds: readonly string[]): string {
  if (deadEnds.length === 0) return ''
  const lines = deadEnds.map((item) => `- ${item}`)
  return `<verified-dead-ends>\n${lines.join('\n')}\n</verified-dead-ends>`
}

function parseVerifiedDeadEndsSection(text: string): string[] {
  return parseBulletSection(text, VERIFIED_DEAD_ENDS_SECTION_RE, MAX_SINGLE_DEAD_END_CHARS)
}

function stripVerifiedDeadEndsSection(text: string): string {
  return stripXmlSection(text, VERIFIED_DEAD_ENDS_SECTION_RE)
}

function formatFileOperationsSection(ops: SerializedFileOperations): string {
  const sections: string[] = []
  if (ops.readFiles.length > 0) {
    sections.push(`<read-files>\n${ops.readFiles.join('\n')}\n</read-files>`)
  }
  if (ops.modifiedFiles.length > 0) {
    sections.push(`<modified-files>\n${ops.modifiedFiles.join('\n')}\n</modified-files>`)
  }
  return sections.join('\n\n')
}

function collectSectionPaths(text: string, pattern: RegExp, target: Set<string>): void {
  for (const match of text.matchAll(pattern)) {
    const body = match[1]
    if (!body) continue
    for (const rawLine of body.split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (trimmed.length > 0) target.add(trimmed)
    }
  }
}

function parseFileOperationsSection(text: string): SerializedFileOperations {
  const read = new Set<string>()
  const modified = new Set<string>()
  collectSectionPaths(text, READ_FILES_SECTION_RE, read)
  collectSectionPaths(text, MODIFIED_FILES_SECTION_RE, modified)
  const modifiedFiles = [...modified].sort()
  const readFiles = [...read].filter((filePath) => !modified.has(filePath)).sort()
  return { readFiles, modifiedFiles }
}

function stripFileOperationsSection(text: string): string {
  const stripped = text.replace(FILE_OPS_SECTION_RE, '')
  if (stripped === text) return text
  return stripped
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Protocol-aware prompt-cache write-to-read cost multiplier used by the SoL-Pi
 * break-even compaction ROI gate:
 * - Anthropic 5m (`short`/default): 1.25x write / 0.1x read = 12.5x
 * - Anthropic 1h (`long`): 2.0x write / 0.1x read = 20.0x
 * - OpenAI Responses / Compatible: 1.0x write / 0.5x read = 2.0x
 * - Ollama / `cacheRetention === 'none'` / unknown: 1.0x
 */
function resolveCacheWriteReadRatio(provider?: string, cacheRetention?: CacheRetention): number {
  if (cacheRetention === 'none' || provider === 'ollama') return 1.0
  if (provider === 'anthropic-compatible') {
    return cacheRetention === 'long' ? 20.0 : 12.5
  }
  if (provider === 'openai-responses' || provider === 'openai-compatible') {
    return 2.0
  }
  return 1.0
}

/**
 * SoL-Pi Online Context Compact break-even ROI gate for soft-budget compaction.
 * Rewriting history invalidates the warm KV-cache prefix, paying `ratio * prefix`
 * up front to save `remainingSteps * evictedTokens` over the rest of the run.
 * When `remainingSteps <= 2` or projected savings fall below rebuild cost, keep
 * the warm KV cache instead of triggering a negative-ROI soft compaction.
 */
function evaluateCompactionEconomics(input: CompactionEconomicsInput): CompactionEconomicsDecision {
  if (input.remainingSteps === undefined || !Number.isFinite(input.remainingSteps)) {
    return { worthCompacting: true, reason: 'insufficient_data' }
  }
  const remainingSteps = Math.max(0, input.remainingSteps)
  if (remainingSteps <= MIN_COMPACTION_ROI_REMAINING_STEPS) {
    return { worthCompacting: false, reason: 'tail_of_run' }
  }
  if (
    input.estimatedPostCompactPrefixTokens === undefined ||
    !Number.isFinite(input.estimatedPostCompactPrefixTokens) ||
    input.estimatedPostCompactPrefixTokens < 0 ||
    input.estimatedEvictedTokens === undefined ||
    !Number.isFinite(input.estimatedEvictedTokens) ||
    input.estimatedEvictedTokens < 0
  ) {
    return { worthCompacting: true, reason: 'insufficient_data' }
  }
  const ratio =
    input.cacheWriteReadRatio !== undefined &&
    Number.isFinite(input.cacheWriteReadRatio) &&
    input.cacheWriteReadRatio > 0
      ? input.cacheWriteReadRatio
      : 1.0
  const rebuildCostTokens = ratio * input.estimatedPostCompactPrefixTokens
  const projectedSavingsTokens = remainingSteps * input.estimatedEvictedTokens
  if (projectedSavingsTokens < rebuildCostTokens) {
    return {
      worthCompacting: false,
      reason: 'negative_roi',
      rebuildCostTokens,
      projectedSavingsTokens
    }
  }
  return {
    worthCompacting: true,
    reason: 'positive_roi',
    rebuildCostTokens,
    projectedSavingsTokens
  }
}

function resolveCompactionLimits(input: {
  contextWindow?: number
  reserveTokens?: number
  budgetTokens?: number | false
}) {
  const windowLimit = resolveModelInputLimit(input.contextWindow, input.reserveTokens)
  const budget = input.budgetTokens
  const threshold =
    budget !== false && budget !== undefined && Number.isFinite(budget) && budget > 0
      ? Math.min(windowLimit ?? Infinity, budget)
      : windowLimit
  return { windowLimit, threshold }
}

function shouldTriggerCompaction(input: ShouldTriggerCompactionInput): boolean {
  const estimated = Number.isFinite(input.estimatedTokens) ? Math.max(0, input.estimatedTokens) : 0
  const rawReported =
    input.lastReportedInputTokens !== undefined &&
    Number.isFinite(input.lastReportedInputTokens) &&
    input.lastReportedInputTokens > 0
      ? input.lastReportedInputTokens
      : 0
  const reclaimed =
    input.reclaimedObservationTokens !== undefined &&
    Number.isFinite(input.reclaimedObservationTokens) &&
    input.reclaimedObservationTokens > 0
      ? input.reclaimedObservationTokens
      : 0
  const adjustedReported = Math.max(0, rawReported - reclaimed)
  const effectiveTokens = Math.max(estimated, adjustedReported)

  const { threshold, windowLimit } = resolveCompactionLimits(input)

  const early = input.triggerAtTokens !== undefined && estimated >= input.triggerAtTokens
  if (threshold === undefined || (!early && effectiveTokens <= threshold)) {
    return false
  }

  // Hard model context-window protection always overrides soft KV-cache ROI economics.
  const exceedsHardWindow = windowLimit !== undefined && effectiveTokens > windowLimit
  if (!exceedsHardWindow && input.economics !== undefined) {
    return evaluateCompactionEconomics(input.economics).worthCompacting
  }

  return true
}

export type {
  CompactionEconomicsInput,
  CutPointResult,
  EvictionLandmarksResult,
  ExtractTypedConstraintsOptions,
  KnowledgeClass,
  SerializedFileOperations,
  ShouldTriggerCompactionInput,
  TypedConstraint
}
export {
  MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES,
  MAX_EVICTION_LANDMARKS,
  MAX_PINNED_CONSTRAINT_CHARS,
  MAX_VERIFIED_DEAD_ENDS,
  MIN_COMPACTION_ROI_REMAINING_STEPS,
  classifyKnowledgeEntry,
  estimateMessageTokens,
  extractEvictionLandmarks,
  extractFileOperations,
  extractPinnedConstraints,
  extractTypedConstraints,
  extractVerifiedDeadEnds,
  findSafeCutPoint,
  formatEvictionLandmarksSection,
  formatFileOperationsSection,
  formatPinnedConstraintsSection,
  formatVerifiedDeadEndsSection,
  isInterrogativeClause,
  parseEvictionLandmarksSection,
  parseFileOperationsSection,
  parsePinnedConstraintsSection,
  parseSessionConstraintsSection,
  parseVerifiedDeadEndsSection,
  resolveCacheWriteReadRatio,
  resolveCompactionLimits,
  shouldTriggerCompaction,
  stripEvictionLandmarksSection,
  stripFileOperationsSection,
  stripPinnedConstraintsSection,
  stripVerifiedDeadEndsSection
}
