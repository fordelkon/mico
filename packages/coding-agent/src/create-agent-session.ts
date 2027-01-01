import type { TelemetryContext } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderConfiguration,
  ChatProviderMessage,
  ThinkingSelection
} from '@mico/ai-providers'
import {
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  resolveModelInputLimit,
  type ApprovalMode,
  type CodeModeExecutionEvent,
  type CodeModeLoadout,
  type ContextMeasurement,
  type SandboxMode
} from '@mico/protocol'
import { InMemorySubagentRunStore } from './agents/orchestration/state/in-memory-run-store'
import { TurnObservations } from './context/observations/projection-state'
import { createExtensionRunner } from './extensions/runner'
import type { Extension, ExtensionErrorEvent } from './extensions/types'
import type { ToolApprovalOutcome, ToolApprovalRequest } from './governance/authorization/types'
import type { TurnMemory } from './knowledge/memory/reference'
import type { McpToolSource } from './ports/mcp'
import type { PromptPreset } from './context/prompt/system-prompt'
import { type AgentSession, openAgentSession } from './runtime/agent-session'
import { CodingAgent } from './runtime/coding-agent'
import type { SessionModels } from './runtime/session/model-profile'
import {
  createWorkspaceTools,
  type SubagentWiringOptions,
  type ToolProfile
} from './runtime/tools/workspace-tools'
import { JsonlSessionStore } from './session/jsonl-session-store'
import { InMemorySessionStore } from './session/memory-session-store'
import { SessionTree } from './session/session-tree'
import { createReadToolResult } from './tools/context/read-tool-result'
import { registerTool, type RegisteredAgentTool } from './tools/core/contract'
import type { WorkspaceOperations } from './tools/operations/types'

type AgentSessionApprovalPolicy =
  | 'auto-approve'
  | 'deny-all'
  | ((request: ToolApprovalRequest, signal: AbortSignal) => Promise<ToolApprovalOutcome>)

interface AgentSessionAutoCompactionOptions {
  enabled: boolean
  budgetTokens?: number
  contextWindow?: number
  reserveTokens?: number
  midTurn?: boolean
  maxSummaryChars?: number
}

interface ToolOptions {
  profile?: ToolProfile
  customTools?: readonly RegisteredAgentTool[]
  includeTools?: readonly string[]
  excludeTools?: readonly string[]
  operations?: WorkspaceOperations
  codeMode?: CodeModeLoadout
  onCodeModeEvent?: (event: CodeModeExecutionEvent) => void
  mcp?: McpToolSource
}

interface ContextOptions {
  promptPreset?: PromptPreset
  projectGuidance?: string
  appendSystemPrompt?: string
  systemPrompt?: string
  discoverGuidance?: boolean
  discoverSkills?: boolean
  userHome?: string
  enableObservations?: boolean
  memories?: TurnMemory
  cacheRetention?: CacheRetention
  runtimeMeter?: boolean
  applicationInputBudgetTokens?: number | false
  autoCompaction?: AgentSessionAutoCompactionOptions
  onStepContextMeasurement?: (measurement: ContextMeasurement, stepIndex: number) => void
}

interface SessionPolicy {
  /** Approval requests are declined unless the caller provides a handler or opts in. */
  approval?: AgentSessionApprovalPolicy
  approvalMode?: ApprovalMode
  sandboxMode?: SandboxMode
}

interface SessionLimits {
  maxSteps?: number
  maxAttempts?: number
  retryDelayMs?: number
  stepStallTimeoutMs?: number
  /** Active execution time, excluding approval waits. */
  maxDurationMs?: number
}

