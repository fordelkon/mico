import type { AggregatedUsage } from '@mico/agent-core'
import type { ChatProviderMessage } from '@mico/ai-providers'
import type { ResearchMode } from '@mico/protocol/schemas'
import type {
  DelegateResearchToolOptions,
  ForkContextResolution,
  ResearchRoleDefinition
} from './types'

/**
 * Deep-clones the parent message array and strips any trailing unsettled assistant
 * tool-call message (such as the active `DelegateResearch` invocation) so the forked
 * worker begins from a valid, settled prefix with zero dangling tool calls.
 */
function buildSettledForkPrefix(messages: readonly ChatProviderMessage[]): ChatProviderMessage[] {
  const cloned = structuredClone([...messages])
  const last = cloned.at(-1)
  if (last?.role === 'assistant' && last.parts.some((part) => part.type === 'tool-call')) {
    cloned.pop()
  }
  return cloned
}

function resolveTaskForkContext(
  mode: ResearchMode,
  workerModelKey: string | undefined,
  options?: DelegateResearchToolOptions
): ForkContextResolution {
  if (mode !== 'fork') return {}
  if (options?.limits?.allowFork === false) return { fallbackReason: 'fork_disabled' }
  if (
    options?.parentModelKey !== undefined &&
    workerModelKey !== undefined &&
    workerModelKey !== options.parentModelKey
  ) {
    return { fallbackReason: 'heterogeneous_model' }
  }
  const candidate = options?.getForkContext?.()
  if (!candidate) return { fallbackReason: 'missing_context' }
  if (candidate.idleTtlExpired) return { fallbackReason: 'cold_cache' }
  if (candidate.messages.length === 0 || buildSettledForkPrefix(candidate.messages).length === 0) {
    return { fallbackReason: 'missing_context' }
  }
  return { forkContext: candidate }
}

function findResearchRole(
  roles: readonly ResearchRoleDefinition[] | undefined,
  requestedRole: string | undefined
): ResearchRoleDefinition | undefined {
  if (!roles?.length || !requestedRole) return undefined
  const exact = roles.find((role) => role.id === requestedRole)
  if (exact) return exact
  const needle = requestedRole.trim().toLowerCase()
  return roles.find(
    (role) => role.id.toLowerCase() === needle || role.name.toLowerCase() === needle
  )
}

function effectiveUsageTokens(usage: AggregatedUsage): number {
  if (usage.totalTokens > 0) return usage.totalTokens
  return (
    usage.inputTokens +
    usage.cachedInputTokens +
    usage.cacheWriteTokens +
    usage.outputTokens +
    usage.reasoningTokens
  )
}

function mergeAggregatedUsage(target: AggregatedUsage, delta: AggregatedUsage): AggregatedUsage {
  if (delta.stepsWithUsage <= 0) return target
  return {
    inputTokens: target.inputTokens + delta.inputTokens,
    cachedInputTokens: target.cachedInputTokens + delta.cachedInputTokens,
    cacheWriteTokens: target.cacheWriteTokens + delta.cacheWriteTokens,
    outputTokens: target.outputTokens + delta.outputTokens,
    reasoningTokens: target.reasoningTokens + delta.reasoningTokens,
    totalTokens: target.totalTokens + delta.totalTokens,
    stepsWithUsage: target.stepsWithUsage + delta.stepsWithUsage
  }
}

export {
  buildSettledForkPrefix,
  effectiveUsageTokens,
  findResearchRole,
  mergeAggregatedUsage,
  resolveTaskForkContext
}
