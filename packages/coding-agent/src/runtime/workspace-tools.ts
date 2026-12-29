import type { TelemetryContext } from '@mico/agent-core'
import type { CacheRetention, ChatProvider, ThinkingSelection } from '@mico/ai-providers'
import {
  BUILTIN_SUBAGENT_PROFILES,
  type CodeModeExecutionEvent,
  type CodeModeLoadout,
  canDelegateAtDepth,
  hasMutatingSubagentTool,
  type SandboxMode,
  type SandboxNetworkPolicy,
  type SubagentProfile
} from '@mico/protocol'
import type { FileLeaseRegistry } from '../agents/isolation/file-leases'
import type {
  WorktreePool,
  WorktreeWorkerBashOperationsOptions
} from '../agents/isolation/worktree-pool'
import {
  createSubagentTools,
  type OrchestratedSubagentProvider,
  type OrchestrationAfterDelegateContext,
  type OrchestrationAfterDelegateDecision,
  type OrchestrationBeforeDelegateContext,
  type OrchestrationBeforeDelegateDecision,
  type OrchestrationRootEvidence,
  type SharedOrchestrationTreeState,
  SubagentCoordinator,
  type SubagentCoordinatorOptions,
  type SubagentForkContext,
  type SubagentPatchOptions,
  type Tier1AuthorizationContext,
  type Tier1AuthorizationDecision
} from '../agents/orchestration'
import type { TurnObservations } from '../context/observations'
import { rememberDenials } from '../governance/policy'
import type { IfcTaintFlags } from '../governance/policy/ifc-sink-policy'
import type { SandboxPosture } from '../governance/sandbox'
import {
  type CodeModeAgentOp,
  type CodeModeDeterministicConfig,
  type CodeModeExecutionLimits,
  type CodeModePromptSummary,
  type CodeModeReplayLog,
  type CodeModeSandboxExecutor,
  type CodeModeUnifiedRpcRequest,
  renderCodeModePromptSummary,
  resolvePreparedCodeModeCatalog
} from '../governance/sandbox/code-mode'
import type { MemoryContext } from '../memory/schema'
import type { CodeModeReplayStorePort, CodeModeStorePort } from '../ports/code-mode'
import type { ToolProfile } from '../ports/execution-policy'
import type { SubagentEventSink } from '../ports/subagent-events'
import type { AgentOrchestrationPort } from '../ports/subagent-orchestrator'
import type { SubagentRunStorePort } from '../ports/subagent-run-store'
import type { SkillSnapshot } from '../skills/snapshot'
import { createBashTool } from '../tools/bash-tool'
import {
  type CodeModeEditPlanStore,
  createEditPlanTools,
  createRunCodeTool,
  createStepApprovalBridge,
  type RunCodeToolOptions
} from '../tools/code-mode'
import { type RegisteredAgentTool, registerTool } from '../tools/contract'
import type { ToolInterceptors } from '../tools/execution/interceptors'
import { createNestedToolCallRunner } from '../tools/execution/nested-runner'
import { createEditTool } from '../tools/filesystem/edit-tool'
import { FileContentTracker } from '../tools/filesystem/file-content-tracker'
import { createReadTool } from '../tools/filesystem/read-tool'
import { createGlobTool, createGrepTool } from '../tools/filesystem/search-tool'
import { createWriteTool } from '../tools/filesystem/write-tool'
import { createFoldContextTool, type FoldContextOptions } from '../tools/fold-context-tool'
import {
  buildMcpCodeModeDescriptors,
  createMcpTools,
  type McpSpillObservationHook,
  type McpTool
} from '../tools/mcp-tools'
import { createMemoryTools } from '../tools/memory-tools'
import type { WorkspaceOperations } from '../tools/operations'
import { createLocalBashOperations, resolveSandboxPosture } from '../tools/operations/bash'
import { createReadToolResult } from '../tools/read-tool-result'
import { ToolRegistry, type ToolRegistryOptions } from '../tools/registry'
import {
  createLoadSkillTool,
  createReadSkillResourceTool,
  createSearchSkillsTool
} from '../tools/skill-tools'
import {
  createTaskGraphTools,
  type TaskGraphEvidenceVerifier,
  type TaskGraphStore
} from '../tools/task-graph-tool'
import { createTaskProgressTools, type TaskProgress } from '../tools/task-progress-tool'
import { createInMemoryCodeModeStore } from './session-runtime'

const CODE_ONLY_OUTER_TOOLS = new Set(['RunCode', 'ReadToolResult', 'FoldContext'])

type WorkspaceCodeModeApprovalReplayOptions = {
  readonly enabled?: boolean
  readonly maxEpochs?: number
  readonly deterministic?: CodeModeDeterministicConfig
  readonly replayLog?: CodeModeReplayLog<CodeModeUnifiedRpcRequest>
}

type WorkspaceCodeModeEditPlanOptions = {
  readonly enabled?: boolean
  readonly store?: CodeModeEditPlanStore
  readonly contentTracker?: FileContentTracker
  readonly allowProtectedPaths?: boolean
  readonly useGitSnapshotBackup?: boolean
}

type WorkspaceCodeModeOptions = {
  /**
   * Code Mode tool loadout:
   * - `'off'`: disable `RunCode`.
   * - `'hybrid'` (default when `toolProfile === 'full'` and `cwd` exists): expose normal
   *   workspace tools + `RunCode`.
   * - `'code-only'`: expose ONLY `RunCode`, `ReadToolResult`, and `FoldContext` at Token 0,
   *   while all other workspace/MCP/subagent tools remain callable inside `RunCode`.
   */
  loadout?: CodeModeLoadout
  /** Legacy boolean switch mapped to `'hybrid'` (`true`) or `'off'` (`false`). */
  enabled?: boolean
  executor?: CodeModeSandboxExecutor<CodeModeUnifiedRpcRequest>
  limits?: CodeModeExecutionLimits
  maxEpochs?: number
  deterministic?: CodeModeDeterministicConfig
  replayLog?: CodeModeReplayLog<CodeModeUnifiedRpcRequest>
  store?: CodeModeStorePort
  replayStore?: CodeModeReplayStorePort
  getInitialTaint?: () => Partial<IfcTaintFlags> | undefined
  onTaintObserved?: (summary: IfcTaintFlags) => void
  onCodeModeEvent?: (event: CodeModeExecutionEvent) => void
  approvalReplay?: WorkspaceCodeModeApprovalReplayOptions
  editPlan?: WorkspaceCodeModeEditPlanOptions
}

