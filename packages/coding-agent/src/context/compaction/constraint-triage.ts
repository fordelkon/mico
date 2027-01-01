import type { ChatProviderMessage } from '@mico/ai-providers'
import {
  ATTRIBUTED_PREFIXES,
  isAttributedOrSyntheticUserText,
  unsafeKnowledgeReason
} from '@mico/protocol'
import { IdentifierCorrections } from './identifier-corrections'
import {
  MAX_SINGLE_CONSTRAINT_CHARS,
  PINNED_CONSTRAINTS_SECTION_RE,
  SESSION_CONSTRAINTS_SECTION_RE,
  cleanBoundedBulletLine,
  decodeCheckpointPayload,
  extractCheckpointPayloadText,
  normalizeConstraintKey,
  parsePinnedConstraintsSection,
  parseSessionConstraintsSection
} from './section-parsers'

const MAX_PINNED_CONSTRAINTS = 12
const MAX_PINNED_CONSTRAINT_CHARS = 1_600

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
  readonly skipCheckpointScan?: boolean
}

interface ExtractPinnedConstraintsWithTriageOptions {
  readonly prior?: readonly (string | TypedConstraint)[]
  readonly skipCheckpointScan?: boolean
  readonly corrections?: IdentifierCorrections
}

interface PinnedConstraintTriageResult {
  readonly pinnedConstraints: string[]
  readonly hardConstraints: string[]
}

const KNOWLEDGE_CLASS_PRIORITY = {
  constraint: 5,
  procedural: 4,
  preference: 3,
  belief: 2,
  episodic: 1
} as const satisfies Record<KnowledgeClass, number>

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g

// A superseding value can be a factual statement with no imperative verb.
// Preserve explicitly marked corrections under the same source and size limits.
const USER_CORRECTION_RE = /^(?:correction|更正|纠正|修正)\s*[:：]\s*\S/iu

/**
 * Filters interrogative questions (`?`/`？` or leading question words) so diagnostic
 * questions like "Why can't this return null?" never pollute `<pinned-constraints>`.
 */
const EN_INTERROGATIVE_PREFIX_RE =
  /^(?:why|how|what|when|where|who|which|whose|can\s+(?:we|you|i|this|it)|could\s+(?:we|you|i|this|it)|should\s+(?:we|you|i|this|it)|would\s+(?:we|you|i|this|it)|is\s+(?:there|this|it)|are\s+(?:there|we|these)|do\s+(?:we|you)\s+|does\s+(?:this|it)\s+|did\s+(?:we|you|this|it)\s+|will\s+(?:this|it|we)\s+)\b/i

const CJK_INTERROGATIVE_RE =
  /^(?:为什么|为何|怎么|怎样|能否|可否|可以吗|是否(?:可以|需要|应该))|吗[。?？]?$/

/** @internal */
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

function cleanConstraintLine(raw: string): string {
  return cleanBoundedBulletLine(raw, MAX_SINGLE_CONSTRAINT_CHARS)
}

/** @internal Classifies a single user statement into one of 5 TypeCompact knowledge tiers. */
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
  const skipCheckpointScan = options.skipCheckpointScan === true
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
    const isVerifiedCheckpointMessage =
      !skipCheckpointScan &&
      message.parts.some(
        (part) => part.type === 'text' && decodeCheckpointPayload(part.text) !== null
      )
    for (const part of message.parts) {
      if (part.type !== 'text' || !part.text.trim()) continue
      const trimmedStart = part.text.trimStart()
      // Only verified checkpoint replay messages may supply <pinned-constraints> or <session-constraints>.
      // Check verified checkpoint parts BEFORE `isAttributedOrSyntheticUserText` so checkpoint
      // constraints still carry forward while all other attributed/synthetic blocks are skipped.
      if (trimmedStart.startsWith(ATTRIBUTED_PREFIXES.compactionCheckpoint)) {
        if (!skipCheckpointScan) {
          for (const item of extractPinnedConstraintsFromCheckpointText(part.text)) {
            const entry = classifyPriorConstraint(item)
            addEntry(entry.text, entry.kind)
          }
        }
        continue
      }
      if (
        isVerifiedCheckpointMessage &&
        trimmedStart.startsWith(ATTRIBUTED_PREFIXES.sessionConstraints)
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
 * Single-pass triage returning both checkpoint-pinned rules (`constraint` + `procedural`)
 * and durable hard constraints (`constraint` only) so compaction summarizer and session
 * compactor never rescan messages twice.
 */
function extractPinnedConstraintsWithTriage(
  messages: readonly ChatProviderMessage[],
  options: ExtractPinnedConstraintsWithTriageOptions = {}
): PinnedConstraintTriageResult {
  const typed = collectConstraints(
    messages,
    {
      prior: options.prior,
      classes: ['constraint', 'procedural'],
      skipCheckpointScan: options.skipCheckpointScan
    },
    options.corrections ?? new IdentifierCorrections()
  )
  const pinnedConstraints: string[] = []
  const hardConstraints: string[] = []
  for (const entry of typed) {
    pinnedConstraints.push(entry.text)
    if (entry.kind === 'constraint') {
      hardConstraints.push(entry.text)
    }
  }
  return { pinnedConstraints, hardConstraints }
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
  return extractPinnedConstraintsWithTriage(messages, { prior, corrections }).pinnedConstraints
}

export type {
  ExtractPinnedConstraintsWithTriageOptions,
  ExtractTypedConstraintsOptions,
  KnowledgeClass,
  PinnedConstraintTriageResult,
  TypedConstraint
}
export {
  classifyKnowledgeEntry,
  extractPinnedConstraints,
  extractPinnedConstraintsWithTriage,
  extractTypedConstraints,
  isInterrogativeClause
}
