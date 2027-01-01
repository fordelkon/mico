import type { ChatProviderMessage } from '@mico/ai-providers'
import {
  formatPreviewLine,
  matchAttributedUserText,
  stripGuidanceWrapper,
  type AttributedMessageId,
  type ContextProjectionBucket,
  type ContextProjectionRing
} from '@mico/protocol'
import { createAttributedDraftEntry, type ContextDraftEntry } from './ring-taggers'

interface ClassifyHistoryEntryOptions {
  readonly extensionInjectedMessages?: ReadonlySet<ChatProviderMessage>
  readonly continuationPromptTexts?: ReadonlySet<string>
}

interface HistoryTurnCounters {
  userTurns: number
  assistantTurns: number
}

/**
 * Runtime notices that take `postBoundaryRing` (`'tail'` when appended after the
 * turn boundary, `'history'` when replayed from an earlier turn).
 */
const POST_BOUNDARY_NOTICE_IDS: ReadonlySet<AttributedMessageId> = new Set([
  'output_recovery',
  'repeated_tool_failures',
  'oscillating_tool_failures',
  'verify_nudge',
  'convergence_warning',
  'derivation_currency_warning',
  'mcp_tools_unavailable',
  'active_tools_updated',
  'mcp_tool_gate',
  'compaction_request'
])

function countAttachedDocuments(message: ChatProviderMessage): number {
  let count = 0
  for (const part of message.parts) {
    if (part.type !== 'text') continue
    const matches = part.text.match(/<document name="[^"]+">/g)
    if (matches) count += matches.length
  }
  return count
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
  const candidate = stripGuidanceWrapper(firstText).text
  const postBoundaryRing: ContextProjectionRing = indexInHistory >= boundary ? 'tail' : 'history'
  const matched = matchAttributedUserText(firstText)
  if (matched !== null) {
    return createAttributedDraftEntry(
      message,
      candidate,
      matched,
      POST_BOUNDARY_NOTICE_IDS.has(matched.id) ? { ring: postBoundaryRing } : undefined
    )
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

export type { ClassifyHistoryEntryOptions, HistoryTurnCounters }
export { classifyHistoryEntry }
