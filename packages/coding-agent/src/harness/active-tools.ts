import type { ToolBatchRequest, ToolExecutionPort } from '@mico/agent-core'
import type { ChatProvider } from '@mico/ai-providers'
import * as z from 'zod'
import type { TurnObservations } from '../context/observations'
import type { McpToolAnnotations } from '../contracts/mcp'
import type { ExtensionRunner } from '../extensions/runner'
import { buildSystemPrompt } from '../prompt/system-prompt'
import type { SkillSnapshot } from '../skills/snapshot'
import { registerTool, type RegisteredAgentTool } from '../tools/contract'
import type {
  DelegateResearchToolOptions,
  ResearchForkContext
} from '../tools/delegate-research-tool'
import type { McpTool } from '../tools/mcp-tools'
import type { ToolApprovalRequest } from '../tools/permissions'
import { createReadToolResult } from '../tools/read-tool-result'
import type { BeforeToolCallContext, ToolInterceptors, ToolRegistry } from '../tools/registry'
import { createWorkspaceTools, type WorkspaceToolOptions } from '../tools/workspace-tools'
import type { HarnessApprovalPolicy, MinimalHarnessOptions, SetActiveToolsOptions } from './types'

type ToolCallPredicateDecision = { action: 'allow' } | { action: 'block'; reason: string }

type ToolCallPredicate = (
  context: BeforeToolCallContext
) => Promise<ToolCallPredicateDecision | void> | ToolCallPredicateDecision | void

interface McpAnnotationGate {
  readonly readOnlyOnly?: boolean
  readonly excludeDestructive?: boolean
  /** Optional workflow phase label (e.g. 'plan', 'review') surfaced in block notices. */
  readonly phase?: string
}

type McpToolAnnotationLookup = (
  serverId: string,
  toolName: string
) => McpToolAnnotations | undefined

const McpCallTargetSchema = z.object({
  serverId: z.string().min(1),
  tool: z.string().min(1)
})

function resolveApprovalHandler(
  policy: HarnessApprovalPolicy = 'auto-approve'
): (request: ToolApprovalRequest, signal: AbortSignal) => Promise<boolean> {
  if (policy === 'auto-approve') return async () => true
  if (policy === 'deny-all') return async () => false
  return policy
}

/**
 * Creates a fail-closed `beforeToolCall` predicate gating `CallMcpTool` invocations by
 * MCP tool annotations (`readOnlyHint`, `destructiveHint`) without mutating Token-0 `tools[]`.
 * Missing annotations default conservatively (`readOnlyHint: false`, `destructiveHint: true`).
 */
function createMcpAnnotationPredicate(
  gate: McpAnnotationGate,
  lookup: McpToolAnnotationLookup
): ToolCallPredicate {
  const phaseSuffix = gate.phase?.trim() ? ` during the "${gate.phase.trim()}" phase` : ''
  return (context) => {
    if (!gate.readOnlyOnly && !gate.excludeDestructive) {
      return { action: 'allow' }
    }
    if (context.toolName !== 'CallMcpTool') {
      return { action: 'allow' }
    }
    const parsed = McpCallTargetSchema.safeParse(context.input)
    if (!parsed.success) {
      return {
        action: 'block',
        reason: `CallMcpTool is blocked${phaseSuffix}: missing valid serverId or tool name.`
      }
    }
    const { serverId, tool } = parsed.data
    const annotations = lookup(serverId, tool)
    const isReadOnly = annotations?.readOnlyHint === true
    const isDestructive = annotations !== undefined ? annotations.destructiveHint : true

    if (gate.readOnlyOnly === true && !isReadOnly) {
      return {
        action: 'block',
        reason: `MCP tool "${tool}" is blocked${phaseSuffix}: only read-only MCP tools (readOnlyHint: true) are permitted. Use SearchMcpTools with readOnly: true to find allowed tools.`
      }
    }
    if (gate.excludeDestructive === true && isDestructive) {
      return {
        action: 'block',
        reason: `MCP tool "${tool}" is blocked${phaseSuffix}: destructive MCP tools (destructiveHint: true) are disabled. Use SearchMcpTools with excludeDestructive: true to find safe tools.`
      }
    }
    return { action: 'allow' }
  }
}

