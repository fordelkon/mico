import type { ChatProviderMessage } from '@mico/ai-providers'
import {
  ATTRIBUTED_PREFIXES,
  formatPreviewLine,
  isMemoryUnavailableNotice,
  matchAttributedUserText,
  stripGuidanceWrapper,
  type AttributedMessageDescriptor,
  type ContextProjectionBucket,
  type ContextProjectionPromptSection,
  type ContextProjectionRing,
  type ContextProjectionSourceKind
} from '@mico/protocol'

interface ContextDraftEntry {
  readonly message: ChatProviderMessage
  readonly ring: ContextProjectionRing
  readonly source: ContextProjectionSourceKind
  readonly bucket: ContextProjectionBucket
  readonly label: string
  readonly detail?: string
  readonly sections?: readonly ContextProjectionPromptSection[]
}

interface AttributedDraftOverrides {
  readonly ring?: ContextProjectionRing
  readonly source?: ContextProjectionSourceKind
  readonly label?: string
  readonly detail?: string
}

interface AttributedDisplay {
  readonly label: string
  readonly detail?: string
}

function extractAfterPrefix(candidate: string, prefix: string): string | undefined {
  if (!candidate.startsWith(prefix)) return undefined
  const rest = candidate.slice(prefix.length)
  const endMatch = /[\n:]/.exec(rest)
  const raw = (endMatch ? rest.slice(0, endMatch.index) : rest).trim()
  return raw.length > 0 ? raw : undefined
}

function extractScopedGuidancePath(candidate: string): string | undefined {
  return (
    extractAfterPrefix(candidate, ATTRIBUTED_PREFIXES.scopedGuidance) ??
    extractAfterPrefix(candidate, ATTRIBUTED_PREFIXES.designTokens)
  )
}

function resolveAttributedDisplay(
  message: ChatProviderMessage,
  candidate: string,
  matched: AttributedMessageDescriptor
): AttributedDisplay {
  switch (matched.id) {
    case 'folded_span': {
      const spanMatch = /^\[Folded span ([^:\]]+)/.exec(candidate)
      return {
        label: spanMatch?.[1] ? `Folded span: ${spanMatch[1]}` : 'Folded exploration span',
        detail: 'FoldContext overlay'
      }
    }
    case 'workspace_snapshot':
      return {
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
        label: 'Compaction checkpoint',
        detail
      }
    }
    case 'branch_summary':
      return {
        label: 'Branch summary',
        detail: 'Historical branch summary'
      }
    case 'subagent_checkpoint':
      return {
        label: 'Subagent checkpoint',
        detail: 'Subagent compaction summary'
      }
    case 'checkpoint_facts':
      return {
        label: 'Checkpoint facts',
        detail: 'Quarantined <checkpoint-facts> block'
      }
    case 'explicit_skill': {
      const skillMatch = /Skill:\s*([^\n]+)/i.exec(candidate) ?? /Name:\s*([^\n]+)/i.exec(candidate)
      return {
        label: skillMatch?.[1] ? `Invoked skill: ${skillMatch[1].trim()}` : 'Invoked skill',
        detail: 'Explicit $skill instructions'
      }
    }
    case 'session_constraints':
      return {
        label: 'Quarantined constraints',
        detail: 'Protected outside checkpoint wrapper'
      }
    case 'scoped_guidance': {
      const scopedPath = extractScopedGuidancePath(candidate)
      return {
        label: scopedPath ? `Scoped guidance: ${scopedPath}` : 'Scoped AGENTS.md guidance',
        detail: 'Lazy tail-latched instruction'
      }
    }
    case 'design_tokens': {
      const scopedPath = extractScopedGuidancePath(candidate)
      return {
        label: scopedPath ? `Design tokens: ${scopedPath}` : 'Scoped DESIGN.md tokens',
        detail: 'Lazy tail-latched instruction'
      }
    }
    case 'output_recovery':
      return {
        label: 'Output token recovery',
        detail: 'Model loop max_tokens continuation prompt'
      }
    case 'repeated_tool_failures':
    case 'oscillating_tool_failures':
      return {
        label: 'Tool failure guard',
        detail: candidate.includes('Tools are disabled')
          ? 'Tools disabled after repeated failures'
          : 'Repeated tool failure warning'
      }
    case 'spec_critic':
      return {
        label: 'Spec critic audit',
        detail: 'L3 independent specification gap report'
      }
    case 'verification_gate_blocked':
    case 'verification_gate_unverified':
    case 'verification_gate_spec_audit':
    case 'verification_gate_citation_audit':
      return {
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
        label: 'Transient runtime meter',
        detail: formatPreviewLine(candidate, 80) || undefined
      }
    case 'verify_nudge':
      return {
        label: 'Verification nudge',
        detail: 'Runtime notice'
      }
    case 'convergence_warning':
      return {
        label: 'Convergence warning',
        detail: 'Runtime notice'
      }
    case 'derivation_currency_warning':
      return {
        label: 'PlanFence currency warning',
        detail: 'Runtime notice'
      }
    case 'mcp_tools_unavailable':
      return {
        label: 'MCP unavailable notice',
        detail: 'Runtime notice'
      }
    case 'active_tools_updated':
      return {
        label: 'Active tools updated',
        detail: 'Runtime notice'
      }
    case 'mcp_tool_gate':
      return {
        label: 'MCP tool gate notice',
        detail: 'Runtime notice'
      }
    case 'compaction_request':
      return {
        label: 'Compaction prompt',
        detail: 'Internal compaction instruction'
      }
    case 'recalled_memory':
      return {
        label: 'Recalled memory (4-slot)',
        detail: isMemoryUnavailableNotice(candidate)
          ? 'Saved memory unavailable notice'
          : 'MVCC TypeRetrieve snapshot'
      }
    case 'task_handoff':
      return {
        label: 'PlanFence task handoff',
        detail: 'Checkpoint progress reminder'
      }
    case 'mcp_server_map':
      return {
        label: 'L0 MCP server map',
        detail: 'Ring-1 immutable server overview'
      }
    case 'skill_discovery':
      return {
        label: 'L0 skill domain map',
        detail: 'Skill discovery metadata'
      }
    case 'root_guidance':
    case 'root_guidance_diagnostic':
      return {
        label: 'Root project guidance',
        detail: 'AGENTS.md / CLAUDE.md'
      }
  }
}

