import type { TelemetryContext, TelemetrySink } from '@mico/agent-core'
import type { CacheRetention } from '@mico/ai-providers'
import {
  type CodeModeExecutionEvent,
  type ContextProjectionCompactionDecision,
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  type SubagentStreamEvent,
  type ToolPermissionData,
  type TurnStartRequest
} from '@mico/protocol'
import type { ExtensionRunner } from '../../extensions/runner'
import type { PromptPreset } from '../../prompt/system-prompt'
import type { RegisteredAgentTool } from '../../tools/contract'
import type { WorkspaceOperations } from '../../tools/operations/types'
import type { ToolApprovalOutcome, ToolApprovalRequest } from '../../governance/policy/types'
import type { TurnMemory } from '../../memory/reference'
import type { McpToolSource } from '../../ports/mcp'
import type { StoredSessionTaintUpdate, TurnAdmissionStore } from '../../ports'
import type { TurnLoopDefaults } from './loop-settings'
import { resolveTurnPolicyConfig, type ResolvedTurnPolicy, type TurnPolicy } from './policy'
import type { ToolProfile } from '../workspace-tools'
import {
  modelInputBudget,
  resolveEffectiveThinkingEffort,
  type SessionModelProfile
} from '../../models/model-profile'
import { captureTurnContext } from './turn-capture'
import type { ActiveTurn } from './settlement'
import type { CapturedTurnContext, TurnContextOptions } from './turn-types'
import type { SessionTurnState } from '../session-runtime'
import type { SessionCompactor } from '../compaction/compactor'
import {
  compactPendingContext,
  validateApplicationInputBudget,
  type PendingContextOptions
} from '../compaction/automatic'

/** Read-only setup may use a host lookup without cancellation support.
 * Never detach journal writes, tool executions or compaction this way. */