type SubagentWiringOptions = {
  readonly enabled?: boolean
  readonly sessionId?: string
  readonly provider?: ChatProvider
  readonly coordinator?: AgentOrchestrationPort
  readonly onCoordinatorCreated?: (coordinator: SubagentCoordinator) => void
  readonly store?: SubagentRunStorePort
  readonly taskGraphStore?: TaskGraphStore
  readonly eventSink?: SubagentEventSink
  readonly sharedTreeState?: SharedOrchestrationTreeState
  readonly worktreePool?: WorktreePool
  readonly fileLeases?: FileLeaseRegistry
  readonly worktreeBash?: WorktreeWorkerBashOperationsOptions
  readonly patchTransaction?: SubagentPatchOptions
  readonly currentDepth?: number
  readonly maxDelegationDepth?: number
  readonly maxActiveWorkers?: number
  readonly turnLimits?: SubagentCoordinatorOptions['turnLimits']
  readonly foregroundOnly?: boolean
  /** The host sets worker budgets and coordinates launches for model-driven assignments. */
  readonly managedDelegation?: boolean
  /** Opaque fingerprint of host permissions not visible through the tool registry. */
  readonly noticePermissionKey?: string
  /** Prompt guidance only. Tool availability is controlled by enabled and the tool allowlist. */
  readonly delegationMode?: 'auto' | 'explicit'
  readonly callerCanDelegate?: SubagentCoordinatorOptions['callerCanDelegate']
  readonly profiles?: readonly SubagentProfile[]
  readonly replaceBuiltInProfiles?: boolean
  readonly resolveProvider?: SubagentCoordinatorOptions['resolveProvider']
  readonly allowFork?: boolean
  readonly forkStaggerMs?: number
  readonly delay?: SubagentCoordinatorOptions['delay']
  readonly foregroundPromoteAfterMs?: number
  readonly defaultMaxOutputTokens?: number
  readonly stepStallTimeoutMs?: number
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
  readonly dontAsk?: boolean
  readonly getForkContext?: () => SubagentForkContext | undefined
  readonly outputValidator?: SubagentCoordinatorOptions['outputValidator']
  readonly textGeneration?: SubagentCoordinatorOptions['textGeneration']
  readonly createChildRegistry?: SubagentCoordinatorOptions['createChildRegistry']
  readonly onSpillArtifact?: SubagentCoordinatorOptions['onSpillArtifact']
  readonly resolveMcpToolAnnotations?: SubagentCoordinatorOptions['resolveMcpToolAnnotations']
  readonly authorizeTier1Manifests?: (
    context: Tier1AuthorizationContext
  ) => Promise<Tier1AuthorizationDecision> | Tier1AuthorizationDecision
  readonly onBeforeDelegate?: (
    context: OrchestrationBeforeDelegateContext
  ) =>
    | Promise<OrchestrationBeforeDelegateDecision | void>
    | OrchestrationBeforeDelegateDecision
    | void
  readonly onAfterDelegate?: (
    context: OrchestrationAfterDelegateContext
  ) =>
    | Promise<OrchestrationAfterDelegateDecision | void>
    | OrchestrationAfterDelegateDecision
    | void
  readonly rootEvidence?: OrchestrationRootEvidence
  readonly getRootEvidence?: () => OrchestrationRootEvidence | undefined
  readonly createRunId?: SubagentCoordinatorOptions['createRunId']
  readonly createWorkerId?: SubagentCoordinatorOptions['createWorkerId']
  readonly now?: SubagentCoordinatorOptions['now']
  readonly parentRunId?: string
  readonly getParentRunId?: () => string | undefined
}

/** @deprecated Use `SubagentWiringOptions` instead. Retained temporarily for desktop host migration. */
type LegacyResearchLimits = {
  readonly maxTasks?: number
  readonly maxSteps?: number
  readonly timeoutMs?: number
  readonly allowFork?: boolean
  readonly instructions?: string
}

/** @deprecated Use `SubagentWiringOptions.profiles` instead. Retained temporarily for desktop host migration. */
type LegacyResearchRoleDefinition = {
  readonly id: string
  readonly name: string
  readonly instructions: string
  readonly defaultMode?: 'isolated' | 'fork'
  readonly modelKey?: string
  readonly thinkingEffort?: ThinkingSelection
}

/** @deprecated Use `SubagentWiringOptions.resolveProvider` instead. Retained temporarily for desktop host migration. */
type LegacyResolvedResearchProvider = {
  readonly provider: ChatProvider
  readonly providerId?: string
  readonly modelId?: string
  readonly modelKey?: string
  readonly thinkingEffort?: ThinkingSelection
}

/** @deprecated Use `SubagentWiringOptions` (`subagents`) instead. Retained temporarily for desktop host migration. */
type WorkspaceDelegateTaskOptions = {
  readonly enabled?: boolean
  readonly provider?: ChatProvider
  readonly profiles?: readonly SubagentProfile[]
  readonly replaceBuiltInProfiles?: boolean
  readonly resolveProvider?: SubagentCoordinatorOptions['resolveProvider']
  readonly currentDepth?: number
  readonly maxDelegationDepth?: number
  readonly callerCanDelegate?: SubagentCoordinatorOptions['callerCanDelegate']
  readonly allowFork?: boolean
  readonly dontAsk?: boolean
  readonly createChildRegistry?: SubagentCoordinatorOptions['createChildRegistry']
  readonly onSpillArtifact?: SubagentCoordinatorOptions['onSpillArtifact']
  readonly worktreePool?: WorktreePool
  readonly fileLeases?: FileLeaseRegistry
  readonly worktreeBash?: WorktreeWorkerBashOperationsOptions
  readonly patchTransaction?: SubagentPatchOptions
  readonly onBeforeDelegate?: SubagentCoordinatorOptions['onBeforeDelegate']
  readonly onAfterDelegate?: SubagentCoordinatorOptions['onAfterDelegate']
  readonly rootEvidence?: OrchestrationRootEvidence
  readonly getRootEvidence?: () => OrchestrationRootEvidence | undefined
}

