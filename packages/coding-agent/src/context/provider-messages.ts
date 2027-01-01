import type { ChatProviderMessage } from '@mico/ai-providers'
import type { ChatDocumentPart, ChatMessage } from '@mico/protocol'
import {
  encodeCheckpointSummaryPart,
  formatCheckpointFactsBlock,
  formatSessionConstraintsBlock,
  parseCheckpointFactsSection,
  parsePinnedConstraintsSection
} from './compaction/section-parsers'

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

export { getMessageText, toProviderCheckpointContext, toProviderReplayContext }