async function waitForSetup<T>(signal: AbortSignal, pending: Promise<T>): Promise<T> {
  const cancelled = Promise.withResolvers<never>()
  const abort = (): void => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await Promise.race([pending, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

type RequestApproval = (
  request: ToolApprovalRequest & {
    ownerId: string
    sessionId: string
    requestId: string
    runId?: string
  },
  signal: AbortSignal,
  emit: (data: ToolPermissionData) => void
) => Promise<ToolApprovalOutcome>

interface TurnTelemetrySinkInput {
  readonly sessionId: string
  readonly requestId: string
  readonly getRunId: () => string | undefined
  readonly providerId: string
  readonly modelId: string
}

type SessionScopedRuntimePorts = Pick<
  TurnContextOptions,
  | 'approvalGrants'
  | 'observationBackingStore'
  | 'codeModeStore'
  | 'codeModeReplay'
  | 'readSessionTaint'
  | 'recordSessionTaint'
  | 'onAuthorizationDecision'
  | 'taskGraphStore'
  | 'listConstraints'
  | 'listContextFolds'
  | 'recordContextFold'
  | 'readTaskProgress'
>

function bindSessionRuntimePorts(
  runtime: TurnAdmissionStore,
  sessionId: string,
  getActiveRunId: () => string | undefined
): SessionScopedRuntimePorts {
  const readSessionTaint = runtime.readSessionTaint
    ? () => runtime.readSessionTaint?.(sessionId) ?? null
    : undefined
  const recordSessionTaint = runtime.recordSessionTaint
    ? (update: StoredSessionTaintUpdate) => runtime.recordSessionTaint?.(sessionId, update)
    : undefined
  const onAuthorizationDecision = runtime.recordAuthorizationDecision
    ? (record: Parameters<NonNullable<TurnContextOptions['onAuthorizationDecision']>>[0]) => {
        try {
          runtime.recordAuthorizationDecision?.({
            ...record,
            sessionId,
            runId: getActiveRunId() ?? null
          })
        } catch {
          // Audit ledger failures must not destabilize active tool settlement.
        }
      }
    : undefined
  const listConstraints = runtime.listConstraints
    ? () => runtime.listConstraints?.(sessionId) ?? []
    : undefined
  const listContextFolds = runtime.listContextFolds
    ? () => runtime.listContextFolds?.(sessionId) ?? []
    : undefined
  const recordContextFold = runtime.recordContextFold
    ? (fold: {
        spanKey: string
        gist: string
        coveredToolCallIds?: readonly string[]
        estimatedTokensSaved?: number
      }) => {
        const range = runtime.resolveFoldSequenceRange
          ? runtime.resolveFoldSequenceRange(sessionId, fold.coveredToolCallIds)
          : (() => {
              const seq = Math.max(1, runtime.getLatestCheckpointCoverage(sessionId))
              return { startSequence: seq, endSequence: seq }
            })()
        if (!range) return
        runtime.recordContextFold?.({
          sessionId,
          startSequence: range.startSequence,
          endSequence: range.endSequence,
          summary: `[${fold.spanKey}] ${fold.gist}`,
          retainedHandles: fold.coveredToolCallIds,
          estimatedSavedTokens: fold.estimatedTokensSaved
        })
      }
    : undefined

  return {
    approvalGrants: runtime.approvalGrants,
    observationBackingStore: runtime.getObservationBackingStore?.(sessionId),
    codeModeStore: runtime.getCodeModeStore?.(sessionId) ?? runtime.codeModeStore,
    codeModeReplay:
      runtime.getCodeModeReplayStore?.(sessionId, {
        getRunId: () => getActiveRunId() ?? null
      }) ?? runtime.codeModeReplay,
    readSessionTaint,
    recordSessionTaint,
    onAuthorizationDecision,
    taskGraphStore: runtime.getTaskGraphStore?.(sessionId),
    listConstraints,
    listContextFolds,
    recordContextFold,
    readTaskProgress: runtime.readTaskProgress?.bind(runtime, sessionId)
  }
}

type TurnAdmissionOptions = TurnLoopDefaults & {
  resolveTurnPolicy?: (projectId: string | null, sessionId?: string) => TurnPolicy
  getProjectReferences?: TurnContextOptions['getProjectReferences']
  skillPreferences?: TurnContextOptions['skillPreferences']
  requestApproval: RequestApproval
  createTelemetrySink?: (input: TurnTelemetrySinkInput) => TelemetrySink | undefined
  /** Optional fixed telemetry context (traceId + sink) forwarded directly to turns and compaction. */
  telemetry?: TelemetryContext
  profiles: SessionModelProfile
  runtime: TurnAdmissionStore
  compactor?: Pick<SessionCompactor, 'compact'> &
    Partial<Pick<SessionCompactor, 'isAutoCompactionCircuitOpen' | 'compactMidTurn'>>
  applicationInputBudgetTokens?: number | false
  /** A percentage triggers earlier summaries. False keeps the input cap and manual summaries. */
  getAutoCompactionPercent?: () => number | false | undefined
  memories?: TurnMemory
  mcp?: McpToolSource
  customTools?: readonly RegisteredAgentTool[]
  toolProfile?: ToolProfile
  includeTools?: readonly string[]
  excludeTools?: readonly string[]
  codeMode?: TurnContextOptions['codeMode']
  subagents?: TurnContextOptions['subagents']
  onSubagentEvent?: (sessionId: string, event: SubagentStreamEvent) => void
  onCodeModeEvent?: (sessionId: string, event: CodeModeExecutionEvent) => void
  operations?: WorkspaceOperations
  promptPreset?: PromptPreset
  appendSystemPrompt?: string
  overrideSystemPrompt?: string
  projectGuidance?: string
  discoverGuidance?: boolean
  discoverSkills?: boolean
  userHome?: string
  enableObservations?: boolean
  runtimeMeter?: boolean
  cacheRetention?: CacheRetention
  /** When false, preserves explicit requested thinkingEffort even when provider capabilities are null. */
  resolveCapabilitiesThinking?: boolean
  getSessionState: (sessionId: string) => SessionTurnState
}

interface AdmissionRequest {
  request: TurnStartRequest
  turn: ActiveTurn
  extensionRunner?: ExtensionRunner
  validateResponse?: (text: string) => string | null
  assertCanAccept: () => void
}

function createTurnAdmission({
  runtime,
  profiles,
  requestApproval,
  createTelemetrySink,
  telemetry: fixedTelemetry,
  compactor,
  getAutoCompactionPercent,
  getSessionState,
  resolveTurnPolicy,
  onSubagentEvent,
  onCodeModeEvent,
  maxSteps,
  maxAttempts,
  retryDelayMs,
  stepStallTimeoutMs,
  validateResponse: defaultValidateResponse,
  disableMidTurnCompaction,
  resolveCapabilitiesThinking,
  applicationInputBudgetTokens: budget,
  ...contextOptions
}: TurnAdmissionOptions) {
  const loopDefaults: TurnLoopDefaults = {
    maxSteps,
    maxAttempts,
    retryDelayMs,
    stepStallTimeoutMs,
    validateResponse: defaultValidateResponse,
    disableMidTurnCompaction
  }
  // Standalone executors without a compactor only enforce explicitly supplied budgets.
  const defaultBudget = validateApplicationInputBudget(
    budget ?? (compactor ? DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS : false)
  )
  return async function accept({
    request,
    turn,
    extensionRunner,
    validateResponse,
    assertCanAccept
  }: AdmissionRequest) {
    const {
      ownerId,
      emit,
      controller: { signal }
    } = turn
    assertCanAccept()
    const { source } = request
    const isRetry = source?.kind === 'retry'
    const preview = isRetry ? undefined : runtime.previewTurn(request)
    const retryProfile = isRetry
      ? runtime.getRetryProfile(request.sessionId, source.runId)
      : preview?.profile
    const selection = retryProfile
      ? profiles.resolveForProfile(retryProfile)
      : profiles.resolveForSession(request.sessionId)
    const provider = selection.provider
    const originalDefaultProfile = profiles.getStoredProfile(request.sessionId)

    const requestedThinkingEffort =
      retryProfile?.thinkingEffort ?? request.thinkingEffort ?? 'default'
    let effectiveThinkingEffort = requestedThinkingEffort
    const { configuration, modelEntryId } = selection
    // A model window replaces the fallback, but never raises a host's explicit limit.
    const available = modelInputBudget(configuration)
    const applicationInputBudgetTokens =
      available === undefined || defaultBudget === false
        ? defaultBudget
        : budget === undefined
          ? available
          : Math.min(defaultBudget, available)
    if (!isRetry && !preview?.existing && resolveCapabilitiesThinking !== false) {
      effectiveThinkingEffort = await waitForSetup(
        signal,
        resolveEffectiveThinkingEffort(provider, requestedThinkingEffort)
      )
      assertCanAccept()
    }
    const sessionState = getSessionState(request.sessionId)
    const turnSubagentEmitter = (event: SubagentStreamEvent): void => {
      if (turn.terminal || turn.controller.signal.aborted) return
      emit({ type: 'subagent', requestId: request.requestId, event })
    }
    if (onSubagentEvent) {
      sessionState.hostSubagentEventEmitter = (event) => onSubagentEvent(request.sessionId, event)
    }
    sessionState.activeSubagentEventEmitter = turnSubagentEmitter
    const detachSubagentStream = (): void => {
      if (sessionState.activeSubagentEventEmitter === turnSubagentEmitter) {
        sessionState.activeSubagentEventEmitter = undefined
      }
    }
    try {
      let activeRunId: string | undefined
      const sessionPorts = bindSessionRuntimePorts(runtime, request.sessionId, () => activeRunId)
      const turnCodeModeEmitter = (event: CodeModeExecutionEvent): void => {
        if (!turn.terminal && !turn.controller.signal.aborted) {
          emit({ type: 'code-mode', requestId: request.requestId, event })
        }
        if (onCodeModeEvent) {
          try {
            onCodeModeEvent(request.sessionId, event)
          } catch {
            // Best-effort Code Mode telemetry observer.
          }
        }
      }
      const telemetrySink = createTelemetrySink?.({
        sessionId: request.sessionId,
        requestId: request.requestId,
        getRunId: () => activeRunId,
        providerId: configuration.provider,
        modelId: configuration.modelId
      })
      const turnTelemetry: TelemetryContext | undefined =
        fixedTelemetry ??
        (telemetrySink ? { traceId: request.requestId, sink: telemetrySink } : undefined)
      let latestCompactionDecision: ContextProjectionCompactionDecision | undefined
      const baseOptions: TurnContextOptions = {
        ...contextOptions,
        ...sessionPorts,
        applicationInputBudgetTokens,
        extensions: extensionRunner,
        getCompactionDecision: () => latestCompactionDecision,
        sessionState,
        onCodeModeEvent: turnCodeModeEmitter,
        onNestedExecutionSettled: (execution) =>
          turn.handle?.recordNestedToolExecutionSettled?.(execution),
        telemetry: turnTelemetry,
        parentModelKey: `${configuration.provider}:${configuration.modelId}`,
        sessionId: request.sessionId,
        requestApproval: (call, signal) => {
          const approvalRequest: Parameters<RequestApproval>[0] = {
            ...call,
            ownerId,
            sessionId: request.sessionId,
            requestId: request.requestId
          }
          if (activeRunId !== undefined) approvalRequest.runId = activeRunId
          return requestApproval(approvalRequest, signal, (data) =>
            emit({
              type: 'chunk',
              requestId: request.requestId,
              chunk: { type: 'data-tool-permission', id: data.approvalId, data }
            })
          )
        }
      }
      const capture = async (
        source: Parameters<typeof captureTurnContext>[1]
      ): Promise<{
        captured: CapturedTurnContext
        resolvedPolicy: ResolvedTurnPolicy
      }> => {
        const policy = resolveTurnPolicy?.(source.projectId, request.sessionId)
        const resolvedPolicy = resolveTurnPolicyConfig({
          baseOptions,
          request,
          policy,
          applicationInputBudgetTokens,
          availableModelBudgetTokens: available,
          loopDefaults,
          validateResponseOverride: validateResponse
        })
        const preparationOptions = resolvedPolicy.contextOptions
        if (preparationOptions.grantContext === undefined) {
          preparationOptions.grantContext =
            source.projectId !== null
              ? { sessionId: request.sessionId, projectId: source.projectId }
              : { sessionId: request.sessionId }
        }
        // The registry can be captured before beginTurn assigns its durable run ID.
        const { subagents } = preparationOptions
        if (subagents?.enabled !== false) {
          preparationOptions.subagents = {
            ...subagents,
            provider: subagents?.provider ?? provider,
            store: subagents?.store ?? runtime.subagentRuns,
            getParentRunId:
              subagents?.getParentRunId ?? (runtime.subagentRuns ? () => activeRunId : undefined)
          }
        }
        preparationOptions.wireProtocol = selection.configuration.provider
        const captured = await waitForSetup(
          signal,
          captureTurnContext(request.userMessage, source, preparationOptions, signal)
        )
        return { captured, resolvedPolicy }
      }
      let preparation:
        | { captured: CapturedTurnContext; resolvedPolicy: ResolvedTurnPolicy }
        | undefined
      if (preview && !preview.existing) {
        preparation = await capture(preview)
        assertCanAccept()
        const { captured, resolvedPolicy } = preparation
        const contextWindow = configuration.parameters?.contextWindow
        const reserveTokens =
          contextWindow !== undefined && available !== undefined
            ? Math.max(0, contextWindow - available)
            : undefined
        const pendingOptions: PendingContextOptions = {
          sessionId: request.sessionId,
          budget: resolvedPolicy.inputBudget,
          autoCompactionPercent: getAutoCompactionPercent?.(),
          captured,
          replay: () => runtime.previewTurn(request).replayMessages,
          runtime,
          compactor,
          thinkingEffort: effectiveThinkingEffort,
          signal,
          providerId: selection.configuration.provider,
          remainingSteps: resolvedPolicy.loop.maxSteps ?? 16,
          onDecision: (decision) => {
            latestCompactionDecision = decision
          }
        }
        if (contextWindow !== undefined) pendingOptions.contextWindow = contextWindow
        if (reserveTokens !== undefined) pendingOptions.reserveTokens = reserveTokens
        if (resolvedPolicy.contextOptions.cacheRetention !== undefined) {
          pendingOptions.cacheRetention = resolvedPolicy.contextOptions.cacheRetention
        }
        if (sessionState.lastReportedInputTokens !== undefined) {
          pendingOptions.lastReportedInputTokens = sessionState.lastReportedInputTokens
        }
        if (sessionState.lastReclaimedObservationTokens !== undefined) {
          pendingOptions.reclaimedObservationTokens = sessionState.lastReclaimedObservationTokens
        }
        if (!resolvedPolicy.disableCompaction) {
          await compactPendingContext(pendingOptions)
          assertCanAccept()
        }
        profiles.resolveForProfile(
          profiles.toProfile(configuration, modelEntryId, effectiveThinkingEffort)
        )
      }
      assertCanAccept()
      const handle = runtime.beginTurn({
        sessionId: request.sessionId,
        requestId: request.requestId,
        userMessage: request.userMessage,
        profile: profiles.toProfile(configuration, modelEntryId, effectiveThinkingEffort),
        source
      })
      // Own the run before profile updates or replay capture can fail.
      turn.handle = handle
      activeRunId = handle.runId
      signal.throwIfAborted()
      if (!isRetry && !preview?.existing)
        profiles.acceptSessionProfile(
          request.sessionId,
          originalDefaultProfile,
          profiles.toProfile(configuration, modelEntryId, requestedThinkingEffort)
        )

      const finalized = preparation ?? (await capture(handle))
      signal.throwIfAborted()
      const context = finalized.captured.accept(handle)

      return {
        handle,
        context,
        provider,
        loopSettings: finalized.resolvedPolicy.loop,
        telemetry: turnTelemetry,
        detachSubagentStream,
        contextWindow: configuration.parameters?.contextWindow,
        maxTokens:
          configuration.parameters?.maxTokens ??
          (configuration.provider === 'anthropic-compatible' ? configuration.maxTokens : undefined)
      }
    } catch (error) {
      detachSubagentStream()
      throw error
    }
  }
}

export { createTurnAdmission, waitForSetup, type TurnAdmissionOptions, type TurnTelemetrySinkInput }