type WorkspaceToolOptions = ToolRegistryOptions & {
  sessionId?: string
  observations?: TurnObservations
  skills?: SkillSnapshot
  authorizedSkillIds?: readonly string[]
  memory?: MemoryContext
  mcpTools?: readonly McpTool[]
  onSpillObservation?: McpSpillObservationHook
  foldContext?: FoldContextOptions
  subagents?: SubagentWiringOptions
  onCodeModeAgentTools?: (names: readonly string[]) => void
  onCodeModePromptSummary?: (summary: CodeModePromptSummary) => void
  getForkContext?: () => SubagentForkContext | undefined
  /** @deprecated Pass `subagents.provider` instead. */
  researchProvider?: ChatProvider
  /** @deprecated Pass `subagents` options instead. */
  researchLimits?: LegacyResearchLimits
  /** @deprecated Pass `subagents.profiles` instead. */
  researchRoles?: readonly LegacyResearchRoleDefinition[]
  /** @deprecated Pass `subagents.resolveProvider` instead. */
  resolveResearchProvider?: (roleId?: string) => LegacyResolvedResearchProvider | undefined
  parentModelKey?: string
  /** @deprecated Use `subagents.turnLimits.maxTotalWorkerTokens` instead. */
  maxTotalWorkerTokens?: number
  /** @deprecated Use `subagents.turnLimits.maxConsecutiveFailures` instead. */
  maxConsecutiveResearchFailures?: number
  projectInstructions?: string
  cacheRetention?: CacheRetention
  /** @deprecated Pass `getForkContext` or `subagents.getForkContext` instead. */
  getResearchForkContext?: () => SubagentForkContext | undefined
  telemetry?: TelemetryContext
  readTaskProgress?: () => TaskProgress | null
  taskGraphStore?: TaskGraphStore
  getProgramInitialTaint?: () => Partial<IfcTaintFlags> | undefined
  onProgramTaintObserved?: (summary: IfcTaintFlags) => void
  codeMode?: WorkspaceCodeModeOptions
  /** @deprecated Pass `subagents` instead. */
  delegateTask?: WorkspaceDelegateTaskOptions
  /** Optional inner interceptor override (sharing runtime before/after hooks with side-channel hint capture). */
  codeModeInterceptors?: ToolInterceptors
  drainProgramHints?: (parentToolCallId: string) => readonly string[]
  toolProfile?: ToolProfile
  includeTools?: readonly string[]
  excludeTools?: readonly string[]
  customTools?: readonly RegisteredAgentTool[]
  operations?: WorkspaceOperations
  contentTracker?: FileContentTracker
  bashDefaultTimeoutMs?: number
  sandboxMode?: SandboxMode
  networkPolicy?: SandboxNetworkPolicy
  allowlistDomains?: readonly string[]
}

function resolveEffectiveCodeModeLoadout(
  profile: ToolProfile,
  cwd: string | null,
  codeMode: WorkspaceCodeModeOptions | undefined
): CodeModeLoadout {
  if (profile !== 'full' || !cwd) return 'off'
  if (codeMode?.loadout !== undefined) return codeMode.loadout
  if (codeMode?.enabled === false) return 'off'
  if (codeMode?.enabled === true) return 'hybrid'
  return 'hybrid'
}

/**
 * Returns true when at least one configured subagent profile carries mutating tools
 * and the turn is not restricted to foreground-only or read-only execution.
 */
function hasWritableSubagentProfile(
  subagents: SubagentWiringOptions | undefined,
  legacyDelegate: WorkspaceDelegateTaskOptions | undefined,
  sandboxMode: SandboxMode | undefined
): boolean {
  if (subagents?.foregroundOnly === true) return false
  if (sandboxMode === 'read-only') return false
  const replaceBuiltIn =
    subagents?.replaceBuiltInProfiles ?? legacyDelegate?.replaceBuiltInProfiles ?? false
  const profiles = subagents?.profiles ?? legacyDelegate?.profiles
  if (replaceBuiltIn) {
    return (profiles ?? []).some((profile) => hasMutatingSubagentTool(profile.allowedTools))
  }
  const merged = new Map<string, SubagentProfile>()
  for (const builtIn of BUILTIN_SUBAGENT_PROFILES) {
    merged.set(builtIn.id, builtIn)
  }
  if (profiles) {
    for (const custom of profiles) {
      merged.set(custom.id, custom)
    }
  }
  return [...merged.values()].some((profile) => hasMutatingSubagentTool(profile.allowedTools))
}

function mapLegacyResearchRolesToProfiles(
  roles: readonly LegacyResearchRoleDefinition[],
  limits?: LegacyResearchLimits
): SubagentProfile[] {
  const maxSteps =
    limits?.maxSteps !== undefined && limits.maxSteps > 0 ? Math.floor(limits.maxSteps) : 6
  const timeoutMs =
    limits?.timeoutMs !== undefined && limits.timeoutMs > 0 ? Math.floor(limits.timeoutMs) : 120_000
  return roles.map((role) => ({
    id: role.id,
    name: role.name,
    description: `Read-only research role (${role.name}).`,
    instructions: role.instructions,
    allowedTools: ['Read', 'Glob', 'Grep', 'RunCode', 'ReadToolResult'],
    mcpGate: { readOnlyOnly: true, excludeDestructive: true },
    contextMode: role.defaultMode ?? 'isolated',
    approvalMode: 'ask',
    sandboxMode: 'read-only',
    modelKey: role.modelKey,
    thinkingEffort: role.thinkingEffort,
    maxSteps,
    maxToolCalls: 16,
    maxInputTokens: 48_000,
    timeoutMs,
    canDelegate: false
  }))
}

