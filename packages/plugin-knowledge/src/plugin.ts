import { type AgentPlugin, definePlugin } from '@mico/coding-agent'
import { registerTool } from '@mico/coding-agent/primitives'
import {
  createMcpAnnotationPredicate,
  type McpAnnotationGate,
  type McpToolAnnotationLookup
} from './mcp/annotation-gate'
import {
  buildL0McpServerMap,
  createMcpTools,
  type McpTool,
  type McpToolSource
} from './mcp/mcp-tools'
import type { MemoryContext } from './memory/schema'
import {
  buildL0SkillDomainMap,
  createSkillSnapshot,
  type SkillPreferences,
  type SkillSnapshot
} from './skills/snapshot'
import { createMemoryTools } from './tools/memory-tools'
import {
  createLoadSkillTool,
  createReadSkillResourceTool,
  createSearchSkillsTool
} from './tools/skill-tools'

interface KnowledgePluginOptions {
  readonly cwd?: string | null
  readonly userHome?: string
  /** Prebuilt skills snapshot or `true` to discover from workspace/user skill roots. */
  readonly skills?: SkillSnapshot | boolean
  readonly skillPreferences?: SkillPreferences
  readonly authorizedSkillIds?: readonly string[]
  /** Optional MCP tool snapshot or dynamic source. */
  readonly mcp?: readonly McpTool[] | McpToolSource
  readonly mcpAnnotationGate?: McpAnnotationGate
  /** Optional durable memory context (registers SearchMemory / RememberMemory / ForgetMemory). */
  readonly memory?: MemoryContext
}

function isMcpToolSource(value: readonly McpTool[] | McpToolSource): value is McpToolSource {
  return !Array.isArray(value)
}

/**
 * Official Knowledge & Retrieval plugin (`@mico/plugin-knowledge`):
 * Progressive-disclosure L0 skill/MCP prompt maps, discovery/call tools, memory tools,
 * and optional fail-closed MCP annotation gates in `onBeforeToolCall`.
 */
function createKnowledgePlugin(options: KnowledgePluginOptions = {}): AgentPlugin {
  return definePlugin({
    name: 'mico-knowledge',
    async setup(api) {
      let snapshot: SkillSnapshot | undefined
      if (options.skills === true && options.cwd) {
        snapshot = await createSkillSnapshot(
          options.cwd,
          options.userHome,
          options.skillPreferences
        )
      } else if (options.skills && options.skills !== true) {
        snapshot = options.skills
      }

      if (snapshot && snapshot.skills.length > 0) {
        api.registerTool(registerTool(createSearchSkillsTool(snapshot)))
        api.registerTool(registerTool(createLoadSkillTool(snapshot, options.authorizedSkillIds)))
        api.registerTool(
          registerTool(createReadSkillResourceTool(snapshot, options.authorizedSkillIds))
        )
        const domainMap = buildL0SkillDomainMap(snapshot.skills)
        if (domainMap.mode !== 'empty' && domainMap.text.length > 0) {
          api.registerPromptSection({
            id: 'knowledge-skills-l0',
            heading: 'Available Skills (Load on Demand)',
            content: [
              'Use SearchSkills and LoadSkill before applying domain workflows:',
              domainMap.text
            ].join('\n'),
            priority: 50
          })
        }
      }

      if (options.mcp !== undefined) {
        const mcpTools = isMcpToolSource(options.mcp)
          ? await options.mcp.snapshot()
          : [...options.mcp]
        if (mcpTools.length > 0) {
          for (const tool of createMcpTools(mcpTools)) {
            api.registerTool(tool)
          }
          const serverMap = buildL0McpServerMap(mcpTools)
          if (serverMap.servers.length > 0 && serverMap.text.length > 0) {
            api.registerPromptSection({
              id: 'knowledge-mcp-l0',
              heading: 'Connected MCP Servers',
              content: [
                'Inspect tool schemas with SearchMcpTools before calling CallMcpTool:',
                serverMap.text
              ].join('\n'),
              priority: 55
            })
          }
          if (options.mcpAnnotationGate) {
            const lookup: McpToolAnnotationLookup = (serverId, toolName) =>
              mcpTools.find((entry) => entry.serverId === serverId && entry.name === toolName)
                ?.annotations
            const predicate = createMcpAnnotationPredicate(options.mcpAnnotationGate, lookup)
            api.onBeforeToolCall(async (event) => {
              if (event.toolName !== 'CallMcpTool') return
              const decision = await predicate({
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                input: event.input,
                cwd: event.cwd ?? '',
                signal: event.signal
              })
              if (decision?.action === 'block') {
                return {
                  action: 'block',
                  reason: decision.reason
                }
              }
              return { action: 'allow' }
            })
          }
        }
      }

      if (options.memory !== undefined) {
        const [searchMemory, rememberMemory, forgetMemory] = createMemoryTools(options.memory)
        api.registerTool(registerTool(searchMemory))
        api.registerTool(registerTool(rememberMemory))
        api.registerTool(registerTool(forgetMemory))
      }
    }
  })
}

export { createKnowledgePlugin, type KnowledgePluginOptions }
