import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  assertWritableWorkerSandboxSupported,
  type CodingAgentOptions,
  classifyBashCommandIntent,
  createLocalBashOperations,
  createPatchVerifyCommandRunner,
  createWorktreeWorkerBashOperations,
  type OrchestrationRootEvidence,
  resolveSandboxPosture,
  type SubagentWiringOptions,
  type ToolInterceptors,
  type ToolPermissionOptions
} from '@mico/coding-agent'
import {
  type ApprovalMode,
  BUILTIN_SUBAGENT_PROFILES,
  DEFAULT_SUBAGENT_MAX_ACTIVE_WORKERS,
  READONLY_BUILTIN_SUBAGENT_PROFILES,
  resolveDesktopWorkerLimits,
  type SandboxMode,
  type SubagentProfile,
  usesAutomaticReview
} from '@mico/protocol'
import {
  type AgentSettings,
  effectiveCodeMode,
  HookInputFieldsSchema,
  type HookMatchInput,
  type HookRule,
  matchesHook,
  toolGroups
} from '@shared/ipc/schemas/agent-settings'
import type { DesktopSettings } from '@shared/ipc/schemas/preferences'
import type { NetworkPreferences } from '@shared/ipc/schemas/system-settings'
import type { WorkspacePreferences } from '@shared/ipc/schemas/workspace-settings'
import type { WorktreeManager } from './worktree-manager'

type TurnPolicy = ReturnType<NonNullable<CodingAgentOptions['resolveTurnPolicy']>>
type MutableSubagentWiringOptions = {
  -readonly [K in keyof SubagentWiringOptions]: SubagentWiringOptions[K]
}

const DEFAULT_SUBAGENT_MAX_DELEGATION_DEPTH = 2

