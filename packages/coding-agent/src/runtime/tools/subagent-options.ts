import type { ChatProvider } from '@mico/ai-providers'
import {
  BUILTIN_SUBAGENT_PROFILES,
  hasMutatingSubagentTool,
  type SandboxMode
} from '@mico/protocol'
import type { AgentOrchestrationPort } from '../../ports/subagent-orchestrator'
import type { SubagentRunStorePort } from '../../ports/subagent-run-store'
import type { SubagentCoordinator } from '../../agents/orchestration/coordinator'
import type { SubagentCoordinatorOptions } from '../../agents/orchestration/types'

/** The workspace supplies the session and parent permissions. Only worker options are configurable. */
type SubagentWiringOptions = Omit<
  SubagentCoordinatorOptions,
  | 'sessionId'
  | 'provider'
  | 'parentRegistry'
  | 'parentOrchestrationTools'
  | 'runStore'
  | 'taskGraphStore'
  | 'parentObservations'
  | 'parentModelKey'
  | 'parentApprovalMode'
  | 'parentSandboxMode'
  | 'projectInstructions'
  | 'cacheRetention'
  | 'telemetry'
  | 'mcpToolCatalog'
  | 'getInitialTaint'
  | 'onTaintObserved'
> & {
  readonly enabled?: boolean
  readonly provider?: ChatProvider
  readonly coordinator?: AgentOrchestrationPort
  readonly onCoordinatorCreated?: (coordinator: SubagentCoordinator) => void
  readonly store?: SubagentRunStorePort
  /** Opaque fingerprint of host permissions not visible through the tool registry. */
  readonly noticePermissionKey?: string
  /** Prompt guidance only. Availability is controlled by enabled and the tool allowlist. */
  readonly delegationMode?: 'auto' | 'explicit'
}

function hasWritableSubagentProfile(
  subagents: SubagentWiringOptions | undefined,
  sandboxMode: SandboxMode | undefined
): boolean {
  if (subagents?.enabled === false || subagents?.foregroundOnly || sandboxMode === 'read-only')
    return false
  const defaults = subagents?.replaceBuiltInProfiles ? [] : BUILTIN_SUBAGENT_PROFILES
  const profiles = new Map(defaults.map((profile) => [profile.id, profile]))
  for (const profile of subagents?.profiles ?? []) profiles.set(profile.id, profile)
  return [...profiles.values()].some((profile) => hasMutatingSubagentTool(profile.allowedTools))
}

export type { SubagentWiringOptions }
export { hasWritableSubagentProfile }
