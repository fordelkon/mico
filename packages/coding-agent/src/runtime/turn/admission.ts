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
import type { StoredSessionTaintUpdate, SubagentEventSink, TurnAdmissionStore } from '../../ports'
import { resolveContextOptions, type TurnPolicy } from './policy'
import type { ToolProfile } from '../workspace-tools'
import {
  modelInputBudget,
  resolveEffectiveThinkingEffort,
  type SessionModelProfile
} from '../../models/model-profile'
import { captureTurnContext, type CapturedTurnContext, type TurnContextOptions } from './context'
import type { ActiveTurn } from './settlement'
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

type TurnAdmissionOptions = {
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
  maxSteps?: number
  /** When false, preserves explicit requested thinkingEffort even when provider capabilities are null. */
  resolveCapabilitiesThinking?: boolean
  getSessionState?: (sessionId: string) => SessionTurnState
}

interface AdmissionRequest {
  request: TurnStartRequest
  turn: ActiveTurn
  extensionRunner?: ExtensionRunner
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
  resolveCapabilitiesThinking,
  applicationInputBudgetTokens: budget,
  ...contextOptions
}: TurnAdmissionOptions) {
  // Standalone executors without a compactor only enforce explicitly supplied budgets.
  const defaultBudget = validateApplicationInputBudget(
    budget ?? (compactor ? DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS : false)
  )
  return async function accept({
    request,
    turn,
    extensionRunner,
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
    const sessionState = getSessionState?.(request.sessionId)
    const turnSubagentEmitter = (event: SubagentStreamEvent): void => {
      if (turn.terminal || turn.controller.signal.aborted) return
      emit({ type: 'subagent', requestId: request.requestId, event })
    }
    let subagentEventSink: SubagentEventSink
    let detachSubagentStream: () => void
    if (sessionState) {
      if (onSubagentEvent) {
        sessionState.hostSubagentEventEmitter = (event) => onSubagentEvent(request.sessionId, event)
      }
      sessionState.activeSubagentEventEmitter = turnSubagentEmitter
      subagentEventSink = sessionState.subagentEventSink
      detachSubagentStream = () => {
        if (sessionState.activeSubagentEventEmitter === turnSubagentEmitter) {
          sessionState.activeSubagentEventEmitter = undefined
        }
      }
    } else {
      subagentEventSink = {
        emit(event) {
          try {
            turnSubagentEmitter(event)
          } catch {
            // Best-effort stream observer.
          }
          if (onSubagentEvent) {
            try {
              onSubagentEvent(request.sessionId, event)
            } catch {
              // Best-effort host observer.
            }
          }
        }
      }
      detachSubagentStream = () => {}
    }
    try {
      const observationBackingStore = runtime.getObservationBackingStore?.(request.sessionId)
      let activeRunId: string | undefined
      const codeModeStore = runtime.getCodeModeStore?.(request.sessionId) ?? runtime.codeModeStore
      const codeModeReplay =
        runtime.getCodeModeReplayStore?.(request.sessionId, {
          getRunId: () => activeRunId ?? null
        }) ?? runtime.codeModeReplay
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
      const readSessionTaint = runtime.readSessionTaint
        ? () => runtime.readSessionTaint?.(request.sessionId) ?? null
        : undefined
      const recordSessionTaint = runtime.recordSessionTaint
        ? (update: StoredSessionTaintUpdate) =>
            runtime.recordSessionTaint?.(request.sessionId, update)
        : undefined
      const declassifySessionTaint = runtime.declassifySessionTaint
        ? (options?: Parameters<NonNullable<TurnContextOptions['declassifySessionTaint']>>[0]) => {
            runtime.declassifySessionTaint?.(request.sessionId, options)
          }
        : undefined
      const onAuthorizationDecision = runtime.recordAuthorizationDecision
        ? (record: Parameters<NonNullable<TurnContextOptions['onAuthorizationDecision']>>[0]) => {
            try {
              runtime.recordAuthorizationDecision?.({
                ...record,
                sessionId: request.sessionId,
                runId: activeRunId ?? null
              })
            } catch {
              // Audit ledger failures must not destabilize active tool settlement.
            }
          }
        : undefined
      const taskGraphStore = runtime.getTaskGraphStore?.(request.sessionId)
      const listConstraints = runtime.listConstraints
        ? () => runtime.listConstraints?.(request.sessionId) ?? []
        : undefined
      const listContextFolds = runtime.listContextFolds
        ? () => runtime.listContextFolds?.(request.sessionId) ?? []
        : undefined
      const recordContextFold = runtime.recordContextFold
        ? (fold: {
            spanKey: string
            gist: string
            coveredToolCallIds?: readonly string[]
            estimatedTokensSaved?: number
          }) => {
            const range = runtime.resolveFoldSequenceRange
              ? runtime.resolveFoldSequenceRange(request.sessionId, fold.coveredToolCallIds)
              : (() => {
                  const seq = Math.max(1, runtime.getLatestCheckpointCoverage(request.sessionId))
                  return { startSequence: seq, endSequence: seq }
                })()
            if (!range) return
            runtime.recordContextFold?.({
              sessionId: request.sessionId,
              startSequence: range.startSequence,
              endSequence: range.endSequence,
              summary: `[${fold.spanKey}] ${fold.gist}`,
              retainedHandles: fold.coveredToolCallIds,
              estimatedSavedTokens: fold.estimatedTokensSaved
            })
          }
        : undefined
      let latestCompactionDecision: ContextProjectionCompactionDecision | undefined
      const baseOptions: TurnContextOptions = {
        ...contextOptions,
        approvalGrants: runtime.approvalGrants,
        applicationInputBudgetTokens,
        extensions: extensionRunner,
        getCompactionDecision: () => latestCompactionDecision,
        sessionState,
        subagentEventSink,
        codeModeStore,
        codeModeReplay,
        onCodeModeEvent: turnCodeModeEmitter,
        observationBackingStore,
        readSessionTaint,
        recordSessionTaint,
        declassifySessionTaint,
        onAuthorizationDecision,
        onNestedExecutionSettled: (execution) =>
          turn.handle?.recordNestedToolExecutionSettled?.(execution),
        taskGraphStore,
        telemetry: turnTelemetry,
        listConstraints,
        listContextFolds,
        recordContextFold,
        parentModelKey: `${configuration.provider}:${configuration.modelId}`,
        readTaskProgress: runtime.readTaskProgress?.bind(runtime, request.sessionId),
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
      let policy: TurnPolicy | undefined
      let effectiveInputBudgetTokens = applicationInputBudgetTokens
      const resolveEffectiveBudget = (policyBudget: number | false | undefined): number | false => {
        if (policyBudget === undefined) return applicationInputBudgetTokens
        const validated = validateApplicationInputBudget(policyBudget)
        if (validated === false) return false
        if (applicationInputBudgetTokens === false) {
          return available === undefined ? validated : Math.min(validated, available)
        }
        return Math.min(applicationInputBudgetTokens, validated)
      }
      const capture = (source: Parameters<typeof captureTurnContext>[1]) => {
        policy = resolveTurnPolicy?.(source.projectId, request.sessionId)
        effectiveInputBudgetTokens = resolveEffectiveBudget(policy?.applicationInputBudgetTokens)
        const preparationOptions = resolveContextOptions(baseOptions, request, policy)
        preparationOptions.applicationInputBudgetTokens = effectiveInputBudgetTokens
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
        return waitForSetup(
          signal,
          captureTurnContext(request.userMessage, source, preparationOptions, signal)
        )
      }
      let captured: CapturedTurnContext | undefined
      if (preview && !preview.existing) {
        captured = await capture(preview)
        assertCanAccept()
        const contextWindow = configuration.parameters?.contextWindow
        const reserveTokens =
          contextWindow !== undefined && available !== undefined
            ? Math.max(0, contextWindow - available)
            : undefined
        const effectiveRemainingSteps =
          policy?.maxSteps !== undefined && maxSteps !== undefined
            ? Math.min(policy.maxSteps, maxSteps)
            : (policy?.maxSteps ?? maxSteps ?? 16)
        const pendingOptions: PendingContextOptions = {
          sessionId: request.sessionId,
          budget: effectiveInputBudgetTokens,
          autoCompactionPercent: getAutoCompactionPercent?.(),
          captured,
          replay: () => runtime.previewTurn(request).replayMessages,
          runtime,
          compactor,
          thinkingEffort: effectiveThinkingEffort,
          signal,
          providerId: selection.configuration.provider,
          remainingSteps: effectiveRemainingSteps,
          onDecision: (decision) => {
            latestCompactionDecision = decision
          }
        }
        if (contextWindow !== undefined) pendingOptions.contextWindow = contextWindow
        if (reserveTokens !== undefined) pendingOptions.reserveTokens = reserveTokens
        const effectiveCacheRetention = policy?.cacheRetention ?? contextOptions.cacheRetention
        if (effectiveCacheRetention !== undefined) {
          pendingOptions.cacheRetention = effectiveCacheRetention
        }
        if (sessionState?.lastReportedInputTokens !== undefined) {
          pendingOptions.lastReportedInputTokens = sessionState.lastReportedInputTokens
        }
        if (sessionState?.lastReclaimedObservationTokens !== undefined) {
          pendingOptions.reclaimedObservationTokens = sessionState.lastReclaimedObservationTokens
        }
        if (policy?.disableCompaction !== true) {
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

      captured ??= await capture(handle)
      signal.throwIfAborted()
      const context = captured.accept(handle)

      return {
        handle,
        context,
        provider,
        policy,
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
