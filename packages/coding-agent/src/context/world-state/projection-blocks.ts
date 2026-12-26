import type { ChatProviderMessage } from '@mico/ai-providers'
import type { ContextProjectionBucket, ContextProjectionRing } from '@mico/protocol'
import { COMPACTION_REQUEST_PREFIX } from '../../prompt/summary-instructions'
import { formatPreviewLine } from './artifact-preview'
import {
  type ContextDraftEntry,
  createTaggedDynamicEntry,
  createTaggedScopedGuidanceEntry,
  createTaggedStaticEntry,
  createTaggedWorldStateEntry,
  extractScopedGuidancePath,
  stripGuidanceWrapper
} from './ring-taggers'

const VERIFICATION_GATE_UNVERIFIED_RE =
  /^You modified [^\n]+(?: without running a passing test\/verification command since the last edit\.|, and required verification check\(s\) have not all passed)/

const REPEATED_TOOL_OSCILLATION_RE =
  /^The tools? "[^"]+" (?:has|have) failed with identical arguments \d+ times recently\./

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

export type { ClassifyHistoryEntryOptions, ContextDraftEntry, HistoryTurnCounters }
export {
  classifyHistoryEntry,
  createTaggedDynamicEntry,
  createTaggedScopedGuidanceEntry,
  createTaggedStaticEntry,
  createTaggedWorldStateEntry
}
