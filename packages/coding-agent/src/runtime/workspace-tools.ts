import type { TelemetryContext } from '@mico/agent-core'
import type { CacheRetention, ChatProvider } from '@mico/ai-providers'
import { canDelegateAtDepth, type SubagentProfile } from '@mico/protocol'
import type { TurnObservations } from '../context/observations'
import type { MemoryContext } from '../memory/schema'
import type { ToolProfile } from '../ports/execution-policy'
import type {
  CodeModeExecutionLimits,
  CodeModeSandboxExecutor
} from '../governance/sandbox/code-mode/executor'
import type { SkillSnapshot } from '../skills/snapshot'
import { createBashTool } from '../tools/bash-tool'
import {
  type CodeProgramApprovalReplayOptions,
  type CodeProgramEditPlanOptions,
  createCodeProgramTool
} from '../tools/code-mode/code-program'
import { type RegisteredAgentTool, registerTool } from '../tools/contract'
import {
  createDelegateResearchTool,
  type DelegateResearchToolOptions,
  type ResearchForkContext
} from '../agents/research'
import {
  createDelegateTaskTool,
  type DelegateTaskToolOptions,
  type SubagentWorkerStore
} from '../agents/task'
import type { ToolInterceptors } from '../tools/execution/interceptors'
import { createEditTool } from '../tools/filesystem/edit-tool'
import { FileContentTracker } from '../tools/filesystem/file-content-tracker'
import { createReadTool } from '../tools/filesystem/read-tool'
import { createGlobTool, createGrepTool } from '../tools/filesystem/search-tool'
import { createWriteTool } from '../tools/filesystem/write-tool'
import { createFoldContextTool, type FoldContextOptions } from '../tools/fold-context-tool'
import { createMcpTools, type McpSpillObservationHook, type McpTool } from '../tools/mcp-tools'
import { createMemoryTools } from '../tools/memory-tools'
import type { WorkspaceOperations } from '../tools/operations'
import { rememberDenials, SessionApprovalRules } from '../governance/policy'
import { createReadToolResult } from '../tools/read-tool-result'
import { ToolRegistry, type ToolRegistryOptions } from '../tools/registry'
import {
  createLoadSkillTool,
  createReadSkillResourceTool,
  createSearchSkillsTool
} from '../tools/skill-tools'
import { createTaskGraphTools, type TaskGraphStore } from '../tools/task-graph-tool'
import { createTaskProgressTools, type TaskProgress } from '../tools/task-progress-tool'
import {
  createToolProgram,
  type ProgramTaintSummary,
  type ToolProgramOptions
} from '../tools/code-mode/tool-program'

type WorkspaceCodeModeOptions = {
  readonly enabled?: boolean
  readonly executor?: CodeModeSandboxExecutor
  readonly limits?: CodeModeExecutionLimits
  readonly getInitialTaint?: () => ProgramTaintSummary | undefined
  readonly approvalReplay?: CodeProgramApprovalReplayOptions
  readonly editPlan?: CodeProgramEditPlanOptions
}

type WorkspaceDelegateTaskOptions = {
  readonly enabled?: boolean
  readonly provider?: ChatProvider
  readonly profiles?: readonly SubagentProfile[]
  readonly replaceBuiltInProfiles?: boolean
  readonly resolveProvider?: DelegateTaskToolOptions['resolveProvider']
  readonly workerStore?: SubagentWorkerStore
  readonly currentDepth?: number
  readonly maxDelegationDepth?: number
  readonly callerCanDelegate?: DelegateTaskToolOptions['callerCanDelegate']
  readonly allowFork?: boolean
  readonly dontAsk?: boolean
  readonly createChildRegistry?: DelegateTaskToolOptions['createChildRegistry']
  readonly onSpillArtifact?: DelegateTaskToolOptions['onSpillArtifact']
  readonly worktreePool?: DelegateTaskToolOptions['worktreePool']
  readonly fileLeases?: DelegateTaskToolOptions['fileLeases']
  readonly patchTransaction?: DelegateTaskToolOptions['patchTransaction']
  readonly runWritableWorker?: DelegateTaskToolOptions['runWritableWorker']
  readonly onBeforeDelegate?: DelegateTaskToolOptions['onBeforeDelegate']
  readonly onAfterDelegate?: DelegateTaskToolOptions['onAfterDelegate']
  readonly rootEvidence?: DelegateTaskToolOptions['rootEvidence']
  readonly getRootEvidence?: DelegateTaskToolOptions['getRootEvidence']
}

