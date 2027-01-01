import type { ChatProviderMessage } from '@mico/ai-providers'
import {
  ATTRIBUTED_PREFIXES,
  matchAttributedUserText,
  stripGuidanceWrapper,
  type ContextProjectionBucket,
  type ContextProjectionPromptSection,
  type ContextProjectionRing,
  type ContextProjectionSourceKind
} from '@mico/protocol'
import { formatPreviewLine } from './part-preview'

interface ContextDraftEntry {
  readonly message: ChatProviderMessage
  readonly ring: ContextProjectionRing
  readonly source: ContextProjectionSourceKind
  readonly bucket: ContextProjectionBucket
  readonly label: string
  readonly detail?: string
  readonly sections?: readonly ContextProjectionPromptSection[]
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

function createTaggedDynamicEntry(message: ChatProviderMessage): ContextDraftEntry {
  const firstText = message.parts.find((part) => part.type === 'text')?.text ?? ''
  const candidate = stripGuidanceWrapper(firstText).text
  const matched = matchAttributedUserText(firstText)

  if (matched?.id === 'recalled_memory') {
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
  if (matched?.id === 'task_handoff') {
    return {
      message,
      ring: 'dynamic',
      source: 'task_handoff',
      bucket: 'recalledMemory',
      label: 'PlanFence task handoff',
      detail: 'Checkpoint progress reminder'
    }
  }
  if (matched?.id === 'skill_discovery') {
    return {
      message,
      ring: 'dynamic',
      source: 'skill_suggestions',
      bucket: 'skillsAndMcpCatalog',
      label: 'Hybrid BM25 skill suggestions',
      detail: 'Top matched skills for prompt'
    }
  }
  if (matched?.id === 'mcp_tools_unavailable') {
    return {
      message,
      ring: 'dynamic',
      source: 'runtime_warning',
      bucket: 'skillsAndMcpCatalog',
      label: 'MCP unavailable notice',
      detail: 'Runtime dynamic notice'
    }
  }
  if (matched?.id === 'convergence_warning') {
    return {
      message,
      ring: 'dynamic',
      source: 'runtime_warning',
      bucket: 'conversationText',
      label: 'Convergence warning',
      detail: 'Runtime dynamic notice'
    }
  }
  if (matched?.id === 'derivation_currency_warning') {
    return {
      message,
      ring: 'dynamic',
      source: 'runtime_warning',
      bucket: 'conversationText',
      label: 'PlanFence currency warning',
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
  const matched = matchAttributedUserText(firstText)

  if (matched?.id === 'root_guidance' || matched?.id === 'root_guidance_diagnostic') {
    return {
      message,
      ring: 'ring1_static',
      source: 'root_guidance',
      bucket: 'workspaceGuidance',
      label: 'Root project guidance',
      detail: 'AGENTS.md / CLAUDE.md (Ring-1 immutable)'
    }
  }
  if (matched?.id === 'mcp_server_map') {
    return {
      message,
      ring: 'ring1_static',
      source: 'mcp_server_map',
      bucket: 'skillsAndMcpCatalog',
      label: 'L0 MCP server map',
      detail: 'Ring-1 immutable server overview'
    }
  }
  if (matched?.id === 'skill_discovery') {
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
  const candidate = stripGuidanceWrapper(firstText).text
  const scopedPath = extractScopedGuidancePath(candidate)
  const isDesign = candidate.startsWith(ATTRIBUTED_PREFIXES.designTokens)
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

export type { ContextDraftEntry }
export {
  createTaggedDynamicEntry,
  createTaggedScopedGuidanceEntry,
  createTaggedStaticEntry,
  extractScopedGuidancePath
}
