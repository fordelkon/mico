import type { ChatProviderMessage } from '@mico/ai-providers'
import { ATTRIBUTED_PREFIXES, type ChatDocumentPart, type ChatMessage } from '@mico/protocol'
import {
  MAX_SINGLE_CONSTRAINT_CHARS,
  cleanBulletLine,
  encodeCheckpointSummaryPart,
  formatCheckpointFactsBlock,
  formatSessionConstraintsBlock,
  normalizeConstraintKey,
  parseCheckpointFactsSection,
  parsePinnedConstraintsSection,
  parseSessionConstraintsSection
} from '../compaction/section-parsers'

/**
 * The `<document name="…">` wire protocol every attached document follows when
 * it crosses into provider context. Document names are XML-attribute escaped so
 * a name can never terminate the tag or inject attributes; the body stays
 * verbatim because it is element text. Live turns, replayed turns, and title
 * generation must all serialize a document through this one function.
 */
function formatDocument(part: ChatDocumentPart): string {
  const name = part.name
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
  return `<document name="${name}">\n${part.text}\n</document>`
}

/**
 * Provider context for a persisted turn replayed into a later request. Narrows
 * to text and documents because persisted reasoning may lack the provider
 * metadata that replaying thinking blocks requires; agent-step replay owns that
 * contract separately (see journal/transcript.ts).
 */
function toProviderReplayContext(message: ChatMessage): ChatProviderMessage {
  return {
    role: message.role,
    parts: message.parts.flatMap((part) => {
      if (part.type === 'text') return [{ type: 'text' as const, text: part.text }]
      if (part.type === 'document') return [{ type: 'text' as const, text: formatDocument(part) }]
      return []
    })
  }
}

/**
 * Attributes a stored checkpoint without changing its durable text or granting new authority.
 *
 * Governance Decay quarantine (`arXiv:2606.22528`): active user constraints (supplied via
 * `pinnedConstraints` or parsed from `<pinned-constraints>` inside `summary`) and verified
 * active user facts (supplied via `checkpointFacts` or parsed from `<checkpoint-facts>`)
 * are emitted in dedicated plain unescaped blocks outside the JSON-encoded historical wrapper
 * so models retain authoritative rules and facts cleanly while preserving non-permission boundaries.
 */
function toProviderCheckpointContext(
  summary: string,
  pinnedConstraints?: readonly string[],
  checkpointFacts?: readonly string[]
): ChatProviderMessage {
  const parts: Array<{ type: 'text'; text: string }> = [
    {
      type: 'text',
      text: encodeCheckpointSummaryPart(summary)
    }
  ]

  const constraintEntries =
    pinnedConstraints !== undefined ? pinnedConstraints : parsePinnedConstraintsSection(summary)
  const constraintsBlock = formatSessionConstraintsBlock(constraintEntries, {
    includePreamble: true
  })
  if (constraintsBlock) {
    parts.push({ type: 'text', text: constraintsBlock })
  }

  const factEntries =
    checkpointFacts !== undefined ? checkpointFacts : parseCheckpointFactsSection(summary)
  const factsBlock = formatCheckpointFactsBlock(factEntries, { includePreamble: true })
  if (factsBlock) {
    parts.push({ type: 'text', text: factsBlock })
  }

  return {
    role: 'user',
    parts
  }
}

/** Plain-text projection of a message used as the source for title generation. */
function getMessageText(message: ChatMessage): string {
  return message.parts
    .filter((part) => part.type === 'text' || part.type === 'document')
    .map((part) => (part.type === 'document' ? formatDocument(part) : part.text))
    .join('\n')
    .trim()
}

/** Concatenates plain text parts from provider message parts in order. */
function joinTextParts(parts: readonly ChatProviderMessage['parts'][number][]): string {
  let text = ''
  for (const part of parts) {
    if (part.type === 'text') text += part.text
  }
  return text
}

interface CachedDeduplicatedCheckpoint {
  readonly coveredConstraints: readonly string[]
  readonly result: ChatProviderMessage
}

const deduplicatedCheckpointCache = new WeakMap<ChatProviderMessage, CachedDeduplicatedCheckpoint>()

/**
 * Removes constraints already surfaced in the Ring-1 `quarantine` `<session-constraints>`
 * block from a replayed checkpoint message's companion `<session-constraints>` part while
 * preserving the durable JSON checkpoint payload, any unique checkpoint constraints
 * (e.g. `procedural` rules not stored in `session_constraints`), and `<checkpoint-facts>`.
 */
function deduplicateCheckpointConstraints(
  message: ChatProviderMessage,
  coveredConstraints: readonly string[]
): ChatProviderMessage {
  if (message.role !== 'user' || coveredConstraints.length === 0 || message.parts.length < 2) {
    return message
  }
  const cached = deduplicatedCheckpointCache.get(message)
  if (cached !== undefined && cached.coveredConstraints === coveredConstraints) {
    return cached.result
  }
  const hasCheckpointPart = message.parts.some(
    (part) =>
      part.type === 'text' &&
      part.text.trimStart().startsWith(ATTRIBUTED_PREFIXES.compactionCheckpoint)
  )
  if (!hasCheckpointPart) return message

  const coveredKeys = new Set<string>()
  for (const item of coveredConstraints) {
    const key = normalizeConstraintKey(cleanBulletLine(item, MAX_SINGLE_CONSTRAINT_CHARS))
    if (key) coveredKeys.add(key)
  }
  if (coveredKeys.size === 0) return message

  let changed = false
  const nextParts: Array<(typeof message.parts)[number]> = []
  for (const part of message.parts) {
    if (
      part.type === 'text' &&
      part.text.trimStart().startsWith(ATTRIBUTED_PREFIXES.sessionConstraints)
    ) {
      const entries = parseSessionConstraintsSection(part.text)
      const remaining = entries.filter((entry) => !coveredKeys.has(normalizeConstraintKey(entry)))
      if (remaining.length === entries.length) {
        nextParts.push(part)
        continue
      }
      changed = true
      const rebuilt = formatSessionConstraintsBlock(remaining, { includePreamble: true })
      if (rebuilt) {
        nextParts.push({ type: 'text', text: rebuilt })
      }
      continue
    }
    nextParts.push(part)
  }

  const result = changed ? { ...message, parts: nextParts } : message
  deduplicatedCheckpointCache.set(message, { coveredConstraints, result })
  return result
}

export {
  deduplicateCheckpointConstraints,
  getMessageText,
  joinTextParts,
  toProviderCheckpointContext,
  toProviderReplayContext
}
