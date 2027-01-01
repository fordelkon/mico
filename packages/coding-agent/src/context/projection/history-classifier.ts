import type { ChatProviderMessage } from '@mico/ai-providers'
import {
  ATTRIBUTED_PREFIXES,
  matchAttributedUserText,
  stripGuidanceWrapper,
  type AttributedMessageDescriptor,
  type ContextProjectionBucket,
  type ContextProjectionRing
} from '@mico/protocol'
import { formatPreviewLine } from './part-preview'
import { type ContextDraftEntry, extractScopedGuidancePath } from './ring-taggers'

interface ClassifyHistoryEntryOptions {
  readonly extensionInjectedMessages?: ReadonlySet<ChatProviderMessage>
  readonly continuationPromptTexts?: ReadonlySet<string>
}

interface HistoryTurnCounters {
  userTurns: number
  assistantTurns: number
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

function classifyMatchedAttributedUserMessage(
  message: ChatProviderMessage,
  candidate: string,
  matched: AttributedMessageDescriptor,
  postBoundaryRing: ContextProjectionRing
): ContextDraftEntry {
  switch (matched.id) {
    case 'folded_span': {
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
    case 'workspace_snapshot':
      return {
        message,
        ring: 'extension',
        source: 'workspace_snapshot',
        bucket: 'workspaceGuidance',
        label: 'Workspace snapshot',
        detail: 'Extension pre-step snapshot'
      }
    case 'compaction_checkpoint': {
      const hasQuarantinedConstraints = message.parts.some(
        (part) => part.type === 'text' && part.text.includes(ATTRIBUTED_PREFIXES.sessionConstraints)
      )
      const hasCheckpointFacts = message.parts.some(
        (part) => part.type === 'text' && part.text.includes(ATTRIBUTED_PREFIXES.checkpointFacts)
      )
      const detail =
        hasQuarantinedConstraints && hasCheckpointFacts
          ? 'Includes quarantined <session-constraints> & <checkpoint-facts>'
          : hasQuarantinedConstraints
            ? 'Includes quarantined <session-constraints>'
            : hasCheckpointFacts
              ? 'Includes quarantined <checkpoint-facts>'
              : 'Historical conversation summary'
      return {
        message,
        ring: 'checkpoint',
        source: 'compaction_checkpoint',
        bucket: 'compactionCheckpoint',
        label: 'Compaction checkpoint',
        detail
      }
    }
    case 'branch_summary':
      return {
        message,
        ring: 'checkpoint',
        source: 'compaction_checkpoint',
        bucket: 'compactionCheckpoint',
        label: 'Branch summary',
        detail: 'Historical branch summary'
      }
    case 'subagent_checkpoint':
      return {
        message,
        ring: 'checkpoint',
        source: 'compaction_checkpoint',
        bucket: 'compactionCheckpoint',
        label: 'Subagent checkpoint',
        detail: 'Subagent compaction summary'
      }
    case 'checkpoint_facts':
      return {
        message,
        ring: 'checkpoint',
        source: 'compaction_checkpoint',
        bucket: 'conversationText',
        label: 'Checkpoint facts',
        detail: 'Quarantined <checkpoint-facts> block'
      }
    case 'explicit_skill': {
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
    case 'session_constraints':
      return {
        message,
        ring: 'quarantine',
        source: 'session_constraints',
        bucket: 'conversationText',
        label: 'Quarantined constraints',
        detail: 'Protected outside checkpoint wrapper'
      }
    case 'scoped_guidance':
    case 'design_tokens': {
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
    case 'output_recovery':
      return {
        message,
        ring: postBoundaryRing,
        source: 'output_recovery',
        bucket: 'conversationText',
        label: 'Output token recovery',
        detail: 'Model loop max_tokens continuation prompt'
      }
    case 'repeated_tool_failures':
    case 'oscillating_tool_failures':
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
    case 'spec_critic':
      return {
        message,
        ring: 'extension',
        source: 'spec_critic',
        bucket: 'conversationText',
        label: 'Spec critic audit',
        detail: 'L3 independent specification gap report'
      }
    case 'verification_gate_blocked':
    case 'verification_gate_unverified':
    case 'verification_gate_spec_audit':
    case 'verification_gate_citation_audit':
      return {
        message,
        ring: 'extension',
        source: 'verification_gate',
        bucket: 'conversationText',
        label: 'Verification gate',
        detail:
          matched.id === 'verification_gate_citation_audit'
            ? 'Ungrounded file:line citation audit'
            : matched.id === 'verification_gate_spec_audit'
              ? 'Pre-completion specification self-audit'
              : 'Unverified edit / anti-cheat gate'
      }
    case 'runtime_meter':
      return {
        message,
        ring: 'tail',
        source: 'runtime_meter',
        bucket: 'conversationText',
        label: 'Transient runtime meter',
        detail: formatPreviewLine(candidate, 80) || undefined
      }
    case 'verify_nudge':
      return {
        message,
        ring: postBoundaryRing,
        source: 'runtime_warning',
        bucket: 'conversationText',
        label: 'Verification nudge',
        detail: 'Runtime notice'
      }
    case 'convergence_warning':
      return {
        message,
        ring: postBoundaryRing,
        source: 'runtime_warning',
        bucket: 'conversationText',
        label: 'Convergence warning',
        detail: 'Runtime notice'
      }
    case 'derivation_currency_warning':
      return {
        message,
        ring: postBoundaryRing,
        source: 'runtime_warning',
        bucket: 'conversationText',
        label: 'PlanFence currency warning',
        detail: 'Runtime notice'
      }
    case 'mcp_tools_unavailable':
      return {
        message,
        ring: postBoundaryRing,
        source: 'runtime_warning',
        bucket: 'skillsAndMcpCatalog',
        label: 'MCP unavailable notice',
        detail: 'Runtime notice'
      }
    case 'active_tools_updated':
      return {
        message,
        ring: postBoundaryRing,
        source: 'runtime_warning',
        bucket: 'conversationText',
        label: 'Active tools updated',
        detail: 'Runtime notice'
      }
    case 'mcp_tool_gate':
      return {
        message,
        ring: postBoundaryRing,
        source: 'runtime_warning',
        bucket: 'conversationText',
        label: 'MCP tool gate notice',
        detail: 'Runtime notice'
      }
    case 'compaction_request':
      return {
        message,
        ring: postBoundaryRing,
        source: 'continuation_prompt',
        bucket: 'conversationText',
        label: 'Compaction prompt',
        detail: 'Internal compaction instruction'
      }
    case 'recalled_memory':
      return {
        message,
        ring: 'dynamic',
        source: 'recalled_memory',
        bucket: 'recalledMemory',
        label: 'Recalled memory (4-slot)',
        detail: 'MVCC TypeRetrieve snapshot'
      }
    case 'task_handoff':
      return {
        message,
        ring: 'dynamic',
        source: 'task_handoff',
        bucket: 'recalledMemory',
        label: 'PlanFence task handoff',
        detail: 'Checkpoint progress reminder'
      }
    case 'mcp_server_map':
      return {
        message,
        ring: 'ring1_static',
        source: 'mcp_server_map',
        bucket: 'skillsAndMcpCatalog',
        label: 'L0 MCP server map',
        detail: 'Ring-1 immutable server overview'
      }
    case 'skill_discovery':
      return {
        message,
        ring: 'ring1_static',
        source: 'skill_catalog',
        bucket: 'skillsAndMcpCatalog',
        label: 'L0 skill domain map',
        detail: 'Skill discovery metadata'
      }
    case 'root_guidance':
    case 'root_guidance_diagnostic':
      return {
        message,
        ring: 'ring1_static',
        source: 'root_guidance',
        bucket: 'workspaceGuidance',
        label: 'Root project guidance',
        detail: 'AGENTS.md / CLAUDE.md'
      }
  }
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
    return classifyMatchedAttributedUserMessage(message, candidate, matched, postBoundaryRing)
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
