import type { CacheRetention, ChatProviderMessage } from '@mico/ai-providers'
import type { ChatMessage, ChatSkillInvocationPart, MemoryQueryOptions } from '@mico/protocol'
import type { SubagentForkContext } from '../../agents/orchestration/types'
import { TurnObservations } from '../../context/observations/projection-state'
import { estimateTurnInput } from '../../context/pipeline/prepare-turn-input'
import type { PromptPreset, SystemPromptCodeModeContext } from '../../context/prompt/system-prompt'
import { captureMemoryReference, type TurnMemoryBinding } from '../step/memory-reference'
import type { McpTool } from '../../ports/mcp'
import type { TurnRunHandle } from '../../ports/session-store'
import { FileActivity } from '../../workspace/file-activity'
import {
  prepareWorkspaceSources,
  type WorkspaceDiscovery,
  type WorkspaceSources
} from '../step/workspace-sources'
import { SkillInvocationError } from '../errors'
import { createPlanFenceGate } from '../guards/plan-fence-gate'
import {
  createSessionTaintSync,
  declassifyTurnBoundaryTaint,
  hydrateSessionTaint
} from '../guards/taint-trifecta'
import { createPreparedTurnContext } from '../step/preparer'
import {
  assembleRingContext,
  classifyTaskPhase,
  currentSessionConstraints,
  prepareRing1Prefix,
  textMessage,
  type TurnRings
} from '../step/ring-assembly'
import type { CapturedTurnContext, TurnCaptureSource, TurnContextOptions } from '../step/types'
import { createSaveSkillTracker } from '../tools/save-skill-tracker'
import { buildTurnToolRegistry } from '../tools/tool-wiring'
import {
  resolveEffectiveCodeModeLoadout,
  type WorkspaceToolOptions
} from '../tools/workspace-tools'

async function loadSkillContext(
  workspace: WorkspaceSources | WorkspaceDiscovery | undefined,
  invocation: ChatSkillInvocationPart | undefined,
  accepted: TurnCaptureSource['contextMessages']
): Promise<NonNullable<TurnRunHandle['contextMessages']>> {
  if (!invocation) return []
  if (!workspace || !('loadInvokedSkill' in workspace)) {
    throw new SkillInvocationError(
      'Cannot invoke this skill without a project workspace. Open a project and select the skill again.'
    )
  }
  // Retry uses the accepted body in replay, even if the source file has changed.
  if (accepted !== undefined) return []
  const { skillId, name, arguments: args } = invocation.data
  try {
    const body = await workspace.loadInvokedSkill(skillId, name)
    return [
      textMessage(
        'user',
        `The user explicitly invoked this skill. Its complete instructions are already loaded; do not call LoadSkill again. Apply them within the user request and their scope.\nSkill arguments: ${args}\n\n${body}`
      )
    ]
  } catch (error) {
    throw new SkillInvocationError(
      error instanceof Error
        ? error.message
        : 'Cannot load the selected skill. Refresh the skill catalog and try again.'
    )
  }
}