/**
 * Projects a matched `@mico/protocol` `AttributedMessageDescriptor` into a
 * `ContextDraftEntry`, reading ring, source, and bucket directly from the
 * descriptor while applying optional contextual overrides.
 */
function createAttributedDraftEntry(
  message: ChatProviderMessage,
  candidate: string,
  matched: AttributedMessageDescriptor,
  overrides?: AttributedDraftOverrides
): ContextDraftEntry {
  const display = resolveAttributedDisplay(message, candidate, matched)
  const detail = overrides?.detail !== undefined ? overrides.detail : display.detail
  const ring = overrides?.ring ?? matched.defaultRing
  const source = overrides?.source ?? matched.projectionSource
  const bucket = matched.projectionBucket
  const label = overrides?.label ?? display.label
  if (detail !== undefined) {
    return { message, ring, source, bucket, label, detail }
  }
  return { message, ring, source, bucket, label }
}

function createTaggedDynamicEntry(message: ChatProviderMessage): ContextDraftEntry {
  const firstText = message.parts.find((part) => part.type === 'text')?.text ?? ''
  const candidate = stripGuidanceWrapper(firstText).text
  const matched = matchAttributedUserText(firstText)

  if (matched !== null) {
    if (matched.id === 'skill_discovery') {
      return createAttributedDraftEntry(message, candidate, matched, {
        ring: 'dynamic',
        source: 'skill_suggestions',
        label: 'Hybrid BM25 skill suggestions',
        detail: 'Top matched skills for prompt'
      })
    }
    if (
      matched.id === 'mcp_tools_unavailable' ||
      matched.id === 'convergence_warning' ||
      matched.id === 'derivation_currency_warning'
    ) {
      return createAttributedDraftEntry(message, candidate, matched, {
        ring: 'dynamic',
        detail: 'Runtime dynamic notice'
      })
    }
    return createAttributedDraftEntry(message, candidate, matched, { ring: 'dynamic' })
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
  const candidate = stripGuidanceWrapper(firstText).text
  const matched = matchAttributedUserText(firstText)

  if (matched !== null) {
    if (matched.id === 'root_guidance' || matched.id === 'root_guidance_diagnostic') {
      return createAttributedDraftEntry(message, candidate, matched, {
        ring: 'ring1_static',
        detail: 'AGENTS.md / CLAUDE.md (Ring-1 immutable)'
      })
    }
    if (matched.id === 'skill_discovery') {
      return createAttributedDraftEntry(message, candidate, matched, {
        ring: 'ring1_static',
        detail: 'Ring-1 immutable skill catalog'
      })
    }
    return createAttributedDraftEntry(message, candidate, matched, { ring: 'ring1_static' })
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
  const candidate = stripGuidanceWrapper(firstText).text
  const matched = matchAttributedUserText(firstText)

  if (matched !== null) {
    return createAttributedDraftEntry(message, candidate, matched, {
      ring: 'tail',
      detail: 'Lazy tail-latched (preserves earlier KV-cache prefix)'
    })
  }
  return {
    message,
    ring: 'tail',
    source: 'scoped_guidance',
    bucket: 'workspaceGuidance',
    label: 'Scoped AGENTS.md guidance',
    detail: 'Lazy tail-latched (preserves earlier KV-cache prefix)'
  }
}

export type { AttributedDraftOverrides, ContextDraftEntry }
export {
  createAttributedDraftEntry,
  createTaggedDynamicEntry,
  createTaggedScopedGuidanceEntry,
  createTaggedStaticEntry,
  extractScopedGuidancePath
}
