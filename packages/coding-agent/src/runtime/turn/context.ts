import type { CacheRetention, ChatProviderMessage } from '@mico/ai-providers'
import type { ChatMessage, ChatSkillInvocationPart } from '@mico/protocol'
import type { SubagentForkContext } from '../../agents/orchestration'
import type { ClassifyHistoryEntryOptions, ContextBuilder } from '../../context/context-builder'
import { TurnObservations } from '../../context/observations'
import { type ActiveContextFold, prepareTurnInput } from '../../context/provider-input'
import { captureMemoryReference, type TurnMemoryBinding } from '../../memory/reference'
import type { MemoryQueryOptions } from '../../memory/schema'
import type { TurnRunHandle } from '../../ports'
import type { PromptPreset, SystemPromptCodeModeContext } from '../../prompt/system-prompt'
import type { McpTool } from '../../tools/mcp-tools'
import { FileActivity } from '../../workspace/file-activity'
import {
  prepareWorkspaceSources,
  type WorkspaceDiscovery,
  type WorkspaceSources
} from '../../workspace/sources'
import type { LatchedScopedGuidance } from '../session-runtime'
import {
  hasWritableSubagentProfile,
  resolveEffectiveCodeModeLoadout,
  type WorkspaceToolOptions
} from '../workspace-tools'
import { SkillInvocationError } from './failure'
import { createPlanFenceGate } from './plan-fence-gate'
import {
  assembleRingContext,
  classifyTaskPhase,
  currentSessionConstraints,
  prepareRing1Prefix,
  textMessage
} from './ring-assembly'
import { createSaveSkillTracker } from './save-skill-tracker'
import { createPreparedTurnContext } from './step-preparer'
import {
  createSessionTaintSync,
  declassifyTurnBoundaryTaint,
  hydrateSessionTaint
} from './taint-trifecta'
import { buildTurnToolRegistry } from './tool-wiring'
import type {
  CapturedTurnContext,
  StepPrepareDiagnostics,
  TurnContextOptions,
  TurnContextSource
} from './turn-types'

function collectTailToolCallIds(messages: readonly ChatProviderMessage[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.type === 'tool-call') ids.add(part.toolCallId)
      }
    } else if (message.role === 'tool') {
      for (const part of message.parts) ids.add(part.toolCallId)
    }
  }
  return ids
}

function messageHasToolCallId(message: ChatProviderMessage, ids: ReadonlySet<string>): boolean {
  if (message.role === 'assistant') {
    return message.parts.some((part) => part.type === 'tool-call' && ids.has(part.toolCallId))
  }
  if (message.role === 'tool') {
    return message.parts.some((part) => ids.has(part.toolCallId))
  }
  return false
}

/**
 * Recomputes the workspace-guidance splice boundary after extension hooks transform
 * conversation messages, ensuring guidance never lands after current-turn tool exchanges.
 */
function resolveTransformedBoundary(
  originalHistory: readonly ChatProviderMessage[],
  baseBoundary: number,
  transformedHistory: readonly ChatProviderMessage[]
): number {
  const clampedBase = Math.max(0, Math.min(baseBoundary, originalHistory.length))
  const tail = originalHistory.slice(clampedBase)
  if (tail.length === 0) return transformedHistory.length

  const tailRefs = new Set(tail)
  const refIndex = transformedHistory.findIndex((message) => tailRefs.has(message))
  if (refIndex !== -1) return refIndex

  const tailToolCallIds = collectTailToolCallIds(tail)
  if (tailToolCallIds.size > 0) {
    const idIndex = transformedHistory.findIndex((message) =>
      messageHasToolCallId(message, tailToolCallIds)
    )
    if (idIndex !== -1) return idIndex
  }

  const firstTailSerialized = JSON.stringify(tail[0])
  const contentIndex = transformedHistory.findIndex(
    (message) => JSON.stringify(message) === firstTailSerialized
  )
  if (contentIndex !== -1) return contentIndex

  let trailingStart = transformedHistory.length
  while (
    trailingStart > 0 &&
    (transformedHistory[trailingStart - 1].role === 'tool' ||
      transformedHistory[trailingStart - 1].role === 'assistant')
  ) {
    trailingStart -= 1
  }
  return trailingStart
}

