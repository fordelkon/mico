import type { TelemetryContext } from '@mico/agent-core'
import type { CacheRetention, ChatProvider } from '@mico/ai-providers'
import type { TurnObservations } from '../context/observations'
import type { MemoryContext } from '../memory/schema'
import type { SkillSnapshot } from '../skills/snapshot'
import { createBashTool } from './bash-tool'
import { registerTool, type RegisteredAgentTool } from './contract'
import {
  createDelegateResearchTool,
  type DelegateResearchToolOptions,
  type ResearchForkContext
} from './delegate-research-tool'
import type { ToolInterceptors } from './execution/interceptors'
import { createEditTool } from './filesystem/edit-tool'
import { createFoldContextTool, type FoldContextOptions } from './fold-context-tool'
import { createMcpTools, type McpSpillObservationHook, type McpTool } from './mcp-tools'
import { createMemoryTools } from './memory-tools'
import type { WorkspaceOperations } from './operations'
import { rememberDenials } from './permissions'
import { createReadTool } from './filesystem/read-tool'
import { createReadToolResult } from './read-tool-result'
import { ToolRegistry, type ToolRegistryOptions } from './registry'
import { createGlobTool, createGrepTool } from './filesystem/search-tool'
import {
  createLoadSkillTool,
  createReadSkillResourceTool,
  createSearchSkillsTool
} from './skill-tools'
import { createTaskProgressTools, type TaskProgress } from './task-progress-tool'
import { createToolProgram, type ToolProgramOptions } from './tool-program'
import { createWriteTool } from './filesystem/write-tool'

type ToolProfile = 'minimal' | 'read-only' | 'standard' | 'full'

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
  createProgramChildInterceptors?: (parentToolCallId: string) => ToolInterceptors | undefined
  drainProgramHints?: ToolProgramOptions['drainCollectedHints']
  toolProfile?: ToolProfile
  includeTools?: readonly string[]
  excludeTools?: readonly string[]
  customTools?: readonly RegisteredAgentTool[]
  operations?: WorkspaceOperations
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
  if (options.autoAllowSafeCommands !== undefined)
    registryOptions.autoAllowSafeCommands = options.autoAllowSafeCommands
  if (options.blockDangerousCommands !== undefined)
    registryOptions.blockDangerousCommands = options.blockDangerousCommands
  if (options.protectSensitiveReads !== undefined)
    registryOptions.protectSensitiveReads = options.protectSensitiveReads
  if (options.deniedReadPaths !== undefined)
    registryOptions.deniedReadPaths = options.deniedReadPaths
  if (options.activeSandbox !== undefined) registryOptions.activeSandbox = options.activeSandbox
  if (options.interceptors !== undefined) registryOptions.interceptors = options.interceptors
  if (options.hookTimeoutMs !== undefined) registryOptions.hookTimeoutMs = options.hookTimeoutMs

  let tools: RegisteredAgentTool[] = []
  if (cwd) {
    const readTool = registerTool(createReadTool({ operations: options.operations?.read }))
    const searchToolOptions = {
      operations: options.operations?.search,
      protectSensitiveReads: options.protectSensitiveReads,
      deniedReadPaths: options.deniedReadPaths
    }
    const globTool = registerTool(createGlobTool(searchToolOptions))
    const grepTool = registerTool(createGrepTool(searchToolOptions))
    const writeTool = registerTool(createWriteTool({ operations: options.operations?.write }))
    const editTool = registerTool(createEditTool({ operations: options.operations?.edit }))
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
      // The desktop shows approvals beside the pending model call. Keep the child's
      // actual tool name and resolved arguments visible to the user.
      const readRegistry = (parentToolCallId: string) => {
        const childOptions: ToolRegistryOptions = { ...registryOptions }
        if (requestApproval) {
          childOptions.requestApproval = (call, signal) =>
            requestApproval({ ...call, toolCallId: parentToolCallId }, signal)
        }
        return new ToolRegistry(cwd, reads, childOptions)
      }
      const programReadRegistry = (parentToolCallId: string) => {
        const childOptions: ToolRegistryOptions = { ...registryOptions }
        if (options.createProgramChildInterceptors) {
          childOptions.interceptors = options.createProgramChildInterceptors(parentToolCallId)
        }
        if (requestApproval) {
          childOptions.requestApproval = (call, signal) =>
            requestApproval({ ...call, toolCallId: parentToolCallId }, signal)
        }
        return new ToolRegistry(cwd, reads, childOptions)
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
        drainCollectedHints: options.drainProgramHints
      }
      tools.push(
        ...reads,
        editTool,
        writeTool,
        bashTool,
        registerTool(createToolProgram(programReadRegistry, programOptions))
      )
      if (options.observations) tools.push(registerTool(createReadToolResult(options.observations)))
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
      if (options.mcpTools?.length) {
        const mcpOptions =
          options.onSpillObservation !== undefined
            ? { onSpillObservation: options.onSpillObservation }
            : undefined
        tools.push(...createMcpTools(options.mcpTools, mcpOptions))
      }
    }
  }

  if (profile === 'full') {
    if (options.foldContext) {
      tools.push(registerTool(createFoldContextTool(options.foldContext)))
    }
    if (options.skills) {
      if (options.skills.skills.some((skill) => !skill.disableModelInvocation))
        tools.push(registerTool(createSearchSkillsTool(options.skills)))
      tools.push(
        registerTool(createLoadSkillTool(options.skills, options.authorizedSkillIds)),
        registerTool(createReadSkillResourceTool(options.skills, options.authorizedSkillIds))
      )
    }
    if (options.memory) {
      const [search, remember, forget] = createMemoryTools(options.memory)
      tools.push(registerTool(search), registerTool(remember), registerTool(forget))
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

  return new ToolRegistry(cwd ?? '(no project workspace)', tools, registryOptions)
}

export { createWorkspaceTools }
export type { FoldContextOptions, ResearchForkContext, ToolProfile, WorkspaceToolOptions }