/** Captures ephemeral sources before acceptance; projection can be rebuilt after compaction. */
async function captureTurnContext(
  userMessage: ChatMessage,
  { cwd, projectId, contextMessages: accepted }: TurnCaptureSource,
  options: TurnContextOptions,
  signal: AbortSignal
): Promise<CapturedTurnContext> {
  const invocation = userMessage.parts.find((part) => part.type === 'data-skill-invocation')
  const {
    memories,
    mcp,
    applicationInputBudgetTokens,
    discoverGuidance,
    discoverSkills,
    projectGuidance,
    userHome,
    enableObservations,
    getProjectReferences,
    skillPreferences,
    runtimeMeter,
    maxDurationMs,
    extensions,
    promptPreset,
    appendSystemPrompt,
    overrideSystemPrompt,
    cacheRetention,
    wireProtocol,
    getCompactionDecision,
    sessionId,
    sessionState,
    codeModeStore,
    codeModeReplay,
    observationBackingStore,
    readSessionTaint,
    recordSessionTaint,
    listConstraints,
    listContextFolds,
    recordContextFold,
    onlyBuiltInTools,
    ...toolOptions
  } = options

  hydrateSessionTaint(sessionState, readSessionTaint)
  // Preview can be discarded. Only admission establishes a human turn identity.
  let turnId: string | undefined
  const syncSessionTaint = createSessionTaintSync(sessionState, recordSessionTaint)
  const preferences = cwd ? skillPreferences?.() : undefined
  const unrestricted = onlyBuiltInTools === undefined
  const automaticSkills = unrestricted && discoverSkills !== false && !preferences?.manualOnly
  const workspace =
    cwd !== null || projectGuidance !== undefined
      ? await prepareWorkspaceSources(cwd, {
          discoverGuidance,
          discoverSkills,
          projectGuidance,
          userHome,
          skillPreferences: preferences
        })
      : undefined
  signal.throwIfAborted()
  const observations =
    cwd && enableObservations !== false
      ? (sessionState.observations ??= new TurnObservations(observationBackingStore))
      : undefined
  const effectiveCacheRetention: CacheRetention = cacheRetention ?? 'short'
  const userRequestText = userMessage.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
  let sourceEvent: TurnRunHandle['getSourceEventSeq']
  const memoryBinding: TurnMemoryBinding = {
    projectId,
    sourceText: userRequestText,
    getSourceEventSeq: () => sourceEvent?.(),
    getTaintLevel: () => (sessionState.untrustedExternalIngested ? 'untrusted_context' : 'clean')
  }
  if (cwd) memoryBinding.cwd = cwd
  if (sessionId) memoryBinding.sessionId = sessionId
  if (sessionState.untrustedExternalIngested) memoryBinding.taintLevel = 'untrusted_context'
  const memory = memories?.openContext(memoryBinding)
  let mcpTools: WorkspaceToolOptions['mcpTools']
  let catalogFailed = false
  if (cwd && projectId && mcp && unrestricted) {
    try {
      mcpTools = await mcp.snapshot()
    } catch {
      catalogFailed = true
    }
    signal.throwIfAborted()
  }
  const mcpToolIndex = new Map<string, McpTool>(
    (mcpTools ?? []).map((tool) => [`${tool.serverId}:${tool.name}`, tool] as const)
  )
  const saveSkillTracker = createSaveSkillTracker(
    unrestricted,
    preferences,
    toolOptions,
    sessionState
  )
  let latestForkContext: SubagentForkContext | undefined
  let latestFoldHistory: readonly ChatProviderMessage[] = []
  const planFence = createPlanFenceGate({
    cwd,
    sessionState,
    memory,
    readTaskProgress: toolOptions.readTaskProgress,
    mcpToolIndex
  })
  const activity = new FileActivity(
    discoverGuidance !== false,
    sessionState.loadedScopedGuidanceKeys
  )
  if (sessionState.activeFolds.length === 0 && listContextFolds) {
    for (const stored of listContextFolds()) {
      // Mid-turn compaction mirrors store 24-hex CAS observation handles in
      // `retainedHandles` rather than `FoldContext` `coveredToolCallIds`.
      if (stored.summary.startsWith('[mid-turn-compaction]')) continue
      const spanMatch = /^\[([^\]]+)\]\s+([\s\S]+)$/.exec(stored.summary)
      sessionState.activeFolds.push({
        spanKey: spanMatch?.[1] ?? stored.id,
        gist: spanMatch?.[2] ?? stored.summary,
        coveredToolCallIds: stored.retainedHandles
      })
    }
  }
  const persistedConstraints = currentSessionConstraints(listConstraints?.() ?? [])
  const {
    registry,
    coordinator,
    noticePolicyKey,
    foldContextAvailable,
    codeModeAgentTools,
    codeModePromptSummary,
    subagentCapabilities
  } = buildTurnToolRegistry({
    session: {
      sessionId,
      sessionState,
      getTurnId: () => turnId,
      effectiveCacheRetention
    },
    workspace: {
      cwd,
      projectId,
      sources: workspace,
      automaticSkills,
      invocation,
      enableObservations,
      observations,
      memory,
      mcpTools,
      mcpToolIndex
    },
    tools: {
      onlyBuiltInTools,
      extensions,
      toolOptions,
      codeModeStore,
      codeModeReplay
    },
    guards: {
      saveSkillTracker,
      planFence,
      activity,
      syncSessionTaint
    },
    callbacks: {
      recordContextFold,
      getLatestFoldHistory: () => latestFoldHistory,
      getForkContext: () => latestForkContext
    }
  })

  const taskPhase = classifyTaskPhase(userRequestText)
  const memoryQueryOptions: MemoryQueryOptions = { taskPhase }
  if (cwd) memoryQueryOptions.cwd = cwd
  const memoryReference = await captureMemoryReference(memory, userMessage, memoryQueryOptions)
  const contextMessages = await loadSkillContext(workspace, invocation, accepted)
  signal.throwIfAborted()
  const toolContext = registry && {
    observations,
    definitions: registry.definitions,
    historyBudgets: registry.historyBudgets
  }
  const effectivePreset: PromptPreset = promptPreset ?? 'standard'
  const effectiveCodeModeLoadout = resolveEffectiveCodeModeLoadout(
    toolOptions.toolProfile ?? 'full',
    cwd,
    toolOptions.codeMode
  )
  const codeModePromptContext: SystemPromptCodeModeContext = {
    hasMcp: Boolean(mcpTools?.length),
    hasAgents: codeModeAgentTools.length > 0,
    codeModeAgentTools,
    delegationMode: toolOptions.subagents?.delegationMode,
    managedDelegation: toolOptions.subagents?.managedDelegation,
    coordination: subagentCapabilities.coordination,
    foregroundOnly: toolOptions.subagents?.foregroundOnly,
    workerLimit: toolOptions.subagents?.turnLimits?.maxTasks,
    parentReadOnly:
      (toolOptions.sandboxMode ?? toolOptions.sandboxPosture?.mode) === 'read-only' ||
      toolOptions.approvalMode === 'plan',
    writableWorkers: subagentCapabilities.writableWorkers,
    workerRoles: toolOptions.subagents?.replaceBuiltInProfiles
      ? toolOptions.subagents.profiles?.map((role) => role.id)
      : undefined,
    loadout: effectiveCodeModeLoadout,
    promptSummary: codeModePromptSummary?.promptBlock
  }
  const ring1 = prepareRing1Prefix({
    cwd,
    projectId,
    workspace,
    automaticSkills,
    preferences,
    hasInvocation: Boolean(invocation),
    canLoadSkill: Boolean(registry?.definitions.some(({ name }) => name === 'LoadSkill')),
    userRequestText,
    mcpTools,
    getProjectReferences,
    persistedConstraints,
    effectivePreset,
    toolPromptDescriptors: registry?.toolPromptDescriptors ?? [],
    codeMode: codeModePromptContext,
    appendSystemPrompt,
    overrideSystemPrompt
  })

  const rings: TurnRings = {
    ring1,
    effectivePreset,
    persistedConstraintCount: persistedConstraints.length,
    latchedScopedGuidance: sessionState.latchedScopedGuidance
  }
  const withAcceptedContext = (replay: ChatProviderMessage[]): ChatProviderMessage[] =>
    contextMessages.length ? [...replay, ...contextMessages] : replay

  return {
    estimate: (replay, thinkingEffort) => {
      const full = withAcceptedContext(replay)
      const dynamic = memoryReference.preview(full)
      return estimateTurnInput({
        prepareMessages: (messages) =>
          assembleRingContext(rings, {
            history: messages,
            boundary: full.length,
            dynamicExtras: dynamic
          }).builder.getMessages(),
        toolContext,
        signal,
        history: full,
        thinkingEffort
      }).estimatedInputTokens
    },
    accept: (acceptedHandle) => {
      sourceEvent = acceptedHandle.getSourceEventSeq
      signal.throwIfAborted()
      turnId = acceptedHandle.turnId
      declassifyTurnBoundaryTaint(sessionState, turnId)
      if (acceptedHandle.contextMessages === undefined) {
        acceptedHandle.recordContext(contextMessages)
      }
      return createPreparedTurnContext(
        {
          session: {
            signal,
            sessionId,
            sessionState,
            effectiveCacheRetention,
            wireProtocol
          },
          rings,
          turn: {
            userRequestText,
            contextMessages,
            automaticSkills,
            hasInvocation: Boolean(invocation),
            taskPhase,
            catalogFailed,
            mcpToolCount: mcpTools?.length ?? 0
          },
          tools: {
            registry,
            coordinator,
            noticePolicyKey,
            toolContext,
            foldContextAvailable,
            extensions
          },
          workspace: {
            sources: workspace,
            observations,
            memory,
            attemptMemory: memoryReference.forAttempt(),
            activity,
            planFence
          },
          budget: {
            runtimeMeter,
            maxDurationMs,
            applicationInputBudgetTokens,
            getCompactionDecision
          },
          callbacks: {
            setLatestFoldHistory: (history) => {
              latestFoldHistory = history
            },
            setLatestForkContext: (context) => {
              latestForkContext = context
            }
          }
        },
        acceptedHandle
      )
    }
  }
}

export { captureTurnContext }