/** Configuration for one headless session. Only a provider and workspace selection are required. */
interface SessionOptions {
  provider: ChatProvider
  cwd: string | null
  projectId?: string | null
  sessionId?: string
  modelId?: string
  thinkingEffort?: ThinkingSelection
  tools?: ToolOptions
  policy?: SessionPolicy
  context?: ContextOptions
  /** Open a JSONL tree or seed in-memory history with a copy of trusted messages. */
  storage?: { sessionFile: string } | { messages: readonly ChatProviderMessage[] }
  limits?: SessionLimits
  subagents?: SubagentWiringOptions
  extensions?: readonly Extension[]
  onExtensionError?: (event: ExtensionErrorEvent) => void
  extensionHookTimeoutMs?: number
  telemetry?: TelemetryContext
  validateResponse?: (text: string) => string | null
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
  autoCompaction?: AgentSessionAutoCompactionOptions
): SessionModels {
  const providerKind = provider.provider
  const { contextWindow, reserveTokens } = autoCompaction ?? {}
  const connection = { baseUrl: 'http://in-process', modelId }
  let baseConfig: ChatProviderConfiguration
  if (providerKind === 'anthropic-compatible') {
    baseConfig = {
      ...connection,
      provider: providerKind,
      apiKey: '',
      maxTokens: reserveTokens ?? 4_096
    }
  } else if (providerKind === 'openai-responses' || providerKind === 'openai-compatible') {
    baseConfig = { ...connection, provider: providerKind, apiKey: '' }
  } else {
    baseConfig = { ...connection, provider: 'ollama' }
  }
  if (contextWindow !== undefined || reserveTokens !== undefined) {
    baseConfig.parameters = {}
    if (contextWindow !== undefined) baseConfig.parameters.contextWindow = contextWindow
    if (reserveTokens !== undefined) baseConfig.parameters.maxTokens = reserveTokens
  }

  const selection = {
    provider,
    configuration: baseConfig,
    modelEntryId: `in-process:${modelId}`
  }

  return {
    resolveForSession: () => selection,
    resolveForProfile: () => selection,
    getCapabilities: () => provider.getModelCapabilities(),
    getChatConfigurationForModelEntry: () => baseConfig,
    toProfile: (configuration, modelEntryId, thinkingEffort) => ({
      modelEntryId,
      providerId: configuration.provider,
      modelId: configuration.modelId,
      thinkingEffort,
      configurationDigest: `${configuration.provider}:${configuration.modelId}`
    })
  }
}

function resolveCompactionBudgetConfig(
  { autoCompaction: auto, applicationInputBudgetTokens: explicitBudget }: ContextOptions,
  enableObservations: boolean
) {
  const hardLimit =
    auto?.contextWindow === undefined
      ? undefined
      : resolveModelInputLimit(auto.contextWindow, auto.reserveTokens)
  const defaultBudget = auto?.enabled
    ? (hardLimit ?? auto.budgetTokens ?? DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS)
    : auto === undefined && enableObservations
      ? DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS
      : false
  const applicationInputBudgetTokens = explicitBudget ?? defaultBudget
  let autoCompactionPercent: number | false | undefined
  if (!auto?.enabled) {
    autoCompactionPercent = false
  } else if (
    applicationInputBudgetTokens !== false &&
    auto.budgetTokens !== undefined &&
    auto.budgetTokens < applicationInputBudgetTokens
  ) {
    autoCompactionPercent = Math.max(
      1,
      Math.min(99, Math.floor((auto.budgetTokens / applicationInputBudgetTokens) * 100))
    )
  }
  return {
    applicationInputBudgetTokens,
    autoCompactionPercent,
    disableMidTurnCompaction: !auto?.enabled || auto.midTurn === false
  }
}