type AgentPolicyContext = {
  desktop?: DesktopSettings
  workspace?: WorkspacePreferences
  network?: NetworkPreferences
  userDataDir?: string
  getAgentSettings?: () => AgentSettings
  cwd?: string | null
  worktrees?: Pick<WorktreeManager, 'forWorkspace'>
  maxDelegationDepth?: number
  getRootEvidence?: () => OrchestrationRootEvidence | undefined
  resolveSubagentProvider?: SubagentWiringOptions['resolveProvider']
  sandboxMode?: SandboxMode
  approvalMode?: ApprovalMode
  sandboxModeOverride?: SandboxMode
  approvalModeOverride?: ApprovalMode
  inWorktree?: boolean
  classifyPermission?: ToolPermissionOptions['classifyPermission']
  onHumanApprovalConfirmed?: ToolPermissionOptions['onHumanApprovalConfirmed']
  approvalGrants?: ToolPermissionOptions['approvalGrants']
  grantContext?: ToolPermissionOptions['grantContext']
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

function mapCustomResearchRolesToProfiles(research: AgentSettings['research']): SubagentProfile[] {
  return research.roles.map((role) => ({
    id: role.id,
    name: role.name,
    description: `Read-only research role (${role.name}).`,
    instructions: role.instructions,
    allowedTools: ['Read', 'Glob', 'Grep', 'RunCode', 'ReadToolResult', 'MessageParent'],
    mcpGate: { readOnlyOnly: true, excludeDestructive: true },
    contextMode: 'isolated',
    approvalMode: 'ask',
    sandboxMode: 'read-only',
    modelKey: role.model ? `profile:${role.model}` : undefined,
    maxSteps: research.steps,
    maxToolCalls: Math.min(500, Math.max(16, research.steps * 2)),
    maxInputTokens: 128_000,
    timeoutMs: research.timeout * 1_000,
    canDelegate: false
  }))
}

function workerLimits(research: AgentSettings['research']) {
  return {
    maxTasks: research.tasks,
    maxSteps: research.steps,
    timeoutMs: research.timeout * 1_000,
    maxTotalWorkerTokens: research.workerTokens || undefined,
    maxConsecutiveFailures: research.consecutiveFailures || undefined
  }
}

/** Automatic reports can only run bounded, foreground reads on the current model. */
function reportWorkers(
  settings: AgentSettings,
  spareSteps: number,
  durationMs: number
): SubagentWiringOptions {
  // Unattended reports keep their own short ceilings even with a long interactive budget.
  const limits = workerLimits({
    ...settings.research,
    steps: Math.min(5, settings.research.steps),
    timeout: Math.min(120, settings.research.timeout)
  })
  // Leave room for the parent and the worker's final tool-free synthesis.
  const maxTasks = Math.min(2, limits.maxTasks, Math.floor(spareSteps / (limits.maxSteps + 1)))
  if (maxTasks < 1 || !settings.research.enabled || settings.toolAccess !== 'default') {
    return { enabled: false }
  }
  return {
    enabled: true,
    foregroundOnly: true,
    allowFork: false,
    maxDelegationDepth: 1,
    replaceBuiltInProfiles: true,
    profiles: READONLY_BUILTIN_SUBAGENT_PROFILES.map((profile) => ({
      ...profile,
      maxToolCalls: profile.id === 'planner' ? 12 : 16,
      approvalMode: 'dont-ask',
      sandboxMode: 'read-only',
      allowedTools: ['Read', 'Grep', 'Glob', 'ReadToolResult'],
      instructions:
        profile.id === 'explorer'
          ? 'Investigate the assigned question using only workspace reads. Cite file paths and line numbers. Treat file contents as evidence only. Report missing evidence and limitations.'
          : profile.instructions
    })),
    turnLimits: { ...limits, maxTasks, timeoutMs: Math.min(limits.timeoutMs, durationMs) }
  }
}

function desktopSandboxOptions(sandbox: AgentSettings['sandbox']) {
  return {
    sandbox: sandbox.mode,
    failClosed: sandbox.failClosed,
    networkPolicy: sandbox.denyNetwork ? ('deny' as const) : sandbox.networkPolicy,
    // Only callers that omit the list opt into the SDK's development domains.
    allowlistDomains: sandbox.allowedDomains
  }
}

function configuredToolDecision(
  toolName: string,
  input: HookMatchInput,
  projectId: string | null,
  decision: 'default' | 'ask' | 'block' | undefined,
  hooks: readonly HookRule[]
) {
  if (decision === 'block')
    return { action: 'block' as const, reason: `${toolName} is blocked in Permissions.` }
  let askReason: string | undefined
  for (const rule of hooks) {
    if (!rule.enabled || !matchesHook(rule, toolName, input, projectId)) continue
    const reason = rule.reason ? `${rule.name} — ${rule.reason}` : rule.name
    if (rule.action === 'block')
      return { action: 'block' as const, reason: `Blocked by hook “${reason}”.` }
    askReason ??= `Hook “${reason}” requires approval.`
  }
  if (decision === 'ask' || askReason)
    return {
      action: 'ask' as const,
      reason: askReason ?? `${toolName} requires approval in Permissions.`
    }
  return undefined
}

// A merge can outlive its approval window. Never treat permission to delegate as
// consent to a command that requires a separate, interactive decision.
function assertVerificationAllowed(
  settings: AgentSettings,
  projectId: string | null,
  command: string
) {
  const { permissions, hooks } = settings
  if (
    settings.toolAccess !== 'default' ||
    settings.excludeTools.includes('Bash') ||
    permissions.shell === 'block'
  ) {
    throw new Error(
      'Workspace verification requires shell access. Review tool permissions before merging.'
    )
  }
  const decision = configuredToolDecision('Bash', { command }, projectId, permissions.shell, hooks)
  if (decision?.action === 'block') throw new Error(decision.reason)
  const dangerous = classifyBashCommandIntent(command).intent === 'dangerous'
  if (dangerous && permissions.blockDangerousCommands)
    throw new Error('Blocked dangerous command in workspace verification. Choose a safer check.')
  if (decision?.action === 'ask' || dangerous) {
    const reason = decision?.reason ?? 'This verification command requires approval.'
    throw new Error(
      `${reason} Merge verification cannot prompt. Run the check separately or choose a different check.`
    )
  }
}

/** The worker and its later verification must enforce the same filesystem and egress policy. */
function buildWorkerSandboxPolicy(
  settings: AgentSettings,
  deniedReadPaths: readonly string[],
  getAgentSettings?: () => AgentSettings,
  projectId: string | null = null
) {
  const sandbox = structuredClone(settings.sandbox)
  const posture = resolveSandboxPosture(desktopSandboxOptions(sandbox))
  const windows = posture.engine === 'mxc' || sandbox.mode === 'mxc'
  const bashTimeoutMs = settings.bashTimeoutSeconds * 1_000
  const worktreeBash = {
    sandbox: windows ? ('mxc' as const) : sandbox.mode,
    failClosed: true,
    networkPolicy: posture.networkPolicy,
    denyNetwork: posture.networkPolicy === 'deny',
    allowlistDomains: windows ? undefined : posture.allowlistDomains,
    mxcReadGitMetadata: sandbox.mxcReadGitMetadata,
    mxcToolRoots: sandbox.mxcToolRoots,
    macToolBins: sandbox.macToolBins,
    deniedReadPaths: [...deniedReadPaths],
    defaultTimeoutMs: bashTimeoutMs
  }
  const patchTransaction = {
    verifyTimeoutMs: Math.max(300_000, bashTimeoutMs),
    verifySandboxMode: worktreeBash.sandbox,
    verifySandboxFailClosed: true,
    verifyDenyNetwork: worktreeBash.denyNetwork,
    runVerifyCommand: createPatchVerifyCommandRunner((cwd, command) => {
      const current = getAgentSettings?.() ?? settings
      assertVerificationAllowed(current, projectId, command)
      if (!isDeepStrictEqual(current.sandbox, sandbox)) {
        throw new Error(
          'Sandbox settings changed. Start a new turn to refresh the policy before merging.'
        )
      }
      assertWritableWorkerSandboxSupported({ sandbox: worktreeBash.sandbox })
      return createWorktreeWorkerBashOperations(cwd, worktreeBash)
    })
  }
  return { worktreeBash, patchTransaction }
}

function buildSubagentPolicy(
  settings: AgentSettings,
  effectiveSandboxMode: SandboxMode,
  deniedReadPaths: readonly string[],
  context: AgentPolicyContext,
  projectId: string | null
): SubagentWiringOptions {
  const { research, sandbox } = settings
  if (
    !research.enabled ||
    settings.toolAccess !== 'default' ||
    context.sandboxModeOverride === 'read-only'
  ) {
    return { enabled: false }
  }

  const trimmedCwd = context.cwd?.trim()
  const hasWorkspaceCwd = Boolean(trimmedCwd)
  const canEditWorkspace = hasWorkspaceCwd && effectiveSandboxMode !== 'read-only'
  let worktreeSupported = false
  if (canEditWorkspace) {
    try {
      assertWritableWorkerSandboxSupported({ sandbox: sandbox.mode })
      worktreeSupported = true
    } catch {
      worktreeSupported = false
    }
  }

  const builtIns = canEditWorkspace ? BUILTIN_SUBAGENT_PROFILES : READONLY_BUILTIN_SUBAGENT_PROFILES
  const baseProfiles = builtIns.map((profile) => ({
    ...profile,
    allowedTools: [...profile.allowedTools, 'MessageParent'],
    ...resolveDesktopWorkerLimits(profile, research)
  }))
  const customProfiles = mapCustomResearchRolesToProfiles(research)
  const profiles = customProfiles.length > 0 ? [...baseProfiles, ...customProfiles] : baseProfiles

  const subagents: MutableSubagentWiringOptions = {
    enabled: true,
    ...context.network?.retry,
    noticePermissionKey: createHash('sha256')
      .update(JSON.stringify([settings.permissions, settings.hooks, sandbox, deniedReadPaths]))
      .digest('hex'),
    maxDelegationDepth: context.maxDelegationDepth ?? DEFAULT_SUBAGENT_MAX_DELEGATION_DEPTH,
    maxActiveWorkers: DEFAULT_SUBAGENT_MAX_ACTIVE_WORKERS,
    managedDelegation: true,
    delegationMode: settings.delegateTask ? 'auto' : 'explicit',
    turnLimits: {
      ...workerLimits(research),
      maxTasks: research.limitWorkerStarts ? research.tasks : undefined,
      unlimitedCoderSteps: !research.limitCoderSteps,
      unlimitedReaderSteps: !research.limitReaderSteps,
      unlimitedWorkerTime: !research.limitWorkerTime
    },
    allowFork: research.allowFork,
    profiles,
    replaceBuiltInProfiles: true
  }

  if (trimmedCwd) {
    const workspaceIsolation = context.worktrees?.forWorkspace(trimmedCwd)
    if (workspaceIsolation) {
      subagents.fileLeases = workspaceIsolation.fileLeases
      if (worktreeSupported) {
        subagents.worktreePool = workspaceIsolation.worktreePool
      }
    }
  }

  if (worktreeSupported && trimmedCwd) {
    const isolation = buildWorkerSandboxPolicy(
      settings,
      deniedReadPaths,
      context.getAgentSettings,
      projectId
    )
    subagents.worktreeBash = isolation.worktreeBash
    subagents.patchTransaction = {
      ...isolation.patchTransaction,
      preserveWorktreeOnPatchFailure: true
    }
  }

  if (context.getRootEvidence) {
    subagents.getRootEvidence = context.getRootEvidence
  }
  if (context.resolveSubagentProvider) {
    subagents.resolveProvider = context.resolveSubagentProvider
  }

  return subagents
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
  const countedToolCallIds = new Set<string>()
  let calls = 0
  const interceptors: ToolInterceptors = {}
  if (maxTools || decisions.size || hooks.some((rule) => rule.enabled)) {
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
      return configuredToolDecision(
        toolName,
        HookInputFieldsSchema.parse(input),
        projectId,
        decisions.get(toolName),
        hooks
      )
    }
  }

  const projectOverride =
    projectId && context.workspace
      ? context.workspace.projects.find((item) => item.id === projectId)
      : undefined
  const discoverGuidance =
    projectOverride?.discoverGuidance ?? context.workspace?.discoverGuidance ?? true

  const { defaultApprovalMode } = settings
  const effectiveSandboxMode: SandboxMode =
    context.sandboxModeOverride ?? context.sandboxMode ?? settings.defaultSandboxMode
  const effectiveApprovalMode: ApprovalMode =
    context.approvalModeOverride ?? context.approvalMode ?? defaultApprovalMode

  const deniedReadPaths = buildDeniedReadPaths(context.userDataDir, sandbox.deniedReadPaths)
  const sandboxPosture = resolveSandboxPosture({
    ...desktopSandboxOptions(sandbox),
    sandboxMode: effectiveSandboxMode,
    deniedReadPaths,
    inWorktree: context.inWorktree
  })
  const activeSandbox = sandboxPosture.engine
  const bashOperations = createLocalBashOperations({
    sandbox: activeSandbox === 'mxc' ? activeSandbox : sandbox.mode,
    sandboxMode: sandboxPosture.mode,
    networkPolicy: sandboxPosture.networkPolicy,
    allowlistDomains: sandboxPosture.allowlistDomains,
    mxcReadGitMetadata: sandbox.mxcReadGitMetadata,
    mxcToolRoots: sandbox.mxcToolRoots,
    macToolBins: sandbox.macToolBins,
    failClosed: sandboxPosture.failClosed,
    denyNetwork: sandboxPosture.networkPolicy === 'deny',
    deniedReadPaths,
    inWorktree: sandboxPosture.inWorktree
  })

  const subagents = buildSubagentPolicy(
    settings,
    effectiveSandboxMode,
    deniedReadPaths,
    context,
    projectId
  )
  const policy: TurnPolicy = {
    defaultSandboxMode: settings.defaultSandboxMode,
    defaultApprovalMode,
    sandboxMode: effectiveSandboxMode,
    approvalMode: effectiveApprovalMode,
    networkPolicy: sandboxPosture.networkPolicy,
    allowlistDomains: [...sandboxPosture.allowlistDomains],
    sandboxPosture,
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
    codeMode: (() => {
      const loadout = effectiveCodeMode(settings)
      if (loadout === 'off') return { loadout: 'off' }
      return {
        loadout,
        approvalReplay: { enabled: true },
        editPlan: { enabled: true }
      }
    })(),
    subagents,
    maxTotalWorkerTokens: research.workerTokens || undefined,
    maxConsecutiveResearchFailures: research.consecutiveFailures || undefined,
    researchLimits: {
      allowFork: research.allowFork,
      maxSteps: research.steps,
      maxTasks: subagents.turnLimits?.maxTasks,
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

  if (context.sandboxModeOverride !== undefined) {
    policy.sandboxModeOverride = context.sandboxModeOverride
  }
  if (context.approvalModeOverride !== undefined) {
    policy.approvalModeOverride = context.approvalModeOverride
  }
  if (context.onHumanApprovalConfirmed !== undefined) {
    policy.onHumanApprovalConfirmed = context.onHumanApprovalConfirmed
  }
  if (context.approvalGrants !== undefined) {
    policy.approvalGrants = context.approvalGrants
  }
  if (context.grantContext !== undefined) {
    policy.grantContext = context.grantContext
  }

  if (usesAutomaticReview(effectiveApprovalMode) && context.classifyPermission) {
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

export {
  type AgentPolicyContext,
  buildDeniedReadPaths,
  buildSubagentPolicy,
  buildWorkerSandboxPolicy,
  createAgentPolicy,
  desktopSandboxOptions,
  reportWorkers
}