type WorkspaceToolOptions = ToolRegistryOptions & {
  observations?: TurnObservations
  skills?: SkillSnapshot
  authorizedSkillIds?: readonly string[]
  memory?: MemoryContext
  mcpTools?: readonly McpTool[]
  onSpillObservation?: McpSpillObservationHook
  foldContext?: FoldContextOptions
  researchProvider?: ChatProvider
  researchLimits?: DelegateResearchToolOptions['limits']
  researchRoles?: DelegateResearchToolOptions['roles']
  resolveResearchProvider?: DelegateResearchToolOptions['resolveProvider']
  parentModelKey?: string
  maxTotalWorkerTokens?: number
  maxConsecutiveResearchFailures?: number
  projectInstructions?: string
  cacheRetention?: CacheRetention
  getResearchForkContext?: () => ResearchForkContext | undefined
  telemetry?: TelemetryContext
  readTaskProgress?: () => TaskProgress | null
  taskGraphStore?: TaskGraphStore
  getProgramInitialTaint?: ToolProgramOptions['getInitialTaint']
  onProgramTaintObserved?: ToolProgramOptions['onTaintObserved']
  codeMode?: WorkspaceCodeModeOptions
  delegateTask?: WorkspaceDelegateTaskOptions
  createProgramChildInterceptors?: (parentToolCallId: string) => ToolInterceptors | undefined
  drainProgramHints?: ToolProgramOptions['drainCollectedHints']
  toolProfile?: ToolProfile
  includeTools?: readonly string[]
  excludeTools?: readonly string[]
  customTools?: readonly RegisteredAgentTool[]
  operations?: WorkspaceOperations
  contentTracker?: FileContentTracker
  bashDefaultTimeoutMs?: number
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

/** Composes capabilities; the registry only owns authorization and execution. */
function createWorkspaceTools(
  cwd: string | null,
  options: WorkspaceToolOptions = {}
): ToolRegistry {
  const profile = options.toolProfile ?? 'full'
  const requestApproval = rememberDenials(options.requestApproval)
  const registryOptions: ToolRegistryOptions = {}
  if (options.permissionMode !== undefined) registryOptions.permissionMode = options.permissionMode
  if (requestApproval !== undefined) registryOptions.requestApproval = requestApproval
  if (options.requestApproval !== undefined) {
    registryOptions.childBaseRequestApproval = options.requestApproval
  }
  if (options.classifyPermission !== undefined)
    registryOptions.classifyPermission = options.classifyPermission
  if (options.classifyPermissionTimeoutMs !== undefined)
    registryOptions.classifyPermissionTimeoutMs = options.classifyPermissionTimeoutMs
  if (options.autoAllowSafeCommands !== undefined)
    registryOptions.autoAllowSafeCommands = options.autoAllowSafeCommands
  if (options.blockDangerousCommands !== undefined)
    registryOptions.blockDangerousCommands = options.blockDangerousCommands
  if (options.protectSensitiveReads !== undefined)
    registryOptions.protectSensitiveReads = options.protectSensitiveReads
  if (options.deniedReadPaths !== undefined)
    registryOptions.deniedReadPaths = options.deniedReadPaths
  if (options.activeSandbox !== undefined) registryOptions.activeSandbox = options.activeSandbox
  if (options.sessionRules !== undefined) registryOptions.sessionRules = options.sessionRules
  if (options.onAuthorizationDecision !== undefined)
    registryOptions.onAuthorizationDecision = options.onAuthorizationDecision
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
  const memorySearchTool = memoryTools?.[0]

  const mcpCatalogMap = options.mcpTools?.length
    ? new Map(options.mcpTools.map((tool) => [`${tool.serverId}:${tool.name}`, tool] as const))
    : undefined
  const classifyMcpTool: ToolProgramOptions['classifyMcpTool'] = mcpCatalogMap
    ? (serverId, toolName) => {
        const entry = mcpCatalogMap.get(`${serverId}:${toolName}`)
        if (!entry) return undefined
        return {
          readOnly: entry.annotations?.readOnlyHint === true,
          idempotent: entry.annotations?.idempotentHint === true,
          openWorld: entry.annotations?.openWorldHint !== false
        }
      }
    : undefined

  let tools: RegisteredAgentTool[] = []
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
    const bashTool = registerTool(
      createBashTool({
        operations: options.operations?.bash,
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
      tools.push(readTool, writeTool, editTool, bashTool)
    } else if (profile === 'read-only') {
      tools.push(readTool, globTool, grepTool)
    } else if (profile === 'standard') {
      tools.push(readTool, writeTool, editTool, bashTool, globTool, grepTool)
    } else {
      const reads = [readTool, globTool, grepTool]
      const programReads: RegisteredAgentTool[] = [...reads]
      if (readToolResultTool) programReads.push(readToolResultTool)
      if (memorySearchTool) programReads.push(memorySearchTool)
      if (skillSearchTool) programReads.push(skillSearchTool)
      if (readSkillResourceTool) programReads.push(readSkillResourceTool)
      if (mcpToolList) programReads.push(...mcpToolList)

      // The desktop shows approvals beside the pending model call. Keep the child's
      // actual tool name and resolved arguments visible to the user, and isolate per-worker
      // approval attribution and denial caches when parallel workers supply a `workerId`.
      const readRegistry = (parentToolCallId: string, workerId?: string) => {
        const childOptions: ToolRegistryOptions = {
          ...registryOptions,
          sessionRules: new SessionApprovalRules()
        }
        const rawApprover = options.requestApproval
        if (workerId !== undefined && rawApprover) {
          childOptions.requestApproval = rememberDenials((call, signal) =>
            rawApprover(
              {
                ...call,
                toolCallId: `${parentToolCallId}::worker:${workerId}:${call.toolCallId}`
              },
              signal
            )
          )
        } else if (requestApproval) {
          childOptions.requestApproval = (call, signal) =>
            requestApproval({ ...call, toolCallId: parentToolCallId }, signal)
        }
        return new ToolRegistry(cwd, reads, childOptions)
      }
      const programReadRegistry = (parentToolCallId: string, workerId?: string) => {
        const childOptions: ToolRegistryOptions = { ...registryOptions }
        if (options.createProgramChildInterceptors) {
          childOptions.interceptors = options.createProgramChildInterceptors(parentToolCallId)
        }
        const rawApprover = options.requestApproval
        if (workerId !== undefined && rawApprover) {
          childOptions.sessionRules = new SessionApprovalRules()
          childOptions.requestApproval = rememberDenials((call, signal) =>
            rawApprover(
              {
                ...call,
                toolCallId: `${parentToolCallId}::worker:${workerId}:${call.toolCallId}`
              },
              signal
            )
          )
        } else if (requestApproval) {
          childOptions.requestApproval = (call, signal) =>
            requestApproval({ ...call, toolCallId: parentToolCallId }, signal)
        }
        return new ToolRegistry(cwd, programReads, childOptions)
      }
      const programSpillHook: ToolProgramOptions['onSpillObservation'] = options.observations
        ? (fullOutput) => {
            const handle = options.observations?.storeExternal(fullOutput, {
              toolName: 'RunToolProgram',
              kind: 'tool_program_output'
            })
            return handle ? { handle } : undefined
          }
        : undefined
      const programOptions: ToolProgramOptions = {
        onSpillObservation: programSpillHook,
        drainCollectedHints: options.drainProgramHints,
        classifyMcpTool,
        getInitialTaint: options.getProgramInitialTaint,
        onTaintObserved: options.onProgramTaintObserved
      }
      tools.push(
        ...reads,
        editTool,
        writeTool,
        bashTool,
        registerTool(createToolProgram(programReadRegistry, programOptions))
      )
      if (options.codeMode?.enabled) {
        const codeModeSpillHook = options.observations
          ? (fullOutput: string) => {
              const handle = options.observations?.storeExternal(fullOutput, {
                toolName: 'RunCodeProgram',
                kind: 'code_program_output'
              })
              return handle ? { handle } : undefined
            }
          : undefined
        tools.push(
          registerTool(
            createCodeProgramTool({
              createReadRegistry: programReadRegistry,
              executor: options.codeMode.executor,
              classifyMcpTool,
              getInitialTaint: options.codeMode.getInitialTaint,
              onTaintObserved: options.onProgramTaintObserved,
              onSpillObservation: codeModeSpillHook,
              drainCollectedHints: options.drainProgramHints,
              limits: options.codeMode.limits,
              approvalReplay: options.codeMode.approvalReplay,
              editPlan: options.codeMode.editPlan
                ? {
                    ...options.codeMode.editPlan,
                    contentTracker: options.codeMode.editPlan.contentTracker ?? contentTracker
                  }
                : undefined
            })
          )
        )
      }
      if (readToolResultTool) tools.push(readToolResultTool)
      if (options.researchProvider) {
        const researchOptions: DelegateResearchToolOptions = { limits: options.researchLimits }
        if (options.researchRoles !== undefined) researchOptions.roles = options.researchRoles
        if (options.resolveResearchProvider !== undefined) {
          researchOptions.resolveProvider = options.resolveResearchProvider
        }
        if (options.parentModelKey !== undefined) {
          researchOptions.parentModelKey = options.parentModelKey
        }
        if (options.maxTotalWorkerTokens !== undefined) {
          researchOptions.maxTotalWorkerTokens = options.maxTotalWorkerTokens
        }
        if (options.maxConsecutiveResearchFailures !== undefined) {
          researchOptions.maxConsecutiveFailures = options.maxConsecutiveResearchFailures
        }
        if (options.cacheRetention !== undefined) {
          researchOptions.cacheRetention = options.cacheRetention
        }
        if (options.getResearchForkContext !== undefined) {
          researchOptions.getForkContext = options.getResearchForkContext
        }
        if (options.telemetry !== undefined) {
          researchOptions.telemetry = options.telemetry
        }
        if (options.getProgramInitialTaint !== undefined) {
          researchOptions.getInitialTaint = options.getProgramInitialTaint
        }
        if (options.onProgramTaintObserved !== undefined) {
          researchOptions.onTaintObserved = options.onProgramTaintObserved
        }
        tools.push(
          registerTool(
            createDelegateResearchTool(
              options.researchProvider,
              readRegistry,
              options.projectInstructions,
              researchOptions
            )
          )
        )
      }
      if (options.readTaskProgress) {
        const [read, record] = createTaskProgressTools(
          options.readTaskProgress,
          options.memory ? { memory: options.memory } : undefined
        )
        tools.push(registerTool(read), registerTool(record))
      }
      if (options.taskGraphStore) {
        const [readGraph, updateGraph] = createTaskGraphTools(options.taskGraphStore)
        tools.push(registerTool(readGraph), registerTool(updateGraph))
      }
      if (mcpToolList) {
        tools.push(...mcpToolList)
      }
    }
  }

  if (profile === 'full') {
    if (options.foldContext) {
      tools.push(registerTool(createFoldContextTool(options.foldContext)))
    }
    if (skillSearchTool) tools.push(skillSearchTool)
    if (loadSkillTool && readSkillResourceTool) {
      tools.push(loadSkillTool, readSkillResourceTool)
    }
    if (memoryTools) {
      tools.push(...memoryTools)
    }
  }

  if (options.includeTools !== undefined) {
    const allowed = new Set(options.includeTools)
    tools = tools.filter((tool) => allowed.has(tool.definition.name))
  }

  tools = mergeCustomTools(tools, options.customTools)

  if (options.excludeTools !== undefined) {
    const excluded = new Set(options.excludeTools)
    tools = tools.filter((tool) => !excluded.has(tool.definition.name))
  }

  const delegateProvider = options.delegateTask?.provider ?? options.researchProvider
  const delegateAllowedByFilter =
    (options.includeTools === undefined || options.includeTools.includes('DelegateTask')) &&
    !options.excludeTools?.includes('DelegateTask')
  const delegateDepthAllowed = canDelegateAtDepth(
    options.delegateTask?.currentDepth ?? 0,
    options.delegateTask?.maxDelegationDepth,
    options.delegateTask?.callerCanDelegate
  )
  if (
    profile === 'full' &&
    cwd &&
    options.delegateTask?.enabled &&
    delegateProvider &&
    delegateAllowedByFilter &&
    delegateDepthAllowed
  ) {
    const parentRegistry = new ToolRegistry(cwd, [...tools], registryOptions)
    const delegateTool = registerTool(
      createDelegateTaskTool({
        provider: delegateProvider,
        parentRegistry,
        parentPermissionMode: options.permissionMode ?? 'default',
        currentDepth: options.delegateTask.currentDepth,
        maxDelegationDepth: options.delegateTask.maxDelegationDepth,
        callerCanDelegate: options.delegateTask.callerCanDelegate,
        profiles: options.delegateTask.profiles,
        replaceBuiltInProfiles: options.delegateTask.replaceBuiltInProfiles,
        resolveProvider: options.delegateTask.resolveProvider,
        parentModelKey: options.parentModelKey,
        projectInstructions: options.projectInstructions,
        cacheRetention: options.cacheRetention,
        allowFork: options.delegateTask.allowFork,
        dontAsk: options.delegateTask.dontAsk,
        getForkContext: options.getResearchForkContext,
        telemetry: options.telemetry,
        workerStore: options.delegateTask.workerStore,
        onSpillArtifact: options.delegateTask.onSpillArtifact,
        parentObservations: options.observations,
        mcpToolCatalog: options.mcpTools,
        getInitialTaint: options.getProgramInitialTaint,
        onTaintObserved: options.onProgramTaintObserved,
        worktreePool: options.delegateTask.worktreePool,
        fileLeases: options.delegateTask.fileLeases,
        patchTransaction: options.delegateTask.patchTransaction,
        runWritableWorker: options.delegateTask.runWritableWorker,
        onBeforeDelegate: options.delegateTask.onBeforeDelegate,
        onAfterDelegate: options.delegateTask.onAfterDelegate,
        rootEvidence: options.delegateTask.rootEvidence,
        getRootEvidence: options.delegateTask.getRootEvidence,
        createChildRegistry: options.delegateTask.createChildRegistry
      })
    )
    tools.push(delegateTool)
  }

  return new ToolRegistry(cwd ?? '(no project workspace)', tools, registryOptions)
}

export type {
  FoldContextOptions,
  ResearchForkContext,
  ToolProfile,
  WorkspaceCodeModeOptions,
  WorkspaceDelegateTaskOptions,
  WorkspaceToolOptions
}
export { createWorkspaceTools }
