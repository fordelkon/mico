import {
  createAgentController,
  type AgentControllerOptions,
  type AgentEvent,
  type AgentHistoryPort,
  type AgentStep,
  type AggregatedUsage,
  type PreparedStepInput,
  type ToolExecutionPort,
  type ToolExecutionTrace
} from '@mico/agent-core'
import type { ChatProviderMessage, ProviderUsage, ThinkingSelection } from '@mico/ai-providers'
import { TurnObservations } from '../context/observations'
import { prepareTurnInput } from '../context/provider-input'
import { createExtensionRunner, ExtensionRunner } from '../extensions/runner'
import { buildAttributedContextMessages, buildSystemPrompt } from '../prompt/system-prompt'
import { SessionTree } from '../session/session-tree'
import type { SkillSnapshot } from '../skills/snapshot'
import { registerTool, type RegisteredAgentTool } from '../tools/contract'
import type { ToolApprovalRequest } from '../tools/permissions'
import { createReadToolResult } from '../tools/read-tool-result'
import type { ToolInterceptors, ToolRegistry } from '../tools/registry'
import { createWorkspaceTools, type WorkspaceToolOptions } from '../tools/workspace-tools'
import type {
  HarnessApprovalPolicy,
  HarnessPromptOptions,
  HarnessTurnResult,
  MinimalHarness,
  MinimalHarnessOptions,
  SetActiveToolsOptions
} from './types'

const SHORT_CACHE_TTL_MS = 5.5 * 60_000
const LONG_CACHE_TTL_MS = 55 * 60_000

function extractExtensionPrefixMessages(
  originalHistory: readonly ChatProviderMessage[],
  transformedHistory: readonly ChatProviderMessage[]
): ChatProviderMessage[] {
  if (originalHistory.length === 0 || transformedHistory.length <= originalHistory.length) {
    return []
  }
  const firstOriginal = originalHistory[0]
  const firstOriginalJson = JSON.stringify(firstOriginal)
  const candidatePrefixLen = transformedHistory.length - originalHistory.length
  const candidateMsg = transformedHistory[candidatePrefixLen]
  if (candidateMsg === firstOriginal || JSON.stringify(candidateMsg) === firstOriginalJson) {
    return structuredClone(transformedHistory.slice(0, candidatePrefixLen))
  }
  const matchIndex = transformedHistory.findIndex(
    (msg) => msg === firstOriginal || JSON.stringify(msg) === firstOriginalJson
  )
  if (matchIndex > 0) {
    return structuredClone(transformedHistory.slice(0, matchIndex))
  }
  return []
}

function resolveApprovalHandler(
  policy: HarnessApprovalPolicy = 'auto-approve'
): (request: ToolApprovalRequest, signal: AbortSignal) => Promise<boolean> {
  if (policy === 'auto-approve') return async () => true
  if (policy === 'deny-all') return async () => false
  return policy
}

interface HarnessRuntimeConfig {
  options: MinimalHarnessOptions
  tree: SessionTree
  initialExtensionRunner?: ExtensionRunner
  skills?: SkillSnapshot
  skillsSummary?: string
  projectGuidance?: string
  enableObservations?: boolean
  useTurnInputProjection?: boolean
  applicationInputBudgetTokens?: number | false
  appendMessage?: (message: ChatProviderMessage) => void
  flushStore?: () => Promise<void>
  onBeforePrompt?: (promptText: string, signal: AbortSignal) => Promise<void>
  onPrepareNextStep?: (context: {
    step: number
    history: readonly ChatProviderMessage[]
    lastStep: AgentStep
    signal: AbortSignal
  }) => Promise<ChatProviderMessage[] | void>
  onStepUsage?: (usage: ProviderUsage | undefined) => void
  onReset?: () => SessionTree
  assertNotDisposed?: () => void
}

interface HarnessRuntimeHandle {
  harness: MinimalHarness
  isRunning: () => boolean
  getSystemPrompt: () => string
  getActiveRegistry: () => ToolRegistry
  getLivePrefixMessages: () => readonly ChatProviderMessage[]
  invalidateWorkspaceState: () => void
  getSessionId: () => string
  getExtensionRunner: () => Promise<ExtensionRunner>
}

