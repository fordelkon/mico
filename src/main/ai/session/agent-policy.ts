import { join } from 'node:path'
import {
  type CodingAgentOptions,
  createLocalBashOperations,
  resolveActiveBashSandbox,
  type ToolInterceptors,
  type ToolPermissionOptions
} from '@mico/coding-agent'
import { READONLY_BUILTIN_SUBAGENT_PROFILES } from '@mico/coding-agent/contracts'
import {
  type AgentSettings,
  HookInputFieldsSchema,
  matchesHook,
  toolGroups
} from '@shared/ipc/schemas/agent-settings'
import type { DesktopSettings } from '@shared/ipc/schemas/preferences'
import type { NetworkPreferences } from '@shared/ipc/schemas/system-settings'
import type { WorkspacePreferences } from '@shared/ipc/schemas/workspace-settings'

type TurnPolicy = ReturnType<NonNullable<CodingAgentOptions['resolveTurnPolicy']>>

type AgentPolicyContext = {
  desktop?: DesktopSettings
  workspace?: WorkspacePreferences
  network?: NetworkPreferences
  userDataDir?: string
  classifyPermission?: ToolPermissionOptions['classifyPermission']
}

function buildDeniedReadPaths(
  userDataDir: string | undefined,
  extraPaths: readonly string[]
): string[] {
  const denied: string[] = []
  if (userDataDir) {
    denied.push(
      join(userDataDir, 'providers.db'),
      join(userDataDir, 'providers.db-wal'),
      join(userDataDir, 'providers.db-shm'),
      join(userDataDir, 'secrets.json'),
      join(userDataDir, 'sessions.db'),
      join(userDataDir, 'sessions.db-wal'),
      join(userDataDir, 'sessions.db-shm'),
      join(userDataDir, 'memory'),
      join(userDataDir, 'tasks.json')
    )
  }
  for (const candidate of extraPaths) {
    const trimmed = candidate.trim()
    if (trimmed && !denied.includes(trimmed)) denied.push(trimmed)
  }
  return denied
}

/** Each attempt gets its own budget. Delegated reads share their parent's interceptor. */
function createAgentPolicy(
  settings: AgentSettings,
  projectId: string | null,
  context: AgentPolicyContext = {}
): TurnPolicy {
  const { research, permissions, hooks, maxSteps, maxMinutes, maxTools, sandbox } = settings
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
  const countedToolCallIds = new Set<string>()
  let calls = 0
  const interceptors: ToolInterceptors = {}
  if (maxTools || decisions.size || activeRules.length) {
    interceptors.beforeToolCall = ({ toolCallId, toolName, input }) => {
      if (maxTools) {
        // Re-running beforeToolCall on the same toolCallId after modify_and_allow must
        // re-check all tool/hook rules without double-counting against maxTools.
        if (!countedToolCallIds.has(toolCallId)) {
          countedToolCallIds.add(toolCallId)
          calls += 1
        }
        if (calls > maxTools)
          return {
            action: 'block',
            reason: 'Tool limit reached. Review progress and continue in another turn.'
          }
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

  const projectOverride =
    projectId && context.workspace
      ? context.workspace.projects.find((item) => item.id === projectId)
      : undefined
  const discoverGuidance =
    projectOverride?.discoverGuidance ?? context.workspace?.discoverGuidance ?? true

  const deniedReadPaths = buildDeniedReadPaths(context.userDataDir, sandbox.deniedReadPaths)
  const activeSandbox = resolveActiveBashSandbox(sandbox.mode)
  const bashOperations = createLocalBashOperations({
    sandbox: sandbox.mode,
    failClosed: sandbox.failClosed,
    denyNetwork: sandbox.denyNetwork,
    deniedReadPaths
  })

  const policy: TurnPolicy = {
    defaultPermissionMode: settings.defaultPermissionMode,
    onlyBuiltInTools:
      settings.toolAccess === 'default'
        ? undefined
        : settings.toolAccess === 'read-only'
          ? toolGroups.read
          : [],
    excludeTools: settings.excludeTools.length > 0 ? settings.excludeTools : undefined,
    maxSteps: maxSteps || undefined,
    maxDurationMs: maxMinutes ? maxMinutes * 60_000 : undefined,
    disableResearch: !research.enabled,
    codeMode:
      settings.codeMode && settings.toolAccess === 'default' ? { enabled: true } : undefined,
    delegateTask:
      settings.delegateTask && research.enabled && settings.toolAccess === 'default'
        ? {
            enabled: true,
            allowFork: research.allowFork,
            maxDelegationDepth: 1,
            profiles: READONLY_BUILTIN_SUBAGENT_PROFILES,
            replaceBuiltInProfiles: true
          }
        : undefined,
    maxTotalWorkerTokens: research.workerTokens || undefined,
    maxConsecutiveResearchFailures: research.consecutiveFailures || undefined,
    researchLimits: {
      allowFork: research.allowFork,
      maxSteps: research.steps,
      maxTasks: research.tasks,
      timeoutMs: research.timeout * 1000,
      instructions: research.roles.find((item) => item.id === research.selected)?.instructions
    },
    researchRoles: research.roles.map((item) => ({
      id: item.id,
      name: item.name,
      instructions: item.instructions
    })),
    autoAllowSafeCommands: permissions.autoAllowSafeCommands,
    protectSensitiveReads: permissions.protectSensitiveReads,
    blockDangerousCommands: permissions.blockDangerousCommands,
    deniedReadPaths,
    activeSandbox,
    operations: { bash: bashOperations },
    bashDefaultTimeoutMs: settings.bashTimeoutSeconds * 1_000,
    promptPreset: settings.promptPreset,
    appendSystemPrompt: settings.appendSystemPrompt || undefined,
    discoverGuidance,
    interceptors
  }

  if (permissions.autoClassify.enabled && context.classifyPermission) {
    policy.classifyPermission = context.classifyPermission
    policy.classifyPermissionTimeoutMs = permissions.autoClassify.timeoutMs
  }

  if (context.desktop) {
    policy.cacheRetention = context.desktop.cacheRetention
    policy.runtimeMeter = context.desktop.runtimeMeter
    if (context.desktop.applicationInputBudgetTokens !== null) {
      policy.applicationInputBudgetTokens = context.desktop.applicationInputBudgetTokens
    }
  }
  if (context.network?.retry) {
    policy.maxAttempts = context.network.retry.maxAttempts
    policy.retryDelayMs = context.network.retry.retryDelayMs
  }

  return policy
}

export { type AgentPolicyContext, createAgentPolicy }