function mergeCustomTools(
  baseTools: readonly RegisteredAgentTool[],
  customTools: readonly RegisteredAgentTool[] | undefined
): RegisteredAgentTool[] {
  if (!customTools?.length) return [...baseTools]
  const merged = [...baseTools]
  const indexByName = new Map(merged.map((tool, index) => [tool.definition.name, index]))
  for (const custom of customTools) {
    const existingIndex = indexByName.get(custom.definition.name)
    if (existingIndex !== undefined) {
      merged[existingIndex] = custom
    } else {
      indexByName.set(custom.definition.name, merged.length)
      merged.push(custom)
    }
  }
  return merged
}

function createDeferredOrchestrationPort(
  getCoordinator: () => AgentOrchestrationPort | undefined
): AgentOrchestrationPort {
  const requirePort = (): AgentOrchestrationPort => {
    const port = getCoordinator()
    if (!port) {
      throw new Error('Subagent coordinator is not initialized.')
    }
    return port
  }
  return {
    spawnOperation: (input) => requirePort().spawnOperation?.(input) ?? { kind: 'unknown' },
    sendOperation: async (runId) =>
      (await requirePort().sendOperation?.(runId)) ?? { kind: 'unknown' },
    spawn: (req, ctx) => requirePort().spawn(req, ctx),
    send: (input, ctx) => requirePort().send(input, ctx),
    wait: (input, ctx) => requirePort().wait(input, ctx),
    stop: (req, ctx) => requirePort().stop(req, ctx),
    list: (filter) => requirePort().list(filter),
    promoteToBackground: (runId) => requirePort().promoteToBackground(runId),
    inspectWorktreeDiff: (runId, opts) => requirePort().inspectWorktreeDiff(runId, opts),
    mergeWorktree: (runId, req) => requirePort().mergeWorktree(runId, req),
    discardWorktree: (runId, reason) => requirePort().discardWorktree(runId, reason),
    drain: (reason) => requirePort().drain(reason)
  }
}

