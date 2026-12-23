import type { CodingAgentOptions, ToolInterceptors } from '@mico/coding-agent'
import {
  type AgentSettings,
  HookInputFieldsSchema,
  matchesHook,
  toolGroups
} from '@shared/ipc/schemas/agent-settings'

type TurnPolicy = ReturnType<NonNullable<CodingAgentOptions['resolveTurnPolicy']>>

/** Each attempt gets its own budget. Delegated reads share their parent's interceptor. */
function createAgentPolicy(settings: AgentSettings, projectId: string | null): TurnPolicy {
  const { research, permissions, hooks, maxSteps, maxMinutes, maxTools } = settings
  const decisions = new Map<string, 'ask' | 'block'>()
  const groupKeys: readonly (keyof typeof toolGroups)[] = [
    'read',
    'change',
    'shell',
    'mcp',
    'memory'
  ]
  for (const group of groupKeys) {
    const decision = permissions[group]
    if (decision !== 'default') {
      for (const tool of toolGroups[group]) decisions.set(tool, decision)
    }
  }
  const activeRules = hooks.filter((rule) => rule.enabled)
  let calls = 0
  const interceptors: ToolInterceptors = {}
  if (maxTools || decisions.size || activeRules.length) {
    interceptors.beforeToolCall = ({ toolName, input }) => {
      if (maxTools && ++calls > maxTools)
        return {
          action: 'block',
          reason: 'Tool limit reached. Review progress and continue in another turn.'
        }
      const decision = decisions.get(toolName)
      if (decision === 'block')
        return { action: 'block', reason: `${toolName} is blocked in Permissions.` }
      const hookInput = HookInputFieldsSchema.parse(input)
      let askReason: string | undefined
      for (const rule of activeRules) {
        if (!matchesHook(rule, toolName, hookInput, projectId)) continue
        const reason = rule.reason ? `${rule.name} — ${rule.reason}` : rule.name
        if (rule.action === 'block')
          return { action: 'block', reason: `Blocked by hook “${reason}”.` }
        askReason ??= `Hook “${reason}” requires approval.`
      }
      if (decision === 'ask' || askReason)
        return {
          action: 'ask',
          reason: askReason ?? `${toolName} requires approval in Permissions.`
        }
      return undefined
    }
  }
  return {
    onlyBuiltInTools:
      settings.toolAccess === 'default'
        ? undefined
        : settings.toolAccess === 'read-only'
          ? toolGroups.read
          : [],
    maxSteps: maxSteps || undefined,
    maxDurationMs: maxMinutes ? maxMinutes * 60_000 : undefined,
    disableResearch: !research.enabled,
    researchLimits: {
      allowFork: research.allowFork,
      maxSteps: research.steps,
      maxTasks: research.tasks,
      timeoutMs: research.timeout * 1000,
      instructions: research.roles.find((item) => item.id === research.selected)?.instructions
    },
    protectSensitiveReads: permissions.protectSensitiveReads,
    blockDangerousCommands: permissions.blockDangerousCommands,
    interceptors
  }
}

export { createAgentPolicy }
