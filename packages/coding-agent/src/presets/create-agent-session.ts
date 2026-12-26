import type { TelemetryContext } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderConfiguration,
  ChatProviderModelParameters,
  ThinkingSelection
} from '@mico/ai-providers'
import {
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  resolveModelInputLimit,
  type CodeModeLoadout,
  type ContextMeasurement,
  type ExecutionProfileSnapshot,
  type PermissionMode
} from '@mico/protocol'
import { InMemorySubagentRunStore } from '../agents/orchestration'
import { TurnObservations } from '../context/observations'
import { createExtensionRunner } from '../extensions/runner'
import type { Extension, ExtensionErrorEvent } from '../extensions/types'
import type { ToolApprovalOutcome, ToolApprovalRequest } from '../governance/policy'
import type { TurnMemory } from '../memory/reference'
import type { SessionModels } from '../models/model-profile'
import type { PromptPreset } from '../prompt/system-prompt'
import { createAgentHost, type AgentSession } from '../runtime/agent-host'
import {
  createWorkspaceTools,
  type SubagentWiringOptions,
  type ToolProfile,
  type WorkspaceCodeModeOptions
} from '../runtime/workspace-tools'
import { JsonlSessionStore } from '../session/jsonl-session-store'
import { InMemorySessionStore } from '../session/memory-session-store'
import type { SessionTree } from '../session/session-tree'
import { registerTool, type RegisteredAgentTool } from '../tools/contract'
import type { McpToolSource } from '../tools/mcp-tools'
import type { WorkspaceOperations } from '../tools/operations'
import { createReadToolResult } from '../tools/read-tool-result'
import type { AgentSessionApprovalPolicy, AgentSessionAutoCompactionOptions } from './presets'

interface AgentSessionOptions {
  provider: ChatProvider
  cwd: string | null
  projectId?: string | null
  sessionId?: string
  modelId?: string
  toolProfile?: ToolProfile
  promptPreset?: PromptPreset
  projectGuidance?: string
  appendSystemPrompt?: string
  systemPrompt?: string
  discoverGuidance?: boolean
  discoverSkills?: boolean
  userHome?: string
  enableObservations?: boolean
  /** Defaults to `'deny-all'` (fail-closed) unless explicitly overridden. */
  approval?: AgentSessionApprovalPolicy
  permissionMode?: PermissionMode
  extensions?: readonly Extension[]
  onExtensionError?: (event: ExtensionErrorEvent) => void
  extensionHookTimeoutMs?: number
  customTools?: readonly RegisteredAgentTool[]
  includeTools?: readonly string[]
  excludeTools?: readonly string[]
  operations?: WorkspaceOperations
  codeMode?: CodeModeLoadout | WorkspaceCodeModeOptions
  subagents?: SubagentWiringOptions
  mcp?: McpToolSource
  memories?: TurnMemory
  sessionFile?: string
  tree?: SessionTree
  jsonlStore?: JsonlSessionStore
  maxSteps?: number
  maxAttempts?: number
  retryDelayMs?: number
  stepStallTimeoutMs?: number
  thinkingEffort?: ThinkingSelection
  cacheRetention?: CacheRetention
  runtimeMeter?: boolean
  telemetry?: TelemetryContext
  validateResponse?: (text: string) => string | null
  applicationInputBudgetTokens?: number | false
  autoCompaction?: AgentSessionAutoCompactionOptions
  maxSummaryChars?: number
  onStepContextMeasurement?: (measurement: ContextMeasurement, stepIndex: number) => void
}

function resolveApprovalHandler(
  policy: AgentSessionApprovalPolicy = 'deny-all'
): (request: ToolApprovalRequest, signal: AbortSignal) => Promise<ToolApprovalOutcome> {
  if (policy === 'auto-approve') return async () => true
  if (policy === 'deny-all') return async () => false
  return policy
}

function createSingleProviderModels(
  provider: ChatProvider,
  modelId: string,
  parameters?: ChatProviderModelParameters
): SessionModels {
  const providerKind = provider.provider
  let baseConfig: ChatProviderConfiguration
  if (providerKind === 'anthropic-compatible') {
    baseConfig = {
      provider: 'anthropic-compatible',
      baseUrl: 'http://in-process',
      apiKey: '',
      modelId,
      maxTokens: parameters?.maxTokens ?? 4_096
    }
  } else if (providerKind === 'openai-responses') {
    baseConfig = {
      provider: 'openai-responses',
      baseUrl: 'http://in-process',
      apiKey: '',
      modelId
    }
  } else if (providerKind === 'openai-compatible') {
    baseConfig = {
      provider: 'openai-compatible',
      baseUrl: 'http://in-process',
      apiKey: '',
      modelId
    }
  } else {
    baseConfig = {
      provider: 'ollama',
      baseUrl: 'http://in-process',
      modelId
    }
  }
  if (parameters !== undefined) {
    baseConfig.parameters = parameters
  }

  const entryId = `in-process:${modelId}`
  const toProfile = (
    configuration: ChatProviderConfiguration,
    modelEntryId: string,
    thinkingEffort: ExecutionProfileSnapshot['thinkingEffort']
  ): ExecutionProfileSnapshot => ({
    modelEntryId,
    providerId: configuration.provider,
    modelId: configuration.modelId,
    thinkingEffort,
    configurationDigest: `${configuration.provider}:${configuration.modelId}`
  })

  const selection = {
    provider,
    configuration: baseConfig,
    modelEntryId: entryId
  }

  return {
    resolveForSession: () => selection,
    resolveForProfile: () => selection,
    getCapabilities: () => provider.getModelCapabilities(),
    getChatConfigurationForModelEntry: () => baseConfig,
    toProfile
  }
}