function buildMcpGateNotice(gate: McpAnnotationGate | null): string {
  if (gate === null || (!gate.readOnlyOnly && !gate.excludeDestructive)) {
    return '[MCP tool gate cleared: previously restricted MCP annotation filters are lifted.]'
  }
  const phaseLabel = gate.phase?.trim() ? ` (${gate.phase.trim()} phase)` : ''
  const clauses: string[] = []
  if (gate.readOnlyOnly) clauses.push('only read-only MCP tools are permitted')
  if (gate.excludeDestructive) clauses.push('destructive MCP tools are disabled')
  return `[MCP tool gate updated${phaseLabel}: ${clauses.join('; ')}.]`
}

interface ToolSession {
  id: string
  extensions: ExtensionRunner
  observations?: TurnObservations
}

interface HarnessToolsConfig {
  skills?: SkillSnapshot
  projectGuidance?: string
  mcpTools?: readonly McpTool[]
  resolveMcpToolAnnotations?: McpToolAnnotationLookup
  researchProvider?: ChatProvider
  researchLimits?: DelegateResearchToolOptions['limits']
  getResearchForkContext?: () => ResearchForkContext | undefined
}

/** The cached declaration set can outlive an execution gate or a turn's denial cache. */
function createHarnessTools(
  options: MinimalHarnessOptions,
  config: HarnessToolsConfig,
  session: ToolSession
) {
  const { cwd } = options
  const toolProfile = options.toolProfile ?? 'minimal'
  const promptPreset = options.promptPreset ?? 'minimal'
  const approvalPolicy: HarnessApprovalPolicy = options.approval ?? 'auto-approve'
  const isCustomApprovalFunction =
    approvalPolicy !== 'auto-approve' && approvalPolicy !== 'deny-all'
  const effectiveResearchProvider =
    config.researchProvider ?? (toolProfile === 'full' ? options.provider : undefined)
  let activeToolNames: readonly string[] | null = null
  let prefixToolNames: readonly string[] | null = null
  let gatedActiveToolNames: ReadonlySet<string> | null = null
  let activeToolCallPredicate: ToolCallPredicate | null = null
  let activeMcpGate: { gate: McpAnnotationGate; predicate: ToolCallPredicate } | null = null
  let pendingActiveToolsNotice: string | null = null
  let hasRunFirstStep = false

  const mcpAnnotationsByKey = new Map<string, McpToolAnnotations | undefined>()
  for (const tool of config.mcpTools ?? []) {
    mcpAnnotationsByKey.set(`${tool.serverId}:${tool.name}`, tool.annotations)
  }

  const defaultMcpAnnotationLookup: McpToolAnnotationLookup = (serverId, toolName) => {
    const resolved = config.resolveMcpToolAnnotations?.(serverId, toolName)
    if (resolved !== undefined) return resolved
    return mcpAnnotationsByKey.get(`${serverId}:${toolName}`)
  }

  const hasAnyExecutionGate = (): boolean =>
    gatedActiveToolNames !== null || activeToolCallPredicate !== null || activeMcpGate !== null

  const queueNotice = (notice: string): void => {
    pendingActiveToolsNotice = pendingActiveToolsNotice
      ? `${pendingActiveToolsNotice}\n${notice}`
      : notice
  }

  const getEffectiveActiveToolNames = (): string[] => {
    const allNames = baseRegistry.definitions.map((definition) => definition.name)
    if (activeToolNames === null) return allNames
    const allowed = new Set(activeToolNames)
    return allNames.filter((name) => allowed.has(name))
  }

  const buildBaseRegistry = (): ToolRegistry => {
    const { observations, extensions: extensionRunner, id: sessionId } = session
    const extensionTools = extensionRunner.getCustomTools()
    const combinedCustomTools: RegisteredAgentTool[] = [
      ...extensionTools,
      ...(options.customTools ?? [])
    ]
    if (
      observations &&
      toolProfile !== 'full' &&
      !combinedCustomTools.some((tool) => tool.definition.name === 'ReadToolResult')
    ) {
      combinedCustomTools.push(registerTool(createReadToolResult(observations)))
    }

    const workspaceToolOptions: WorkspaceToolOptions = {
      toolProfile,
      requestApproval: resolveApprovalHandler(approvalPolicy),
      permissionMode: options.permissionMode,
      includeTools: options.includeTools,
      excludeTools: options.excludeTools,
      operations: options.operations,
      customTools: combinedCustomTools,
      observations,
      skills: config.skills,
      projectInstructions: config.projectGuidance
    }
    if (config.mcpTools !== undefined) {
      workspaceToolOptions.mcpTools = config.mcpTools
    }
    if (options.telemetry !== undefined) {
      workspaceToolOptions.telemetry = options.telemetry
    }
    if (options.cacheRetention !== undefined) {
      workspaceToolOptions.cacheRetention = options.cacheRetention
    }
    if (effectiveResearchProvider !== undefined) {
      workspaceToolOptions.researchProvider = effectiveResearchProvider
    }
    if (config.researchLimits !== undefined) {
      workspaceToolOptions.researchLimits = config.researchLimits
    }
    if (config.getResearchForkContext !== undefined) {
      workspaceToolOptions.getResearchForkContext = config.getResearchForkContext
    }

    const activeToolGate: ToolInterceptors | undefined = hasAnyExecutionGate()
      ? {
          beforeToolCall: async (context) => {
            if (gatedActiveToolNames !== null && !gatedActiveToolNames.has(context.toolName)) {
              const activeList = getEffectiveActiveToolNames()
              const activeSummary =
                activeList.length > 0
                  ? `Currently active tools: ${activeList.join(', ')}.`
                  : 'No tools are currently active.'
              return {
                action: 'block',
                reason: `Tool "${context.toolName}" is currently disabled. ${activeSummary}`
              }
            }
            if (activeMcpGate !== null) {
              const mcpDecision = await activeMcpGate.predicate(context)
              if (mcpDecision?.action === 'block') return mcpDecision
            }
            if (activeToolCallPredicate !== null) {
              const customDecision = await activeToolCallPredicate(context)
              if (customDecision?.action === 'block') return customDecision
            }
            return { action: 'allow' }
          }
        }
      : undefined

    if (extensionRunner.extensionNames.length > 0) {
      workspaceToolOptions.interceptors = extensionRunner.toToolInterceptors(
        activeToolGate,
        sessionId
      )
      workspaceToolOptions.hookTimeoutMs = extensionRunner.hookTimeoutMs
    } else if (activeToolGate !== undefined) {
      workspaceToolOptions.interceptors = activeToolGate
    }

    return createWorkspaceTools(cwd, workspaceToolOptions)
  }

  let baseRegistry = buildBaseRegistry()
  let prefixRegistry = baseRegistry
  let executionRegistry = baseRegistry

  const rebuildSystemPrompt = (): string => {
    const customSections = session.extensions.getPromptSections()
    return buildSystemPrompt({
      preset: promptPreset,
      cwd,
      tools: prefixRegistry.toolPromptDescriptors,
      customSections: customSections.length > 0 ? customSections : undefined,
      appendText: options.appendSystemPrompt,
      overrideSystemPrompt: options.systemPrompt
    })
  }

  let currentSystemPrompt = rebuildSystemPrompt()
  let historyBudgets = prefixRegistry.historyBudgets

  const refreshExecutionRegistry = (): void => {
    baseRegistry = buildBaseRegistry()
    executionRegistry =
      prefixToolNames !== null ? baseRegistry.withActiveTools(prefixToolNames) : baseRegistry
  }

  const rebuildAllRegistries = (): void => {
    refreshExecutionRegistry()
    prefixRegistry = executionRegistry
    currentSystemPrompt = rebuildSystemPrompt()
    historyBudgets = prefixRegistry.historyBudgets
  }

  const dynamicExecutionPort: ToolExecutionPort = {
    executeBatch(request: ToolBatchRequest) {
      return executionRegistry.executeBatch(request)
    }
  }

  return {
    execution: dynamicExecutionPort,
    getActiveTools: getEffectiveActiveToolNames,
    getMcpAnnotationGate: (): McpAnnotationGate | null => activeMcpGate?.gate ?? null,
    rebuild: rebuildAllRegistries,
    beginTurn() {
      if (isCustomApprovalFunction || effectiveResearchProvider !== undefined) {
        refreshExecutionRegistry()
      }
    },
    reset() {
      hasRunFirstStep = false
      gatedActiveToolNames = null
      activeToolCallPredicate = null
      activeMcpGate = null
      pendingActiveToolsNotice = null
      prefixToolNames = activeToolNames !== null ? [...activeToolNames] : null
      rebuildAllRegistries()
    },
    getPrefix() {
      return { systemPrompt: currentSystemPrompt, tools: prefixRegistry.definitions }
    },
    prepareStep() {
      hasRunFirstStep = true
      const notice = pendingActiveToolsNotice
      pendingActiveToolsNotice = null
      return {
        notice,
        disabled: gatedActiveToolNames?.size === 0,
        systemPrompt: currentSystemPrompt,
        definitions: prefixRegistry.definitions,
        historyBudgets
      }
    },
    setToolCallPredicate: (predicate: ToolCallPredicate | null, notice?: string): void => {
      const hadGate = hasAnyExecutionGate()
      activeToolCallPredicate = predicate
      if (notice?.trim()) queueNotice(notice.trim())
      if (hadGate !== hasAnyExecutionGate()) {
        refreshExecutionRegistry()
      }
    },
    setMcpAnnotationGate: (
      gate: McpAnnotationGate | null,
      lookup?: McpToolAnnotationLookup
    ): void => {
      const hadGate = hasAnyExecutionGate()
      if (gate === null || (!gate.readOnlyOnly && !gate.excludeDestructive)) {
        activeMcpGate = null
        if (hadGate) queueNotice(buildMcpGateNotice(null))
      } else {
        const effectiveLookup = lookup ?? defaultMcpAnnotationLookup
        activeMcpGate = {
          gate: { ...gate },
          predicate: createMcpAnnotationPredicate(gate, effectiveLookup)
        }
        queueNotice(buildMcpGateNotice(gate))
      }
      if (hadGate !== hasAnyExecutionGate()) {
        refreshExecutionRegistry()
      }
    },
    setActiveTools: (names: readonly string[], setOptions?: SetActiveToolsOptions): void => {
      const requestedSet = new Set(names)
      const effectiveActiveNames = baseRegistry.definitions
        .map((definition) => definition.name)
        .filter((name) => requestedSet.has(name))
      const effectiveCacheRetention = options.cacheRetention ?? 'short'
      const currentPrefixNames = new Set(
        prefixRegistry.definitions.map((definition) => definition.name)
      )
      const addsUnseenTool = effectiveActiveNames.some((name) => !currentPrefixNames.has(name))
      const shouldRebuildPrefix =
        setOptions?.rebuildPrefix === true ||
        effectiveCacheRetention === 'none' ||
        !hasRunFirstStep ||
        addsUnseenTool

      activeToolNames = [...names]

      if (shouldRebuildPrefix) {
        prefixToolNames = [...names]
        gatedActiveToolNames = null
        pendingActiveToolsNotice = null
        rebuildAllRegistries()
        return
      }

      // Mid-session cache-safe mode: keep Token-0 tools and systemPrompt byte-identical.
      const hadGate = hasAnyExecutionGate()
      const allPrefixToolsActive = effectiveActiveNames.length === prefixRegistry.definitions.length
      gatedActiveToolNames = allPrefixToolsActive ? null : new Set(effectiveActiveNames)
      queueNotice(
        effectiveActiveNames.length > 0
          ? `[Active tools updated: currently active tools are ${effectiveActiveNames.join(', ')}. Do not call disabled tools.]`
          : '[Active tools updated: no tools are currently enabled for this session.]'
      )
      if (hadGate !== hasAnyExecutionGate()) {
        refreshExecutionRegistry()
      }
    }
  }
}

export {
  createHarnessTools,
  createMcpAnnotationPredicate,
  type HarnessToolsConfig,
  type McpAnnotationGate,
  type McpToolAnnotationLookup,
  type ToolCallPredicate,
  type ToolCallPredicateDecision
}
