import type { TelemetryContext } from '@mico/agent-core'
import type { CacheRetention } from '@mico/ai-providers'
import {
  type CodeModeLoadout,
  canDelegateAtDepth,
  hasMutatingSubagentTool,
  type SandboxMode,
  type SandboxNetworkPolicy
} from '@mico/protocol'
import { createSubagentTools, SubagentCoordinator } from '../agents/orchestration'
import type { TurnObservations } from '../context/observations'
import { rememberDenials } from '../governance/policy'
import type { SandboxPosture } from '../governance/sandbox'
import {
  type CodeModeAgentOp,
  type CodeModePromptSummary,
  resolvePreparedCodeModeCatalog
} from '../governance/sandbox/code-mode'
import type { MemoryContext } from '../memory/schema'
import type { ToolProfile } from '../ports/execution-policy'
import type { AgentOrchestrationPort } from '../ports/subagent-orchestrator'
import type { SkillSnapshot } from '../skills/snapshot'
import { createBashTool } from '../tools/bash-tool'
import {
  createEditPlanTools,
  createRunCodeTool,
  createStepApprovalBridge,
  type EditPlanToolsOptions,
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
import { hasWritableSubagentProfile, type SubagentWiringOptions } from './subagent-options'

const CODE_ONLY_OUTER_TOOLS = new Set(['RunCode', 'ReadToolResult', 'FoldContext'])

type WorkspaceCodeModeOptions = Pick<
  RunCodeToolOptions,
  | 'executor'
  | 'limits'
  | 'maxEpochs'
  | 'deterministic'
  | 'replayLog'
  | 'store'
  | 'replayStore'
  | 'onCodeModeEvent'
> & {
  /** Full workspaces default to hybrid. Code-only narrows the outer catalog. */
  readonly loadout?: CodeModeLoadout
  readonly editPlan?: Pick<
    EditPlanToolsOptions,
    'store' | 'contentTracker' | 'allowProtectedPaths' | 'useGitSnapshotBackup'
  > & { readonly enabled?: boolean }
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
  parentModelKey?: string
  projectInstructions?: string
  cacheRetention?: CacheRetention
  telemetry?: TelemetryContext
  readTaskProgress?: () => TaskProgress | null
  taskGraphStore?: TaskGraphStore
  /** Workers and RunCode inherit the same information-flow constraints. */
  getInitialTaint?: RunCodeToolOptions['getInitialTaint']
  onTaintObserved?: RunCodeToolOptions['onTaintObserved']
  codeMode?: WorkspaceCodeModeOptions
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
  return codeMode?.loadout ?? 'hybrid'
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

  let baseTools: RegisteredAgentTool[] = []
  let taskEvidenceVerifier: TaskGraphEvidenceVerifier | undefined
  const { subagents = {}, taskGraphStore, sessionId = 'workspace-session' } = options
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
        baseTools.push(registerTool(planEditsTool), registerTool(applyEditPlanTool))
      }
      if (readToolResultTool) baseTools.push(readToolResultTool)
      if (options.readTaskProgress) {
        const [read, record] = createTaskProgressTools(
          options.readTaskProgress,
          options.memory ? { memory: options.memory } : undefined
        )
        baseTools.push(registerTool(read), registerTool(record))
      }
      if (taskGraphStore) {
        const [readGraph, updateGraph] = createTaskGraphTools(taskGraphStore, {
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
  const {
    provider: subagentProvider,
    currentDepth = 0,
    maxDelegationDepth,
    callerCanDelegate
  } = subagents
  const depthAllowed = canDelegateAtDepth(currentDepth, maxDelegationDepth, callerCanDelegate)

  const existingNames = new Set(baseTools.map((tool) => tool.definition.name))
  const allowSubagentTool = (name: string) =>
    !existingNames.has(name) && (!allowedSet || allowedSet.has(name)) && !excludedSet?.has(name)
  const anySubagentToolAllowed = ['SpawnAgent', 'SendAgent', 'WaitAgents', 'StopAgent'].some(
    allowSubagentTool
  )

  const subagentsActive = Boolean(
    profile === 'full' &&
      cwd &&
      subagents.enabled !== false &&
      depthAllowed &&
      anySubagentToolAllowed &&
      (subagents.coordinator !== undefined || subagentProvider !== undefined)
  )

  let boundOrchestrator: AgentOrchestrationPort | undefined = subagents.coordinator
  const bindTaskEvidenceVerifier = (coordinator: SubagentCoordinator | undefined): void => {
    if (coordinator) {
      taskEvidenceVerifier = (node) =>
        Boolean(
          node.evidenceReceiptId &&
            coordinator.isVerifiedTaskReceipt(node.evidenceReceiptId, node.nodeId)
        )
      return
    }
    const fallbackStore = subagents.store
    if (fallbackStore) {
      taskEvidenceVerifier = (node) => {
        const receiptId = node.evidenceReceiptId?.trim()
        if (!receiptId || !receiptId.startsWith('subagent:')) return false
        const runId = receiptId.slice('subagent:'.length)
        if (!runId) return false
        const maybeRun = fallbackStore.getRun(runId)
        if (!maybeRun || 'then' in maybeRun) return false
        if (maybeRun.sessionId !== sessionId) return false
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
  const coordination =
    subagents.coordination === true &&
    !subagents.onAfterDelegate &&
    currentDepth === 0 &&
    allowSubagentTool('SendAgent')
  if (orchestratorPort !== undefined) {
    const parentCanMutate = baseTools.some((tool) =>
      hasMutatingSubagentTool([tool.definition.name])
    )
    const subagentTools = createSubagentTools(
      orchestratorPort,
      subagents.foregroundOnly,
      subagents.managedDelegation,
      {
        coordination,
        writableWorkers:
          parentCanMutate &&
          hasWritableSubagentProfile(
            subagents,
            effectiveSandboxPosture?.mode ?? options.sandboxMode
          )
      }
    ).filter((tool) => allowSubagentTool(tool.definition.name))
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
        managedDelegation: subagents.managedDelegation,
        foregroundOnly: subagents.foregroundOnly,
        coordination,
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

    runCodeTool = registerTool(
      createRunCodeTool({
        ...options.codeMode,
        runner: nestedRunner,
        store: options.codeMode?.store ?? createInMemoryCodeModeStore(),
        agents: orchestratorPort,
        managedDelegation: subagents.managedDelegation,
        foregroundOnly: subagents.foregroundOnly,
        coordination,
        hasMcpTools: mcpDescriptors.length > 0,
        sandboxPosture: effectiveSandboxPosture,
        telemetry: options.telemetry,
        getInitialTaint: options.getInitialTaint,
        onTaintObserved: options.onTaintObserved,
        onSpillObservation: codeModeSpillHook,
        drainCollectedHints: options.drainProgramHints,
        requestStepApproval: createStepApprovalBridge(innerRegistry)
      })
    )
  }

  // Instantiate SubagentCoordinator after RunCode so parentRegistry carries monotonic
  // capability visibility (including RunCode when enabled, and full base tools even in code-only).
  if (subagentsActive && cwd && boundOrchestrator === undefined && subagentProvider !== undefined) {
    const coordinatorParentTools = runCodeTool ? [...baseTools, runCodeTool] : [...baseTools]
    const parentRegistry = new ToolRegistry(cwd, coordinatorParentTools, registryOptions)
    const coordinator = new SubagentCoordinator({
      ...subagents,
      sessionId,
      provider: subagentProvider,
      parentRegistry,
      parentOrchestrationTools,
      runStore: subagents.store,
      taskGraphStore,
      parentObservations: options.observations,
      parentModelKey: options.parentModelKey,
      parentApprovalMode: options.approvalMode,
      parentSandboxMode: options.sandboxMode ?? effectiveSandboxPosture?.mode,
      currentDepth,
      projectInstructions: options.projectInstructions,
      cacheRetention: options.cacheRetention,
      telemetry: options.telemetry,
      mcpToolCatalog: options.mcpTools,
      getInitialTaint: options.getInitialTaint,
      onTaintObserved: options.onTaintObserved
    })
    boundOrchestrator = coordinator
    bindTaskEvidenceVerifier(coordinator)
    subagents.onCoordinatorCreated?.(coordinator)
  }

  let outerTools: RegisteredAgentTool[]
  if (effectiveLoadout === 'code-only' && runCodeTool) {
    outerTools = [
      runCodeTool,
      ...allWorkspaceTools.filter((tool) => CODE_ONLY_OUTER_TOOLS.has(tool.definition.name))
    ]
  } else if (runCodeTool) {
    outerTools = [...allWorkspaceTools, runCodeTool]
  } else {
    outerTools = allWorkspaceTools
  }

  return new ToolRegistry(cwd ?? '(no project workspace)', outerTools, registryOptions)
}

export type {
  CodeModePromptSummary,
  FoldContextOptions,
  SubagentWiringOptions,
  ToolProfile,
  WorkspaceToolOptions
}
export { createWorkspaceTools, hasWritableSubagentProfile, resolveEffectiveCodeModeLoadout }