function buildModelParameters(
  autoCompaction?: AgentSessionAutoCompactionOptions
): ChatProviderModelParameters | undefined {
  if (!autoCompaction) return undefined
  const params: ChatProviderModelParameters = {}
  let hasAny = false
  if (autoCompaction.contextWindow !== undefined) {
    params.contextWindow = autoCompaction.contextWindow
    hasAny = true
  }
  if (autoCompaction.reserveTokens !== undefined) {
    params.maxTokens = autoCompaction.reserveTokens
    hasAny = true
  }
  return hasAny ? params : undefined
}

function resolveCompactionBudgetConfig(options: AgentSessionOptions, enableObservations: boolean) {
  const auto = options.autoCompaction
  const hardWindowLimit =
    auto?.contextWindow !== undefined
      ? resolveModelInputLimit(auto.contextWindow, auto.reserveTokens)
      : undefined

  let applicationInputBudgetTokens: number | false
  let autoCompactionPercent: number | false | undefined
  let disableMidTurnCompaction: boolean

  if (options.applicationInputBudgetTokens !== undefined) {
    applicationInputBudgetTokens = options.applicationInputBudgetTokens
    if (auto?.enabled) {
      disableMidTurnCompaction = auto.midTurn === false
      if (
        applicationInputBudgetTokens !== false &&
        auto.budgetTokens !== undefined &&
        auto.budgetTokens < applicationInputBudgetTokens
      ) {
        autoCompactionPercent = Math.max(
          1,
          Math.min(99, Math.floor((auto.budgetTokens / applicationInputBudgetTokens) * 100))
        )
      }
    } else {
      autoCompactionPercent = false
      disableMidTurnCompaction = true
    }
  } else if (auto !== undefined) {
    if (!auto.enabled) {
      applicationInputBudgetTokens = false
      autoCompactionPercent = false
      disableMidTurnCompaction = true
    } else if (hardWindowLimit !== undefined) {
      applicationInputBudgetTokens = hardWindowLimit
      disableMidTurnCompaction = auto.midTurn === false
      if (auto.budgetTokens !== undefined && auto.budgetTokens < hardWindowLimit) {
        autoCompactionPercent = Math.max(
          1,
          Math.min(99, Math.floor((auto.budgetTokens / hardWindowLimit) * 100))
        )
      }
    } else if (auto.budgetTokens !== undefined) {
      applicationInputBudgetTokens = auto.budgetTokens
      disableMidTurnCompaction = auto.midTurn === false
    } else {
      applicationInputBudgetTokens = DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS
      disableMidTurnCompaction = auto.midTurn === false
    }
  } else if (enableObservations) {
    applicationInputBudgetTokens = DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS
    autoCompactionPercent = false
    disableMidTurnCompaction = true
  } else {
    applicationInputBudgetTokens = false
    autoCompactionPercent = false
    disableMidTurnCompaction = true
  }

  return {
    applicationInputBudgetTokens,
    autoCompactionPercent,
    disableMidTurnCompaction
  }
}

/**
 * Single ergonomic factory for headless, CLI, eval, and test agent sessions
 * backed 100% by the unified `AgentHost` + `CodingAgent` production runtime.
 *
 * Defaults to fail-closed `approval: 'deny-all'`. Compose with `minimalPreset` or
 * `workspacePreset`, or override individual options explicitly.
 */
function normalizeSessionCodeMode(
  option: AgentSessionOptions['codeMode'],
  toolProfile: ToolProfile
): WorkspaceCodeModeOptions | undefined {
  if (option === undefined) {
    return toolProfile === 'full' ? { loadout: 'hybrid' } : undefined
  }
  if (option === 'off' || option === 'hybrid' || option === 'code-only') {
    return { loadout: option }
  }
  return option
}