/** Open a headless session with the same turn executor and policy checks as the desktop host. */
async function createAgentSession(options: SessionOptions): Promise<AgentSession> {
  const { cwd, policy = {}, storage, context = {} } = options
  const {
    profile: toolProfile = 'minimal',
    codeMode,
    onCodeModeEvent,
    ...toolOptions
  } = options.tools ?? {}
  const { maxDurationMs, ...limits } = options.limits ?? {}
  if (maxDurationMs !== undefined && (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1)) {
    throw new RangeError('maxDurationMs must be a positive safe integer.')
  }
  const enableObservations = context.enableObservations ?? toolProfile === 'full'
  const jsonlStore =
    storage && 'sessionFile' in storage
      ? await JsonlSessionStore.open(storage.sessionFile, { cwd, id: options.sessionId })
      : undefined
  let tree: SessionTree | undefined
  if (storage && 'messages' in storage) {
    tree = new SessionTree({ id: options.sessionId, cwd })
    for (const message of storage.messages) tree.appendMessage(message)
  }

  const extensionRunner = await createExtensionRunner(options.extensions ?? [], {
    onError: options.onExtensionError,
    hookTimeoutMs: options.extensionHookTimeoutMs
  })

  const models = createSingleProviderModels(
    options.provider,
    options.modelId ?? 'default',
    context.autoCompaction
  )
  const budgetConfig = resolveCompactionBudgetConfig(context, enableObservations)
  const subagentsOptions =
    options.subagents !== undefined || toolProfile === 'full'
      ? { ...options.subagents, store: options.subagents?.store ?? new InMemorySubagentRunStore() }
      : undefined
  const tools = {
    ...toolOptions,
    toolProfile,
    codeMode: { loadout: codeMode, onCodeModeEvent },
    subagents: subagentsOptions
  }

  // Only callers inspecting tools before admission need a preview registry.
  let preview: readonly string[] | undefined
  const initialToolNames = (): readonly string[] => {
    if (preview) return preview
    const customTools = [...extensionRunner.getCustomTools(), ...(tools.customTools ?? [])]
    const observations = cwd && enableObservations ? new TurnObservations() : undefined
    if (
      observations &&
      toolProfile !== 'full' &&
      !customTools.some((tool) => tool.definition.name === 'ReadToolResult')
    ) {
      customTools.push(registerTool(createReadToolResult(observations)))
    }
    const registry =
      cwd || context.memories || customTools.length > 0
        ? createWorkspaceTools(cwd, {
            ...tools,
            customTools,
            observations,
            subagents:
              toolProfile === 'full' && subagentsOptions?.enabled !== false
                ? { ...subagentsOptions, provider: subagentsOptions?.provider ?? options.provider }
                : undefined
          })
        : undefined
    preview = registry?.definitions.map((tool) => tool.name) ?? []
    return preview
  }

  const store = new InMemorySessionStore()
  const agent = new CodingAgent({
    runtime: store,
    models,
    getTitleOptions: () => ({ enabled: false, instructions: '' }),
    requestApproval: resolveApprovalHandler(policy.approval),
    resolveTurnPolicy:
      policy.sandboxMode !== undefined || maxDurationMs !== undefined
        ? () => ({ sandboxModeOverride: policy.sandboxMode, maxDurationMs })
        : undefined,
    telemetry: options.telemetry,
    getExtensionRunner: () => Promise.resolve(extensionRunner),
    ...tools,
    ...limits,
    promptPreset: context.promptPreset ?? 'minimal',
    projectGuidance: context.projectGuidance,
    appendSystemPrompt: context.appendSystemPrompt,
    overrideSystemPrompt: context.systemPrompt,
    discoverGuidance: context.discoverGuidance ?? false,
    discoverSkills: context.discoverSkills ?? false,
    userHome: context.userHome,
    enableObservations,
    memories: context.memories,
    cacheRetention: context.cacheRetention ?? 'short',
    runtimeMeter: context.runtimeMeter,
    validateResponse: options.validateResponse,
    applicationInputBudgetTokens: budgetConfig.applicationInputBudgetTokens,
    getAutoCompactionPercent: () => budgetConfig.autoCompactionPercent,
    disableMidTurnCompaction: budgetConfig.disableMidTurnCompaction,
    maxSummaryChars: context.autoCompaction?.maxSummaryChars,
    resolveCapabilitiesThinking: false
  })

  return openAgentSession({
    agent,
    store,
    sessionId: options.sessionId,
    cwd,
    projectId: options.projectId,
    tree,
    jsonlStore,
    approvalMode: policy.approvalMode,
    thinkingEffort: options.thinkingEffort ?? 'none',
    initialToolNames,
    onStepContextMeasurement: context.onStepContextMeasurement
  })
}

export { createAgentSession }
export type { AgentSessionApprovalPolicy, AgentSessionAutoCompactionOptions, SessionOptions }