async function loadSkillContext(
  workspace: WorkspaceSources | WorkspaceDiscovery | undefined,
  invocation: ChatSkillInvocationPart | undefined,
  accepted: TurnContextSource['contextMessages']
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
  { cwd, projectId, contextMessages: accepted }: TurnContextSource,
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
    turnId,
    sessionState,
    subagentRunStore,
    subagentEventSink,
    codeModeStore,
    codeModeReplay,
    onCodeModeEvent,
    observationBackingStore,
    readSessionTaint,
    recordSessionTaint,
    declassifySessionTaint: _declassifySessionTaint,
    listConstraints,
    listContextFolds,
    recordContextFold,
    onlyBuiltInTools,
    includeTools,
    customTools,
    ...toolOptions
  } = options

  hydrateSessionTaint(sessionState, readSessionTaint)
  declassifyTurnBoundaryTaint(sessionState, turnId)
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
      ? sessionState
        ? (sessionState.observations ??= new TurnObservations(observationBackingStore))
        : new TurnObservations(observationBackingStore)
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
    getSourceEventSeq: () => sourceEvent?.()
  }
  if (cwd) memoryBinding.cwd = cwd
  if (sessionId) memoryBinding.sessionId = sessionId
  if (sessionState) {
    if (sessionState.untrustedExternalIngested) memoryBinding.taintLevel = 'untrusted_context'
    memoryBinding.getTaintLevel = () =>
      sessionState.untrustedExternalIngested ? 'untrusted_context' : 'clean'
  }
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
    sessionState?.loadedScopedGuidanceKeys
  )
  const latchedScopedGuidance: LatchedScopedGuidance[] = sessionState?.latchedScopedGuidance ?? []
  const surfacedMemoryHintPaths = sessionState?.surfacedMemoryHintPaths ?? new Set<string>()
  const activeFolds: ActiveContextFold[] = sessionState?.activeFolds ?? []
  if (activeFolds.length === 0 && listContextFolds) {
    for (const stored of listContextFolds()) {
      const spanMatch = /^\[([^\]]+)\]\s+([\s\S]+)$/.exec(stored.summary)
      activeFolds.push({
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
    getStepsSinceLastVerify,
    mutatedCodeModeCallIds,
    codeModeAgentTools,
    codeModePromptSummary
  } = buildTurnToolRegistry({
    cwd,
    projectId,
    sessionId,
    turnId,
    sessionState,
    subagentRunStore,
    subagentEventSink,
    codeModeStore,
    codeModeReplay,
    onCodeModeEvent,
    workspace,
    automaticSkills,
    invocation,
    unrestricted,
    onlyBuiltInTools,
    includeTools,
    customTools,
    extensions,
    enableObservations,
    observations,
    memory,
    mcpTools,
    mcpToolIndex,
    effectiveCacheRetention,
    toolOptions,
    saveSkillTracker,
    planFence,
    activity,
    activeFolds,
    surfacedMemoryHintPaths,
    syncSessionTaint,
    recordContextFold,
    getLatestFoldHistory: () => latestFoldHistory,
    getForkContext: () => latestForkContext
  })

  const taskPhase = classifyTaskPhase(userRequestText, activity.unverifiedCount > 0)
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
  const extensionPromptSections = extensions?.getPromptSections() ?? []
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
    foregroundOnly: toolOptions.subagents?.foregroundOnly,
    workerLimit: toolOptions.subagents?.turnLimits?.maxTasks,
    parentReadOnly: toolOptions.sandboxMode === 'read-only' || toolOptions.approvalMode === 'plan',
    writableWorkers:
      toolOptions.approvalMode !== 'plan' &&
      hasWritableSubagentProfile(
        toolOptions.subagents,
        toolOptions.delegateTask,
        toolOptions.sandboxMode
      ),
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
    extensionPromptSections,
    appendSystemPrompt,
    overrideSystemPrompt
  })

  const assembleContext = (
    history: readonly ChatProviderMessage[],
    boundary = history.length,
    staticExtras: readonly ChatProviderMessage[] = [],
    dynamicExtras: readonly ChatProviderMessage[] = [],
    mapHistoryIndex?: (originalIndex: number) => number,
    classifyOptions?: ClassifyHistoryEntryOptions,
    tailNotices: readonly LatchedScopedGuidance[] = []
  ): ContextBuilder =>
    assembleRingContext({
      ring1,
      effectivePreset,
      extensionSectionCount: extensionPromptSections.length,
      persistedConstraintCount: persistedConstraints.length,
      latchedScopedGuidance,
      history,
      boundary,
      staticExtras,
      dynamicExtras,
      mapHistoryIndex,
      classifyOptions,
      tailNotices
    })
  const prepareMessages = (
    history: readonly ChatProviderMessage[],
    boundary = history.length,
    staticExtras: readonly ChatProviderMessage[] = [],
    dynamicExtras: readonly ChatProviderMessage[] = [],
    mapHistoryIndex?: (originalIndex: number) => number
  ): ChatProviderMessage[] =>
    assembleContext(history, boundary, staticExtras, dynamicExtras, mapHistoryIndex).getMessages()
  const withAcceptedContext = (replay: ChatProviderMessage[]): ChatProviderMessage[] =>
    contextMessages.length ? [...replay, ...contextMessages] : replay

  return {
    estimate: (replay, thinkingEffort) => {
      const full = withAcceptedContext(replay)
      const dynamic = memoryReference.preview(full)
      return prepareTurnInput({
        prepareMessages: (messages, mapHistoryIndex) =>
          prepareMessages(messages, full.length, [], dynamic, mapHistoryIndex),
        toolContext: toolContext && {
          ...toolContext,
          observations: cwd ? new TurnObservations() : undefined
        },
        signal,
        history: full,
        thinkingEffort
      }).measurement.estimatedInputTokens
    },
    accept: (acceptedHandle) => {
      sourceEvent = acceptedHandle.getSourceEventSeq
      signal.throwIfAborted()
      if (acceptedHandle.contextMessages === undefined) {
        acceptedHandle.recordContext(contextMessages)
      }
      return createPreparedTurnContext(
        {
          signal,
          sessionId,
          sessionState,
          registry,
          coordinator,
          noticePolicyKey,
          observations,
          workspace,
          memory,
          automaticSkills,
          hasInvocation: Boolean(invocation),
          userRequestText,
          contextMessages,
          effectiveCacheRetention,
          effectivePreset,
          wireProtocol,
          runtimeMeter,
          maxDurationMs,
          applicationInputBudgetTokens,
          extensions,
          mcpToolCount: mcpTools?.length ?? 0,
          catalogFailed,
          persistedConstraintCount: persistedConstraints.length,
          taskPhase,
          foldContextAvailable,
          mutatedCodeModeCallIds,
          getStepsSinceLastVerify,
          getCompactionDecision,
          activity,
          planFence,
          ring1,
          activeFolds,
          latchedScopedGuidance,
          pinnedMemory: memoryReference.forAttempt(),
          toolContext,
          assembleContext,
          prepareMessages,
          setLatestFoldHistory: (history) => {
            latestFoldHistory = history
          },
          setLatestForkContext: (context) => {
            latestForkContext = context
          }
        },
        acceptedHandle
      )
    }
  }
}

export type { CapturedTurnContext, StepPrepareDiagnostics, TurnContextOptions }
export { captureTurnContext, resolveTransformedBoundary }