async function createAgentSession(options: AgentSessionOptions): Promise<AgentSession> {
  const cwd = options.cwd
  const toolProfile: ToolProfile = options.toolProfile ?? 'minimal'
  const codeModeOptions = normalizeSessionCodeMode(options.codeMode, toolProfile)
  const promptPreset: PromptPreset = options.promptPreset ?? 'minimal'
  const discoverGuidance = options.discoverGuidance ?? false
  const discoverSkills = options.discoverSkills ?? false
  const enableObservations = options.enableObservations ?? toolProfile === 'full'
  const cacheRetention: CacheRetention = options.cacheRetention ?? 'short'
  const approvalHandler = resolveApprovalHandler(options.approval ?? 'deny-all')

  const jsonlStore =
    options.jsonlStore ??
    (options.sessionFile
      ? await JsonlSessionStore.open(options.sessionFile, { cwd, id: options.sessionId })
      : undefined)

  const extensionRunner = await createExtensionRunner(options.extensions ?? [], {
    onError: options.onExtensionError,
    hookTimeoutMs: options.extensionHookTimeoutMs
  })

  const modelParameters = buildModelParameters(options.autoCompaction)
  const models = createSingleProviderModels(
    options.provider,
    options.modelId ?? 'default',
    modelParameters
  )

  const budgetConfig = resolveCompactionBudgetConfig(options, enableObservations)

  const subagentRunStore = options.subagents?.store ?? new InMemorySubagentRunStore()
  const subagentsOptions: SubagentWiringOptions | undefined =
    options.subagents !== undefined
      ? { ...options.subagents, store: subagentRunStore }
      : toolProfile === 'full'
        ? { store: subagentRunStore }
        : undefined

  // Compute initial tool name list so `getActiveTools()` is accurate before Turn 1 starts.
  const probeCustomTools: RegisteredAgentTool[] = [
    ...extensionRunner.getCustomTools(),
    ...(options.customTools ?? [])
  ]
  if (
    enableObservations &&
    cwd &&
    toolProfile !== 'full' &&
    !probeCustomTools.some((tool) => tool.definition.name === 'ReadToolResult')
  ) {
    probeCustomTools.push(registerTool(createReadToolResult(new TurnObservations())))
  }
  const probeRegistry =
    cwd || options.memories || probeCustomTools.length > 0
      ? createWorkspaceTools(cwd, {
          toolProfile,
          codeMode: codeModeOptions,
          includeTools: options.includeTools,
          excludeTools: options.excludeTools,
          customTools: probeCustomTools,
          observations: cwd && enableObservations ? new TurnObservations() : undefined,
          subagents:
            toolProfile === 'full' && subagentsOptions?.enabled !== false
              ? {
                  ...subagentsOptions,
                  provider: subagentsOptions?.provider ?? options.provider,
                  store: subagentRunStore
                }
              : undefined
        })
      : undefined
  const initialToolNames = probeRegistry
    ? probeRegistry.definitions.map((definition) => definition.name)
    : []

  const store = new InMemorySessionStore()
  const host = createAgentHost({
    store,
    models,
    getTitleOptions: () => ({ enabled: false, instructions: '' }),
    requestApproval: (request, signal) => approvalHandler(request, signal),
    telemetry: options.telemetry,
    getExtensionRunner: () => Promise.resolve(extensionRunner),
    toolProfile,
    codeMode: codeModeOptions,
    includeTools: options.includeTools,
    excludeTools: options.excludeTools,
    customTools: options.customTools,
    operations: options.operations,
    subagents: subagentsOptions,
    mcp: options.mcp,
    memories: options.memories,
    promptPreset,
    appendSystemPrompt: options.appendSystemPrompt,
    overrideSystemPrompt: options.systemPrompt,
    projectGuidance: options.projectGuidance,
    discoverGuidance,
    discoverSkills,
    userHome: options.userHome,
    enableObservations,
    runtimeMeter: options.runtimeMeter,
    cacheRetention,
    maxSteps: options.maxSteps,
    maxAttempts: options.maxAttempts,
    retryDelayMs: options.retryDelayMs,
    stepStallTimeoutMs: options.stepStallTimeoutMs,
    validateResponse: options.validateResponse,
    applicationInputBudgetTokens: budgetConfig.applicationInputBudgetTokens,
    getAutoCompactionPercent: () => budgetConfig.autoCompactionPercent,
    disableMidTurnCompaction: budgetConfig.disableMidTurnCompaction,
    maxSummaryChars: options.autoCompaction?.maxSummaryChars ?? options.maxSummaryChars,
    resolveCapabilitiesThinking: false
  })

  return host.openSession({
    sessionId: options.sessionId,
    cwd,
    projectId: options.projectId,
    tree: options.tree,
    jsonlStore,
    permissionMode: options.permissionMode,
    thinkingEffort: options.thinkingEffort ?? 'none',
    initialToolNames,
    onStepContextMeasurement: options.onStepContextMeasurement,
    ownsHost: true
  })
}

export { createAgentSession }
export type { AgentSessionOptions }