function createHarnessRuntime(config: HarnessRuntimeConfig): HarnessRuntimeHandle {
  const { options } = config
  const cwd = options.cwd
  const toolProfile = options.toolProfile ?? 'minimal'
  const promptPreset = options.promptPreset ?? 'minimal'
  const thinkingEffort = options.thinkingEffort ?? 'none'
  const approvalPolicy: HarnessApprovalPolicy = options.approval ?? 'auto-approve'
  const isCustomApprovalFunction =
    approvalPolicy !== 'auto-approve' && approvalPolicy !== 'deny-all'
  const enableObservations = Boolean(config.enableObservations && cwd)

  let tree = config.tree
  let sessionId = options.sessionId ?? tree.header.id
  let extensionRunner: ExtensionRunner = config.initialExtensionRunner ?? ExtensionRunner.empty()
  let extensionsInitialized =
    config.initialExtensionRunner !== undefined || !options.extensions?.length
  let observations = enableObservations ? new TurnObservations() : undefined
  let activeToolNames: readonly string[] | null = null
  let prefixToolNames: readonly string[] | null = null
  let gatedActiveToolNames: ReadonlySet<string> | null = null
  let pendingActiveToolsNotice: string | null = null
  let hasRunFirstStep = false
  let workspaceGeneration = 0
  let lastStepAtMs: number | undefined
  let latestExtensionPrefix: ChatProviderMessage[] = []

  const getEffectiveActiveToolNames = (): string[] => {
    const allNames = baseRegistry.definitions.map((definition) => definition.name)
    if (activeToolNames === null) return allNames
    const allowed = new Set(activeToolNames)
    return allNames.filter((name) => allowed.has(name))
  }

  const buildBaseRegistry = (): ToolRegistry => {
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
      requestApproval: resolveApprovalHandler(approvalPolicy)
    }
    if (options.permissionMode !== undefined) {
      workspaceToolOptions.permissionMode = options.permissionMode
    }
    if (options.includeTools !== undefined) {
      workspaceToolOptions.includeTools = options.includeTools
    }
    if (options.excludeTools !== undefined) {
      workspaceToolOptions.excludeTools = options.excludeTools
    }
    if (options.operations !== undefined) workspaceToolOptions.operations = options.operations
    if (combinedCustomTools.length > 0) workspaceToolOptions.customTools = combinedCustomTools
    if (observations !== undefined) workspaceToolOptions.observations = observations
    if (config.skills !== undefined) workspaceToolOptions.skills = config.skills
    if (config.projectGuidance !== undefined) {
      workspaceToolOptions.projectInstructions = config.projectGuidance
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

  const attributedContextMessages = buildAttributedContextMessages({
    projectGuidance: config.projectGuidance,
    skillsSummary: config.skillsSummary
  })

  const rebuildSystemPrompt = (): string => {
    const customSections = extensionRunner.getPromptSections()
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

  const rebuildAllRegistries = (): void => {
    baseRegistry = buildBaseRegistry()
    prefixRegistry =
      prefixToolNames !== null ? baseRegistry.withActiveTools(prefixToolNames) : baseRegistry
    executionRegistry = prefixRegistry
    currentSystemPrompt = rebuildSystemPrompt()
  }

  const refreshExecutionRegistry = (): void => {
    baseRegistry = buildBaseRegistry()
    executionRegistry =
      prefixToolNames !== null ? baseRegistry.withActiveTools(prefixToolNames) : baseRegistry
  }

  const ensureExtensions = async (): Promise<ExtensionRunner> => {
    if (extensionsInitialized) return extensionRunner
    const runnerOptions =
      options.onExtensionError !== undefined || options.extensionHookTimeoutMs !== undefined
        ? {
            onError: options.onExtensionError,
            hookTimeoutMs: options.extensionHookTimeoutMs
          }
        : undefined
    extensionRunner = await createExtensionRunner(options.extensions ?? [], runnerOptions)
    extensionsInitialized = true
    rebuildAllRegistries()
    return extensionRunner
  }

  const dynamicExecutionPort: ToolExecutionPort = {
    executeBatch(calls, signal, onOutputDelta, callbacks) {
      return executionRegistry.executeBatch(calls, signal, onOutputDelta, callbacks)
    }
  }

  const persistMessage = (message: ChatProviderMessage): void => {
    if (config.appendMessage) {
      config.appendMessage(message)
      return
    }
    tree.appendMessage(message)
  }

  const historyPort: AgentHistoryPort = {
    getMessages: () => tree.buildReplayMessages(),
    append: (messages) => {
      for (const message of messages) {
        persistMessage(message)
      }
    },
    flush: config.flushStore,
    reset: () => {
      if (config.onReset) {
        tree = config.onReset()
      } else {
        tree = new SessionTree({ cwd, id: options.sessionId })
      }
      sessionId = options.sessionId ?? tree.header.id
      if (enableObservations) {
        observations = new TurnObservations()
      }
      hasRunFirstStep = false
      lastStepAtMs = undefined
      latestExtensionPrefix = []
      workspaceGeneration += 1
      gatedActiveToolNames = null
      pendingActiveToolsNotice = null
      prefixToolNames = activeToolNames !== null ? [...activeToolNames] : null
      rebuildAllRegistries()
    }
  }

  let currentRunSignal: AbortSignal | undefined
  let currentPromptText = ''
  let beforeTurnCompleted = false
  let stepMessagesOverride:
    | {
        baseLength: number
        messages: ChatProviderMessage[]
        thinkingEffort?: ThinkingSelection
      }
    | undefined

  const prepareExtensionStep = async (
    stepNumber: number,
    history: readonly ChatProviderMessage[],
    toolsAllowed: boolean
  ): Promise<void> => {
    if (extensionRunner.extensionNames.length === 0) {
      latestExtensionPrefix = []
      return
    }
    const transformed = await extensionRunner.runTransformContext(history, sessionId)
    const adaptiveThinking = options.provider.isAdaptiveThinking?.()
    const beforeStepEvent: Parameters<ExtensionRunner['runBeforeModelStep']>[0] = {
      sessionId,
      step: stepNumber,
      messages: transformed,
      toolsAllowed
    }
    if (adaptiveThinking !== undefined) {
      beforeStepEvent.adaptiveThinking = adaptiveThinking
    }
    const outcome = await extensionRunner.runBeforeModelStep(beforeStepEvent)
    latestExtensionPrefix = extractExtensionPrefixMessages(history, outcome.messages)
    type StepMessagesOverride = {
      baseLength: number
      messages: ChatProviderMessage[]
      thinkingEffort?: ThinkingSelection
    }
    const nextOverride: StepMessagesOverride = {
      baseLength: history.length,
      messages: outcome.messages
    }
    if (outcome.thinkingEffort !== undefined) {
      nextOverride.thinkingEffort = outcome.thinkingEffort
    }
    stepMessagesOverride = nextOverride
  }

  const controllerOptions: AgentControllerOptions = {
    provider: options.provider,
    registry: dynamicExecutionPort,
    thinkingEffort,
    history: historyPort,
    steeringMode: options.steeringMode ?? 'all',
    followUpMode: options.followUpMode ?? 'one-at-a-time',
    onBeforeRun: async ({ text, signal }) => {
      currentRunSignal = signal
      currentPromptText = text ?? ''
      beforeTurnCompleted = false
      stepMessagesOverride = undefined
      await ensureExtensions()
      signal.throwIfAborted()
      if (isCustomApprovalFunction) {
        // Reset per-turn remembered denials without rebuilding systemPrompt or mutating prefix tools.
        refreshExecutionRegistry()
      }
      if (config.onBeforePrompt && text !== undefined) {
        await config.onBeforePrompt(text, signal)
        signal.throwIfAborted()
      }
    },
    onBeforePass: async ({ passIndex, history, signal }) => {
      if (passIndex === 0) {
        await extensionRunner.runBeforeTurn({
          sessionId,
          promptText: currentPromptText,
          cwd,
          workspaceGeneration
        })
        beforeTurnCompleted = true
        signal.throwIfAborted()
      }
      await prepareExtensionStep(1, history, true)
      signal.throwIfAborted()
    },
    prepareStep: (history, toolsAllowed): PreparedStepInput => {
      hasRunFirstStep = true
      let effectiveHistory = history
      let stepThinkingOverride: ThinkingSelection | undefined
      if (stepMessagesOverride) {
        const trailing = history.slice(stepMessagesOverride.baseLength)
        effectiveHistory =
          trailing.length > 0
            ? [...stepMessagesOverride.messages, ...trailing]
            : stepMessagesOverride.messages
        stepThinkingOverride = stepMessagesOverride.thinkingEffort
        stepMessagesOverride = undefined
      }
      if (pendingActiveToolsNotice !== null) {
        effectiveHistory = [
          ...effectiveHistory,
          { role: 'user', parts: [{ type: 'text', text: pendingActiveToolsNotice }] }
        ]
        pendingActiveToolsNotice = null
      }

      const effectiveCacheRetention = options.cacheRetention ?? 'short'
      const keepToolsForCache = effectiveCacheRetention !== 'none'
      const cacheTtlMs =
        effectiveCacheRetention === 'short'
          ? SHORT_CACHE_TTL_MS
          : effectiveCacheRetention === 'long'
            ? LONG_CACHE_TTL_MS
            : undefined
      const now = Date.now()
      const idleTtlExpired =
        lastStepAtMs !== undefined && cacheTtlMs !== undefined && now - lastStepAtMs > cacheTtlMs
      lastStepAtMs = now

      const systemPrompt = currentSystemPrompt
      const systemMessages: ChatProviderMessage[] =
        systemPrompt.length > 0
          ? [{ role: 'system', parts: [{ type: 'text', text: systemPrompt }] }]
          : []
      const assembleMessages = (msgs: readonly ChatProviderMessage[]): ChatProviderMessage[] => [
        ...systemMessages,
        ...attributedContextMessages,
        ...msgs
      ]

      const shouldProjectInput =
        observations !== undefined ||
        config.useTurnInputProjection === true ||
        config.applicationInputBudgetTokens !== undefined

      let prepared: PreparedStepInput
      if (shouldProjectInput) {
        const turnInput: Parameters<typeof prepareTurnInput>[0] = {
          history: effectiveHistory,
          prepareMessages: assembleMessages,
          toolContext: {
            observations,
            definitions: prefixRegistry.definitions,
            historyBudgets: prefixRegistry.historyBudgets
          },
          toolsAllowed: keepToolsForCache ? true : toolsAllowed,
          idleTtlExpired,
          thinkingEffort: stepThinkingOverride ?? thinkingEffort,
          signal: currentRunSignal ?? new AbortController().signal
        }
        if (config.applicationInputBudgetTokens !== undefined) {
          turnInput.applicationInputBudgetTokens = config.applicationInputBudgetTokens
        }
        const projected = prepareTurnInput(turnInput)
        prepared = { messages: projected.request.messages }
        if (projected.request.tools !== undefined && projected.request.tools.length > 0) {
          prepared.tools = projected.request.tools
        }
      } else {
        prepared = { messages: assembleMessages(effectiveHistory) }
        if ((toolsAllowed || keepToolsForCache) && prefixRegistry.definitions.length > 0) {
          prepared.tools = prefixRegistry.definitions
        }
      }

      const noActiveToolsGated = gatedActiveToolNames !== null && gatedActiveToolNames.size === 0
      if (!toolsAllowed || noActiveToolsGated) {
        if (keepToolsForCache && prepared.tools?.length) {
          prepared.toolChoice = 'none'
        } else {
          prepared.tools = undefined
        }
      }
      if (stepThinkingOverride !== undefined) {
        prepared.thinkingEffort = stepThinkingOverride
      }
      // Enable prompt caching by default unless caller explicitly opts out via 'none'.
      prepared.cacheRetention = effectiveCacheRetention
      prepared.collectPerformanceMetrics = true
      if (sessionId) {
        prepared.sessionId = sessionId
      }
      return prepared
    },
    prepareNextStep: async ({ step, history, lastStep, toolsAllowed }) => {
      if (config.flushStore) await config.flushStore()
      const signal = currentRunSignal ?? new AbortController().signal
      let nextHistory = history
      let replaced: ChatProviderMessage[] | undefined
      if (config.onPrepareNextStep) {
        const candidate = await config.onPrepareNextStep({
          step,
          history,
          lastStep,
          signal
        })
        signal.throwIfAborted()
        if (candidate) {
          nextHistory = candidate
          replaced = candidate
        }
      }
      await prepareExtensionStep(step, nextHistory, toolsAllowed)
      return replaced
    },
    onAfterStep: async (step, context) => {
      lastStepAtMs = Date.now()
      config.onStepUsage?.(context.usage)
      if (extensionRunner.extensionNames.length === 0) return undefined
      const event: Parameters<ExtensionRunner['runAfterModelStep']>[0] = {
        sessionId,
        step,
        history: context.history,
        cwd
      }
      if (context.usage !== undefined) event.usage = context.usage
      if (currentRunSignal !== undefined) event.signal = currentRunSignal
      if (context.maxSteps !== undefined) event.maxSteps = context.maxSteps
      if (context.remainingSteps !== undefined) event.remainingSteps = context.remainingSteps
      if (context.elapsedMs !== undefined) event.elapsedMs = context.elapsedMs
      return extensionRunner.runAfterModelStep(event)
    },
    onAfterRun: async (afterContext) => {
      currentRunSignal = undefined
      stepMessagesOverride = undefined
      if (!beforeTurnCompleted) return
      beforeTurnCompleted = false
      const afterEvent: Parameters<ExtensionRunner['runAfterTurn']>[0] = {
        sessionId,
        assistantText: afterContext.text,
        steps: afterContext.steps.length,
        aborted: afterContext.aborted
      }
      if (afterContext.error !== undefined) {
        afterEvent.errorMessage = afterContext.error.message
      }
      await extensionRunner.runAfterTurn(afterEvent)
    }
  }
  if (options.maxSteps !== undefined) controllerOptions.maxSteps = options.maxSteps
  if (options.maxAttempts !== undefined) controllerOptions.maxAttempts = options.maxAttempts
  if (options.retryDelayMs !== undefined) controllerOptions.retryDelayMs = options.retryDelayMs
  if (options.telemetry !== undefined) controllerOptions.telemetry = options.telemetry

  const controller = createAgentController(controllerOptions)

  const harness: MinimalHarness = {
    async prompt(text: string, promptOptions?: HarnessPromptOptions): Promise<HarnessTurnResult> {
      config.assertNotDisposed?.()
      const collectedEvents: AgentEvent[] = []
      const collectedTraces: ToolExecutionTrace[] = []
      const unsubscribe = controller.subscribe((event) => {
        collectedEvents.push(event)
        if (event.type === 'tool_execution_end') {
          collectedTraces.push(event.execution.trace)
        }
      })
      try {
        const result = await controller.prompt(text, promptOptions)
        return {
          text: result.text,
          steps: result.steps,
          toolTraces: collectedTraces,
          messages: result.messages,
          usage: result.usage,
          events: collectedEvents,
          aborted: result.aborted
        }
      } finally {
        unsubscribe()
      }
    },

    steer(text: string): void {
      controller.steer(text)
    },

    followUp(text: string): void {
      controller.followUp(text)
    },

    abort(): void {
      controller.abort()
    },

    waitForIdle(): Promise<void> {
      return controller.waitForIdle()
    },

    reset(): void {
      config.assertNotDisposed?.()
      controller.reset()
    },

    subscribe(listener: (event: AgentEvent) => void): () => void {
      return controller.subscribe(listener)
    },

    setActiveTools(names: readonly string[], setOptions?: SetActiveToolsOptions): void {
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
    },

    getActiveTools(): readonly string[] {
      return getEffectiveActiveToolNames()
    },

    getMessages(): readonly ChatProviderMessage[] {
      return tree.buildReplayMessages()
    },

    getTree(): SessionTree {
      return tree
    },

    getTotalUsage(): AggregatedUsage {
      return controller.getState().totalUsage
    }
  }

  return {
    harness,
    isRunning: () => controller.getState().isRunning,
    getSystemPrompt: () => currentSystemPrompt,
    getActiveRegistry: () => prefixRegistry,
    getLivePrefixMessages: () => [...attributedContextMessages, ...latestExtensionPrefix],
    invalidateWorkspaceState: () => {
      workspaceGeneration += 1
      latestExtensionPrefix = []
    },
    getSessionId: () => sessionId,
    getExtensionRunner: ensureExtensions
  }
}

/** Level-2 minimal coding harness with zero ambient disk discovery and Pi's 4-tool default substrate. */
function createMinimalHarness(options: MinimalHarnessOptions): MinimalHarness {
  const tree = new SessionTree({ cwd: options.cwd, id: options.sessionId })
  const runtime = createHarnessRuntime({
    options,
    tree,
    projectGuidance: options.projectGuidance
  })
  return runtime.harness
}

export { createHarnessRuntime, createMinimalHarness, resolveApprovalHandler }
export type { HarnessRuntimeConfig, HarnessRuntimeHandle }
