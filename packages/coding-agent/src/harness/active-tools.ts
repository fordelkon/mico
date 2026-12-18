import type { ToolExecutionPort } from '@mico/agent-core'
import type { TurnObservations } from '../context/observations'
import type { ExtensionRunner } from '../extensions/runner'
import { buildSystemPrompt } from '../prompt/system-prompt'
import type { SkillSnapshot } from '../skills/snapshot'
import { registerTool, type RegisteredAgentTool } from '../tools/contract'
import type { ToolApprovalRequest } from '../tools/permissions'
import { createReadToolResult } from '../tools/read-tool-result'
import type { ToolInterceptors, ToolRegistry } from '../tools/registry'
import { createWorkspaceTools, type WorkspaceToolOptions } from '../tools/workspace-tools'
import type { HarnessApprovalPolicy, MinimalHarnessOptions, SetActiveToolsOptions } from './types'

function resolveApprovalHandler(
  policy: HarnessApprovalPolicy = 'auto-approve'
): (request: ToolApprovalRequest, signal: AbortSignal) => Promise<boolean> {
  if (policy === 'auto-approve') return async () => true
  if (policy === 'deny-all') return async () => false
  return policy
}

interface ToolSession {
  id: string
  extensions: ExtensionRunner
  observations?: TurnObservations
}

/** The cached declaration set can outlive an execution gate or a turn's denial cache. */
function createHarnessTools(
  options: MinimalHarnessOptions,
  config: { skills?: SkillSnapshot; projectGuidance?: string },
  session: ToolSession
) {
  const { cwd } = options
  const toolProfile = options.toolProfile ?? 'minimal'
  const promptPreset = options.promptPreset ?? 'minimal'
  const approvalPolicy: HarnessApprovalPolicy = options.approval ?? 'auto-approve'
  const isCustomApprovalFunction =
    approvalPolicy !== 'auto-approve' && approvalPolicy !== 'deny-all'
  let activeToolNames: readonly string[] | null = null
  let prefixToolNames: readonly string[] | null = null
  let gatedActiveToolNames: ReadonlySet<string> | null = null
  let pendingActiveToolsNotice: string | null = null
  let hasRunFirstStep = false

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

    const activeToolGate: ToolInterceptors | undefined =
      gatedActiveToolNames !== null
        ? {
            beforeToolCall: (context) => {
              if (gatedActiveToolNames === null || gatedActiveToolNames.has(context.toolName)) {
                return { action: 'allow' }
              }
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
    executeBatch(calls, signal, onOutputDelta, callbacks) {
      return executionRegistry.executeBatch(calls, signal, onOutputDelta, callbacks)
    }
  }

  return {
    execution: dynamicExecutionPort,
    getActiveTools: getEffectiveActiveToolNames,
    rebuild: rebuildAllRegistries,
    beginTurn() {
      if (isCustomApprovalFunction) refreshExecutionRegistry()
    },
    reset() {
      hasRunFirstStep = false
      gatedActiveToolNames = null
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
      const hadGate = gatedActiveToolNames !== null
      const allPrefixToolsActive = effectiveActiveNames.length === prefixRegistry.definitions.length
      gatedActiveToolNames = allPrefixToolsActive ? null : new Set(effectiveActiveNames)
      pendingActiveToolsNotice =
        effectiveActiveNames.length > 0
          ? `[Active tools updated: currently active tools are ${effectiveActiveNames.join(', ')}. Do not call disabled tools.]`
          : '[Active tools updated: no tools are currently enabled for this session.]'
      if (hadGate !== (gatedActiveToolNames !== null)) {
        refreshExecutionRegistry()
      }
    }
  }
}

export { createHarnessTools }
