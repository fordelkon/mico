import type { ChatProvider } from '@mico/ai-providers'
import type { MemoryContext } from '../memory/schema'
import type { SkillSnapshot } from '../skills/snapshot'
import { createBashTool } from './bash-tool'
import { registerTool, type RegisteredAgentTool } from './contract'
import { createEditTool } from './edit-tool'
import { createDelegateResearchTool } from './delegate-research-tool'
import { createMemoryTools } from './memory-tools'
import { createMcpTools, type McpTool } from './mcp-tools'
import { rememberDenials } from './permissions'
import { createReadTool } from './read-tool'
import { ToolRegistry, type ToolRegistryOptions } from './registry'
import { createGlobTool, createGrepTool } from './search-tool'
import {
  createLoadSkillTool,
  createReadSkillResourceTool,
  createSearchSkillsTool
} from './skill-tools'
import { createReadToolResult } from './read-tool-result'
import type { TurnObservations } from '../context/observations'
import { createWriteTool } from './write-tool'
import { createToolProgram } from './tool-program'
import { createTaskProgressTools, type TaskProgress } from './task-progress-tool'

type WorkspaceToolOptions = ToolRegistryOptions & {
  observations?: TurnObservations
  skills?: SkillSnapshot
  authorizedSkillIds?: readonly string[]
  memory?: MemoryContext
  mcpTools?: readonly McpTool[]
  researchProvider?: ChatProvider
  projectInstructions?: string
  readTaskProgress?: () => TaskProgress | null
}

/** Composes capabilities; the registry only owns authorization and execution. */
function createWorkspaceTools(
  cwd: string | null,
  options: WorkspaceToolOptions = {}
): ToolRegistry {
  const tools: RegisteredAgentTool[] = []
  const requestApproval = rememberDenials(options.requestApproval)
  if (cwd) {
    const reads = [
      registerTool(createReadTool()),
      registerTool(createGlobTool()),
      registerTool(createGrepTool())
    ]
    // The desktop shows approvals beside the pending model call. Keep the child's
    // actual tool name and resolved arguments visible to the user.
    const readRegistry = (parentToolCallId: string) =>
      new ToolRegistry(cwd, reads, {
        ...options,
        requestApproval:
          requestApproval &&
          ((call, signal) => requestApproval({ ...call, toolCallId: parentToolCallId }, signal))
      })
    tools.push(
      ...reads,
      registerTool(createEditTool()),
      registerTool(createWriteTool()),
      registerTool(createBashTool()),
      registerTool(createToolProgram(readRegistry))
    )
    if (options.observations) tools.push(registerTool(createReadToolResult(options.observations)))
    if (options.researchProvider)
      tools.push(
        registerTool(
          createDelegateResearchTool(
            options.researchProvider,
            readRegistry,
            options.projectInstructions
          )
        )
      )
    if (options.readTaskProgress) {
      const [read, record] = createTaskProgressTools(options.readTaskProgress)
      tools.push(registerTool(read), registerTool(record))
    }
    if (options.mcpTools?.length) tools.push(...createMcpTools(options.mcpTools))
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
  return new ToolRegistry(cwd ?? '(no project workspace)', tools, { ...options, requestApproval })
}

export { createWorkspaceTools }
export type { WorkspaceToolOptions }
