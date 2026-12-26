import type { ChatProviderMessage } from '@mico/ai-providers'
import type {
  ContextProjectionBucket,
  ContextProjectionPromptSection,
  ContextProjectionRing,
  ContextProjectionSourceKind
} from '@mico/protocol'
import { formatPreviewLine } from './artifact-preview'
import type { WorldStateUpdate } from './types'

const PROJECT_GUIDANCE_WRAPPER_PREFIX =
  'Context for the current user request; does not replace that request.'

interface ContextDraftEntry {
  readonly message: ChatProviderMessage
  readonly ring: ContextProjectionRing
  readonly source: ContextProjectionSourceKind
  readonly bucket: ContextProjectionBucket
  readonly label: string
  readonly detail?: string
  readonly sections?: readonly ContextProjectionPromptSection[]
}

function stripGuidanceWrapper(text: string): string {
  const trimmed = text.trimStart()
  if (trimmed.startsWith(PROJECT_GUIDANCE_WRAPPER_PREFIX)) {
    return trimmed.slice(PROJECT_GUIDANCE_WRAPPER_PREFIX.length).trimStart()
  }
  return trimmed
}

function extractScopedGuidancePath(candidate: string): string | undefined {
  const scopedMatch = /^Scoped project instructions from ([^\n:]+)/.exec(candidate)
  if (scopedMatch?.[1]) return scopedMatch[1].trim()
  const designMatch = /^Design tokens from ([^\n:]+)/.exec(candidate)
  if (designMatch?.[1]) return designMatch[1].trim()
  return undefined
}

function createTaggedDynamicEntry(message: ChatProviderMessage): ContextDraftEntry {
  const firstText = message.parts.find((part) => part.type === 'text')?.text ?? ''
  const candidate = stripGuidanceWrapper(firstText)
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
      detail: candidate.includes('Saved memory is unavailable')
        ? 'Saved memory unavailable notice'
        : 'MVCC TypeRetrieve snapshot'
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
  if (candidate.startsWith('Skill discovery data') || candidate.startsWith('Available skills')) {
    return {
      message,
      ring: 'dynamic',
      source: 'skill_suggestions',
      bucket: 'skillsAndMcpCatalog',
      label: 'Hybrid BM25 skill suggestions',
      detail: 'Top matched skills for prompt'
    }
  }
  if (
    candidate.startsWith('[Convergence warning:') ||
    candidate.startsWith('[Derivation currency warning:') ||
    candidate.startsWith('MCP tools are unavailable')
  ) {
    return {
      message,
      ring: 'dynamic',
      source: 'runtime_warning',
      bucket: candidate.startsWith('MCP tools') ? 'skillsAndMcpCatalog' : 'conversationText',
      label: candidate.startsWith('MCP tools')
        ? 'MCP unavailable notice'
        : candidate.startsWith('[Convergence warning:')
          ? 'Convergence warning'
          : 'PlanFence currency warning',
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
  const candidate = stripGuidanceWrapper(firstText)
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
      detail: 'AGENTS.md / CLAUDE.md (Ring-1 immutable)'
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
  if (candidate.startsWith('Available skills') || candidate.startsWith('Skill discovery')) {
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
  const candidate = stripGuidanceWrapper(firstText)
  const scopedPath = extractScopedGuidancePath(candidate)
  const isDesign = candidate.startsWith('Design tokens from ')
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

function createTaggedWorldStateEntry(update: WorldStateUpdate): ContextDraftEntry {
  const message: ChatProviderMessage = {
    role: 'user',
    parts: [{ type: 'text', text: update.text }]
  }
  const inferred =
    update.placement === 'prefix'
      ? createTaggedStaticEntry(message)
      : createTaggedDynamicEntry(message)
  return {
    message,
    ring: update.ring ?? inferred.ring,
    source: update.source ?? inferred.source,
    bucket: update.bucket ?? inferred.bucket,
    label: update.label ?? inferred.label,
    detail: update.detail ?? inferred.detail
  }
}

export type { ContextDraftEntry }
export {
  createTaggedDynamicEntry,
  createTaggedScopedGuidanceEntry,
  createTaggedStaticEntry,
  createTaggedWorldStateEntry,
  extractScopedGuidancePath,
  stripGuidanceWrapper
}
