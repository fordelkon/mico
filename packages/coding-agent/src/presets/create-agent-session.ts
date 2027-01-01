import type {
  ChatProvider,
  ChatProviderConfiguration,
  ChatProviderModelParameters
} from '@mico/ai-providers'
import {
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  resolveModelInputLimit,
  type ExecutionProfileSnapshot
} from '@mico/protocol'
import { createExtensionRunner } from '../extensions/runner'
import { JsonlSessionStore } from '../session/jsonl-session-store'
import { SessionTree } from '../session/session-tree'
import { registerTool } from '../tools/core/contract'
import { TurnObservations } from '../context/observations/projection-state'
import { createReadToolResult } from '../tools/context/read-tool-result'
import type { ToolApprovalOutcome, ToolApprovalRequest } from '../governance/authorization/types'
import { InMemorySubagentRunStore } from '../agents/orchestration/state/in-memory-run-store'
import type { SessionModels } from '../models/model-profile'
import { type AgentSession, openAgentSession } from '../runtime/agent-session'
import { CodingAgent } from '../runtime/coding-agent'
import { createWorkspaceTools } from '../runtime/tools/workspace-tools'
import { InMemorySessionStore } from '../session/memory-session-store'
import type {
  AgentSessionApprovalPolicy,
  AgentSessionAutoCompactionOptions,
  SessionOptions
} from './session-options'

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

function resolveCompactionBudgetConfig(
  {
    autoCompaction: auto,
    applicationInputBudgetTokens: explicitBudget
  }: NonNullable<SessionOptions['context']>,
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
    buildModelParameters(context.autoCompaction)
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