/** Composes capabilities; the registry only owns authorization and execution. */
function createWorkspaceTools(
  cwd: string | null,
  options: WorkspaceToolOptions = {}
): ToolRegistry {
  const profile = options.toolProfile ?? 'full'
  const effectiveLoadout = resolveEffectiveCodeModeLoadout(profile, cwd, options.codeMode)
  const requestApproval = rememberDenials(options.requestApproval)
  let effectiveSandboxPosture: SandboxPosture | undefined
  if (options.sandboxPosture !== undefined) {
    effectiveSandboxPosture = {
      ...options.sandboxPosture,
      mode: options.sandboxMode ?? options.sandboxPosture.mode,
      networkPolicy: options.networkPolicy ?? options.sandboxPosture.networkPolicy,
      allowlistDomains:
        options.allowlistDomains !== undefined
          ? [...options.allowlistDomains]
          : options.sandboxPosture.allowlistDomains
    }
  } else if (options.sandboxMode !== undefined || options.networkPolicy !== undefined) {
    effectiveSandboxPosture = resolveSandboxPosture({
      sandbox: options.activeSandbox ?? 'auto',
      sandboxMode: options.sandboxMode,
      networkPolicy: options.networkPolicy,
      allowlistDomains: options.allowlistDomains,
      deniedReadPaths: options.deniedReadPaths
    })
  }

  const registryOptions: ToolRegistryOptions = {}
  if (options.approvalMode !== undefined) registryOptions.approvalMode = options.approvalMode
  if (effectiveSandboxPosture !== undefined) {
    registryOptions.sandboxPosture = effectiveSandboxPosture
  }
  if (requestApproval !== undefined) registryOptions.requestApproval = requestApproval
  if (options.requestApproval !== undefined) {
    registryOptions.childBaseRequestApproval = options.requestApproval
  }
  if (options.classifyPermission !== undefined) {
    registryOptions.classifyPermission = options.classifyPermission
  }
  if (options.classifyPermissionTimeoutMs !== undefined) {
    registryOptions.classifyPermissionTimeoutMs = options.classifyPermissionTimeoutMs
  }
  if (options.autoAllowSafeCommands !== undefined) {
    registryOptions.autoAllowSafeCommands = options.autoAllowSafeCommands
  }
  if (options.blockDangerousCommands !== undefined) {
    registryOptions.blockDangerousCommands = options.blockDangerousCommands
  }
  if (options.protectSensitiveReads !== undefined) {
    registryOptions.protectSensitiveReads = options.protectSensitiveReads
  }
  if (options.deniedReadPaths !== undefined) {
    registryOptions.deniedReadPaths = options.deniedReadPaths
  }
  const effectiveActiveSandbox = options.activeSandbox ?? effectiveSandboxPosture?.engine
  if (effectiveActiveSandbox !== undefined) registryOptions.activeSandbox = effectiveActiveSandbox
  if (options.sessionRules !== undefined) registryOptions.sessionRules = options.sessionRules
  if (options.allowGrantSuggestions === false) registryOptions.allowGrantSuggestions = false
  if (options.approvalGrants !== undefined) registryOptions.approvalGrants = options.approvalGrants
  if (options.grantContext !== undefined) registryOptions.grantContext = options.grantContext
  if (options.onHumanApprovalConfirmed !== undefined) {
    registryOptions.onHumanApprovalConfirmed = options.onHumanApprovalConfirmed
  }
  if (options.onApprovalWaitChange !== undefined) {
    registryOptions.onApprovalWaitChange = options.onApprovalWaitChange
  }
  if (options.pauseTimer !== undefined) registryOptions.pauseTimer = options.pauseTimer
  if (options.onAuthorizationDecision !== undefined) {
    registryOptions.onAuthorizationDecision = options.onAuthorizationDecision
  }
  if (options.onNestedExecutionSettled) {
    registryOptions.onNestedExecutionSettled = options.onNestedExecutionSettled
  }
  if (options.interceptors !== undefined) registryOptions.interceptors = options.interceptors
  if (options.hookTimeoutMs !== undefined) registryOptions.hookTimeoutMs = options.hookTimeoutMs

  const readToolResultTool =
    profile === 'full' && cwd && options.observations
      ? registerTool(createReadToolResult(options.observations))
      : undefined
  const mcpToolList =
    profile === 'full' && cwd && options.mcpTools?.length
      ? createMcpTools(
          options.mcpTools,
          options.onSpillObservation !== undefined
            ? { onSpillObservation: options.onSpillObservation }
            : undefined
        )
      : undefined
  const skillSearchTool =
    profile === 'full' &&
    options.skills &&
    options.skills.skills.some((skill) => !skill.disableModelInvocation)
      ? registerTool(createSearchSkillsTool(options.skills))
      : undefined
  const loadSkillTool =
    profile === 'full' && options.skills
      ? registerTool(createLoadSkillTool(options.skills, options.authorizedSkillIds))
      : undefined
  const readSkillResourceTool =
    profile === 'full' && options.skills
      ? registerTool(createReadSkillResourceTool(options.skills, options.authorizedSkillIds))
      : undefined
  const memoryTools =
    profile === 'full' && options.memory
      ? (() => {
          const [search, remember, forget] = createMemoryTools(options.memory)
          return [registerTool(search), registerTool(remember), registerTool(forget)]
        })()
      : undefined

  let editPlanRegistered: RegisteredAgentTool[] = []
  let baseTools: RegisteredAgentTool[] = []
  let taskEvidenceVerifier: TaskGraphEvidenceVerifier | undefined
  const effectiveTaskGraphStore = options.taskGraphStore ?? options.subagents?.taskGraphStore
  if (cwd) {
    const contentTracker = options.contentTracker ?? new FileContentTracker()
    const readTool = registerTool(
      createReadTool({ operations: options.operations?.read, contentTracker })
    )
    const searchToolOptions = {
      operations: options.operations?.search,
      protectSensitiveReads: options.protectSensitiveReads,
      deniedReadPaths: options.deniedReadPaths
    }
    const globTool = registerTool(createGlobTool(searchToolOptions))
    const grepTool = registerTool(createGrepTool(searchToolOptions))
    const writeTool = registerTool(
      createWriteTool({ operations: options.operations?.write, contentTracker })
    )
    const editTool = registerTool(
      createEditTool({ operations: options.operations?.edit, contentTracker })
    )
    const bashOperations =
      options.operations?.bash ??
      (effectiveSandboxPosture !== undefined
        ? createLocalBashOperations({
            sandbox: effectiveSandboxPosture.engine,
            unavailableBackend: effectiveSandboxPosture.unavailableBackend,
            sandboxMode: effectiveSandboxPosture.mode,
            networkPolicy: effectiveSandboxPosture.networkPolicy,
            allowlistDomains: effectiveSandboxPosture.allowlistDomains,
            failClosed: effectiveSandboxPosture.failClosed,
            deniedReadPaths: options.deniedReadPaths,
            inWorktree: effectiveSandboxPosture.inWorktree
          })
        : undefined)
    const bashTool = registerTool(
      createBashTool({
        operations: bashOperations,
        defaultTimeoutMs: options.bashDefaultTimeoutMs,
        onFullOutput: options.observations
          ? (fullOutput, meta) =>
              options.observations?.storeExternal(fullOutput, {
                toolName: 'Bash',
                kind: meta.isError ? 'bash_error_output' : 'bash_output'
              })
          : undefined
      })
    )

    if (profile === 'minimal') {
      baseTools.push(readTool, writeTool, editTool, bashTool)
    } else if (profile === 'read-only') {
      baseTools.push(readTool, globTool, grepTool)
    } else if (profile === 'standard') {
      baseTools.push(readTool, writeTool, editTool, bashTool, globTool, grepTool)
    } else {
      baseTools.push(readTool, globTool, grepTool, editTool, writeTool, bashTool)
      if (options.codeMode?.editPlan?.enabled !== false) {
        const [planEditsTool, applyEditPlanTool] = createEditPlanTools({
          store: options.codeMode?.editPlan?.store,
          contentTracker: options.codeMode?.editPlan?.contentTracker ?? contentTracker,
          allowProtectedPaths: options.codeMode?.editPlan?.allowProtectedPaths,
          useGitSnapshotBackup: options.codeMode?.editPlan?.useGitSnapshotBackup
        })
        editPlanRegistered = [registerTool(planEditsTool), registerTool(applyEditPlanTool)]
        baseTools.push(...editPlanRegistered)
      }
      if (readToolResultTool) baseTools.push(readToolResultTool)
      if (options.readTaskProgress) {
        const [read, record] = createTaskProgressTools(
          options.readTaskProgress,
          options.memory ? { memory: options.memory } : undefined
        )
        baseTools.push(registerTool(read), registerTool(record))
      }
      if (effectiveTaskGraphStore) {
        const [readGraph, updateGraph] = createTaskGraphTools(effectiveTaskGraphStore, {
          verifyEvidence: (node) => taskEvidenceVerifier?.(node) === true
        })
        baseTools.push(registerTool(readGraph), registerTool(updateGraph))
      }
      if (mcpToolList) {
        baseTools.push(...mcpToolList)
      }
    }
  }

  if (profile === 'full') {
    if (options.foldContext) {
      baseTools.push(registerTool(createFoldContextTool(options.foldContext)))
    }
    if (skillSearchTool) baseTools.push(skillSearchTool)
    if (loadSkillTool && readSkillResourceTool) {
      baseTools.push(loadSkillTool, readSkillResourceTool)
    }
    if (memoryTools) {
      baseTools.push(...memoryTools)
    }
  }

  const allowedSet = options.includeTools !== undefined ? new Set(options.includeTools) : undefined
  const excludedSet = options.excludeTools !== undefined ? new Set(options.excludeTools) : undefined

  if (allowedSet !== undefined) {
    baseTools = baseTools.filter((tool) => allowedSet.has(tool.definition.name))
  }

  baseTools = mergeCustomTools(baseTools, options.customTools)

  if (excludedSet !== undefined) {
    baseTools = baseTools.filter((tool) => !excludedSet.has(tool.definition.name))
  }

  // Determine whether multi-agent orchestration tools are active for this registry.
  const subagents = options.subagents
  const legacyDelegate = options.delegateTask
  const subagentEnabled = subagents?.enabled !== false
  const subagentProvider =
    subagents?.provider ?? legacyDelegate?.provider ?? options.researchProvider
  const currentDepth = subagents?.currentDepth ?? legacyDelegate?.currentDepth ?? 0
  const maxDelegationDepth = subagents?.maxDelegationDepth ?? legacyDelegate?.maxDelegationDepth
  const callerCanDelegate = subagents?.callerCanDelegate ?? legacyDelegate?.callerCanDelegate
  const depthAllowed = canDelegateAtDepth(currentDepth, maxDelegationDepth, callerCanDelegate)

  const existingNames = new Set(baseTools.map((tool) => tool.definition.name))
  const anySubagentToolAllowed = ['SpawnAgent', 'SendAgent', 'WaitAgents', 'StopAgent'].some(
    (name) =>
      !existingNames.has(name) && (!allowedSet || allowedSet.has(name)) && !excludedSet?.has(name)
  )

  const subagentsActive = Boolean(
    profile === 'full' &&
      cwd &&
      subagentEnabled &&
      depthAllowed &&
      anySubagentToolAllowed &&
      (subagents?.coordinator !== undefined || subagentProvider !== undefined)
  )

  let boundOrchestrator: AgentOrchestrationPort | undefined = subagents?.coordinator
  const resolvedSubagentSessionId = subagents?.sessionId ?? options.sessionId ?? 'workspace-session'
  const bindTaskEvidenceVerifier = (coordinator: SubagentCoordinator | undefined): void => {
    if (coordinator) {
      taskEvidenceVerifier = (node) =>
        Boolean(
          node.evidenceReceiptId &&
            coordinator.isVerifiedTaskReceipt(node.evidenceReceiptId, node.nodeId)
        )
      return
    }
    const fallbackStore = subagents?.store
    if (fallbackStore) {
      taskEvidenceVerifier = (node) => {
        const receiptId = node.evidenceReceiptId?.trim()
        if (!receiptId || !receiptId.startsWith('subagent:')) return false
        const runId = receiptId.slice('subagent:'.length)
        if (!runId) return false
        const maybeRun = fallbackStore.getRun(runId)
        if (!maybeRun || 'then' in maybeRun) return false
        if (maybeRun.sessionId !== resolvedSubagentSessionId) return false
        if (maybeRun.state !== 'completed' && maybeRun.state !== 'merged') return false
        if (maybeRun.taskNodeId !== undefined && maybeRun.taskNodeId !== node.nodeId) return false
        return true
      }
    }
  }
  bindTaskEvidenceVerifier(
    boundOrchestrator instanceof SubagentCoordinator ? boundOrchestrator : undefined
  )
  const orchestratorPort: AgentOrchestrationPort | undefined = subagentsActive
    ? (boundOrchestrator ?? createDeferredOrchestrationPort(() => boundOrchestrator))
    : undefined

  const allWorkspaceTools: RegisteredAgentTool[] = [...baseTools]
  const parentOrchestrationTools: string[] = []
  if (orchestratorPort !== undefined) {
    const parentCanMutate = baseTools.some((tool) =>
      hasMutatingSubagentTool([tool.definition.name])
    )
    const subagentTools = createSubagentTools(
      orchestratorPort,
      subagents?.foregroundOnly,
      subagents?.managedDelegation,
      {
        writableWorkers:
          parentCanMutate &&
          hasWritableSubagentProfile(
            subagents,
            legacyDelegate,
            effectiveSandboxPosture?.mode ?? options.sandboxMode
          )
      }
    ).filter((tool) => {
      const name = tool.definition.name
      if (existingNames.has(name)) return false
      if (allowedSet && !allowedSet.has(name)) return false
      if (excludedSet?.has(name)) return false
      return true
    })
    allWorkspaceTools.push(...subagentTools)
    parentOrchestrationTools.push(...subagentTools.map((tool) => tool.definition.name))
  }

  const runCodeAllowedByFilters =
    (!allowedSet || allowedSet.has('RunCode')) && !excludedSet?.has('RunCode')
  const shouldWireRunCode = Boolean(
    cwd &&
      profile === 'full' &&
      effectiveLoadout !== 'off' &&
      runCodeAllowedByFilters &&
      !allWorkspaceTools.some((tool) => tool.definition.name === 'RunCode')
  )

  let runCodeTool: RegisteredAgentTool | undefined
  if (shouldWireRunCode && cwd) {
    if (parentOrchestrationTools.length > 0) {
      // In code-only mode the outer registry hides the parent's editing tools and task graph.
      const parentTools = baseTools
        .map((tool) => tool.definition.name)
        .filter((name) => ['Write', 'Edit', 'ReadTaskGraph', 'UpdateTaskGraph'].includes(name))
      options.onCodeModeAgentTools?.([...parentOrchestrationTools, ...parentTools])
    }
    // Inner registry carries the EXACT SAME governance/sandbox/interceptor options minus RunCode itself.
    const innerTools = allWorkspaceTools.filter((tool) => tool.definition.name !== 'RunCode')
    const innerRegistryOptions: ToolRegistryOptions = {
      ...registryOptions,
      nestedApprovalId: (id) => id,
      interceptors: options.codeModeInterceptors ?? registryOptions.interceptors
    }
    const innerRegistry = new ToolRegistry(cwd, innerTools, innerRegistryOptions)
    const mcpDescriptors = buildMcpCodeModeDescriptors(
      innerTools.some((tool) => tool.definition.name === 'CallMcpTool')
        ? options.mcpTools
        : undefined
    )
    const combinedCodeModeDescriptors = Object.freeze([
      ...innerRegistry.codeModeDescriptors,
      ...mcpDescriptors
    ])

    if (options.onCodeModePromptSummary) {
      const codeModeAgentOps: CodeModeAgentOp[] = []
      if (orchestratorPort !== undefined) {
        const innerNames = new Set(innerTools.map((tool) => tool.definition.name))
        if (innerNames.has('SpawnAgent')) codeModeAgentOps.push('spawn')
        if (innerNames.has('SendAgent')) codeModeAgentOps.push('send')
        if (innerNames.has('WaitAgents')) codeModeAgentOps.push('wait')
        if (innerNames.has('StopAgent')) codeModeAgentOps.push('stop')
        codeModeAgentOps.push('list')
      }
      const preparedCatalog = resolvePreparedCodeModeCatalog(combinedCodeModeDescriptors, {
        includeStore: true,
        includeAgents: codeModeAgentOps,
        managedDelegation: subagents?.managedDelegation,
        includeDiscovery: true
      })
      options.onCodeModePromptSummary(preparedCatalog.getPromptSummary(effectiveLoadout))
    }

    const nestedRunner = createNestedToolCallRunner({
      dispatch: {
        listDescriptors: () => combinedCodeModeDescriptors,
        isConcurrencySafe: (toolName, input) =>
          innerRegistry.isConcurrencySafe({ toolName, input }),
        async preflight(call, signal) {
          const res = await innerRegistry.preflight(call, signal)
          if (res.status === 'allow') {
            return { status: 'allow', decision: res.decision }
          }
          if (res.status === 'block') {
            return { status: 'block', reason: res.reason, errorKind: res.errorKind }
          }
          return {
            status: 'needs_approval',
            reason: res.reason,
            toolName: res.snapshot.toolName,
            input: res.snapshot.input,
            request: res.request
          }
        },
        execute: (call, signal, onOutputDelta, preApproved) =>
          innerRegistry.execute(call, signal, onOutputDelta, undefined, { preApproved })
      },
      telemetry: options.telemetry
    })

    const codeModeSpillHook: RunCodeToolOptions['onSpillObservation'] = options.observations
      ? (fullOutput) => {
          const handle = options.observations?.storeExternal(fullOutput, {
            toolName: 'RunCode',
            kind: 'code_mode_output'
          })
          return handle ? { handle } : undefined
        }
      : undefined

    const codeModeStore = options.codeMode?.store ?? createInMemoryCodeModeStore()
    const approvalReplayEnabled = options.codeMode?.approvalReplay?.enabled !== false
    const getInitialTaint = options.codeMode?.getInitialTaint ?? options.getProgramInitialTaint
    const onTaintObserved = (summary: IfcTaintFlags): void => {
      options.codeMode?.onTaintObserved?.(summary)
      options.onProgramTaintObserved?.(summary)
    }

    runCodeTool = registerTool(
      createRunCodeTool({
        runner: nestedRunner,
        executor: options.codeMode?.executor,
        store: codeModeStore,
        replayStore: options.codeMode?.replayStore,
        agents: orchestratorPort,
        managedDelegation: subagents?.managedDelegation,
        hasMcpTools: mcpDescriptors.length > 0,
        sandboxPosture: effectiveSandboxPosture,
        telemetry: options.telemetry,
        limits: options.codeMode?.limits,
        maxEpochs: options.codeMode?.maxEpochs ?? options.codeMode?.approvalReplay?.maxEpochs,
        deterministic:
          options.codeMode?.deterministic ?? options.codeMode?.approvalReplay?.deterministic,
        replayLog: options.codeMode?.replayLog ?? options.codeMode?.approvalReplay?.replayLog,
        getInitialTaint,
        onTaintObserved,
        onSpillObservation: codeModeSpillHook,
        drainCollectedHints: options.drainProgramHints,
        onCodeModeEvent: options.codeMode?.onCodeModeEvent,
        requestStepApproval: approvalReplayEnabled
          ? createStepApprovalBridge(innerRegistry)
          : undefined
      })
    )
  }

  // Instantiate SubagentCoordinator after RunCode so parentRegistry carries monotonic
  // capability visibility (including RunCode when enabled, and full base tools even in code-only).
  if (subagentsActive && cwd && boundOrchestrator === undefined && subagentProvider !== undefined) {
    const legacyRoleIds = options.researchRoles
      ? new Set(options.researchRoles.map((role) => role.id))
      : undefined
    const effectiveProfiles =
      subagents?.profiles ??
      legacyDelegate?.profiles ??
      (options.researchRoles?.length
        ? mapLegacyResearchRolesToProfiles(options.researchRoles, options.researchLimits)
        : undefined)
    const effectiveReplaceBuiltInProfiles =
      subagents?.replaceBuiltInProfiles ?? legacyDelegate?.replaceBuiltInProfiles
    const effectiveResolveProvider: SubagentCoordinatorOptions['resolveProvider'] =
      subagents?.resolveProvider ??
      legacyDelegate?.resolveProvider ??
      (options.resolveResearchProvider
        ? (roleProfile): OrchestratedSubagentProvider | undefined => {
            if (legacyRoleIds && !legacyRoleIds.has(roleProfile.id)) return undefined
            const resolved = options.resolveResearchProvider?.(roleProfile.id)
            if (!resolved) return undefined
            return {
              provider: resolved.provider,
              modelKey: resolved.modelKey,
              thinkingEffort: resolved.thinkingEffort
            }
          }
        : undefined)

    const coordinatorParentTools = runCodeTool ? [...baseTools, runCodeTool] : [...baseTools]
    const parentRegistry = new ToolRegistry(cwd, coordinatorParentTools, registryOptions)
    const coordinator = new SubagentCoordinator({
      sessionId: resolvedSubagentSessionId,
      provider: subagentProvider,
      parentRegistry,
      parentOrchestrationTools,
      createChildRegistry: subagents?.createChildRegistry ?? legacyDelegate?.createChildRegistry,
      runStore: subagents?.store,
      taskGraphStore: effectiveTaskGraphStore,
      eventSink: subagents?.eventSink,
      parentObservations: options.observations,
      onSpillArtifact: subagents?.onSpillArtifact ?? legacyDelegate?.onSpillArtifact,
      profiles: effectiveProfiles,
      replaceBuiltInProfiles: effectiveReplaceBuiltInProfiles,
      resolveProvider: effectiveResolveProvider,
      parentModelKey: options.parentModelKey,
      parentApprovalMode: options.approvalMode,
      parentSandboxMode: options.sandboxMode ?? effectiveSandboxPosture?.mode,
      currentDepth,
      maxDelegationDepth,
      maxActiveWorkers: subagents?.maxActiveWorkers,
      foregroundOnly: subagents?.foregroundOnly,
      managedDelegation: subagents?.managedDelegation,
      turnLimits: {
        maxTasks: options.researchLimits?.maxTasks,
        maxSteps: options.researchLimits?.maxSteps,
        timeoutMs: options.researchLimits?.timeoutMs,
        maxTotalWorkerTokens: options.maxTotalWorkerTokens,
        maxConsecutiveFailures: options.maxConsecutiveResearchFailures,
        ...subagents?.turnLimits
      },
      callerCanDelegate,
      projectInstructions: options.projectInstructions,
      cacheRetention: options.cacheRetention,
      allowFork:
        subagents?.allowFork ?? legacyDelegate?.allowFork ?? options.researchLimits?.allowFork,
      forkStaggerMs: subagents?.forkStaggerMs,
      delay: subagents?.delay,
      foregroundPromoteAfterMs: subagents?.foregroundPromoteAfterMs,
      defaultMaxOutputTokens: subagents?.defaultMaxOutputTokens,
      stepStallTimeoutMs: subagents?.stepStallTimeoutMs,
      maxAttempts: subagents?.maxAttempts,
      retryDelayMs: subagents?.retryDelayMs,
      dontAsk: subagents?.dontAsk ?? legacyDelegate?.dontAsk,
      getForkContext:
        subagents?.getForkContext ?? options.getForkContext ?? options.getResearchForkContext,
      outputValidator: subagents?.outputValidator,
      telemetry: options.telemetry,
      textGeneration: subagents?.textGeneration,
      mcpToolCatalog: options.mcpTools,
      resolveMcpToolAnnotations: subagents?.resolveMcpToolAnnotations,
      getInitialTaint: options.getProgramInitialTaint,
      onTaintObserved: options.onProgramTaintObserved,
      worktreePool: subagents?.worktreePool ?? legacyDelegate?.worktreePool,
      fileLeases: subagents?.fileLeases ?? legacyDelegate?.fileLeases,
      patchTransaction: subagents?.patchTransaction ?? legacyDelegate?.patchTransaction,
      worktreeBash: subagents?.worktreeBash ?? legacyDelegate?.worktreeBash,
      authorizeTier1Manifests: subagents?.authorizeTier1Manifests,
      onBeforeDelegate: subagents?.onBeforeDelegate ?? legacyDelegate?.onBeforeDelegate,
      onAfterDelegate: subagents?.onAfterDelegate ?? legacyDelegate?.onAfterDelegate,
      rootEvidence: subagents?.rootEvidence ?? legacyDelegate?.rootEvidence,
      getRootEvidence: subagents?.getRootEvidence ?? legacyDelegate?.getRootEvidence,
      createRunId: subagents?.createRunId,
      createWorkerId: subagents?.createWorkerId,
      now: subagents?.now,
      parentRunId: subagents?.parentRunId,
      getParentRunId: subagents?.getParentRunId,
      sharedTreeState: subagents?.sharedTreeState
    })
    boundOrchestrator = coordinator
    bindTaskEvidenceVerifier(coordinator)
    subagents?.onCoordinatorCreated?.(coordinator)
  }

  let outerTools: RegisteredAgentTool[]
  if (effectiveLoadout === 'code-only' && runCodeTool) {
    outerTools = [
      runCodeTool,
      ...allWorkspaceTools.filter((tool) => CODE_ONLY_OUTER_TOOLS.has(tool.definition.name))
    ]
  } else if (runCodeTool) {
    // Keep PlanEdits/ApplyEditPlan available in innerRegistry; in hybrid mode expose them alongside RunCode.
    const editPlanNames = new Set(editPlanRegistered.map((tool) => tool.definition.name))
    const outerBase =
      options.codeMode?.editPlan?.enabled === false
        ? allWorkspaceTools.filter((tool) => !editPlanNames.has(tool.definition.name))
        : allWorkspaceTools
    outerTools = [...outerBase, runCodeTool]
  } else {
    outerTools = allWorkspaceTools
  }

  return new ToolRegistry(cwd ?? '(no project workspace)', outerTools, registryOptions)
}

export type {
  CodeModePromptSummary,
  FoldContextOptions,
  LegacyResearchLimits,
  LegacyResearchRoleDefinition,
  LegacyResolvedResearchProvider,
  SubagentForkContext,
  SubagentWiringOptions,
  ToolProfile,
  WorkspaceCodeModeApprovalReplayOptions,
  WorkspaceCodeModeEditPlanOptions,
  WorkspaceCodeModeOptions,
  WorkspaceDelegateTaskOptions,
  WorkspaceToolOptions
}
export {
  createWorkspaceTools,
  hasWritableSubagentProfile,
  renderCodeModePromptSummary,
  resolveEffectiveCodeModeLoadout
}
