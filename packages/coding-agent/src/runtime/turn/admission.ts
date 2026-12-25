import type { TelemetryContext, TelemetrySink } from '@mico/agent-core'
import type { CacheRetention } from '@mico/ai-providers'
import {
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  type ContextProjectionCompactionDecision,
  type ToolPermissionData,
  type TurnStartRequest
} from '../../contracts'
import type { TurnAdmissionStore } from '../../session/session-store'
import type { ExtensionRunner } from '../../extensions'
import type { PromptPreset } from '../../prompt/system-prompt'
import type { RegisteredAgentTool } from '../../tools/contract'
import type { ToolApprovalOutcome, ToolApprovalRequest } from '../../tools/permissions'
import type { McpToolSource } from '../../tools/mcp-tools'
import type { WorkspaceOperations } from '../../tools/operations'
import type { ToolProfile } from '../../tools/workspace-tools'
import type { TurnMemory } from '../../memory/reference'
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

/** Resolved once for each turn attempt, including retries and nested read workers. */
type TurnPolicy = Pick<
  TurnContextOptions,
  | 'onlyBuiltInTools'
  | 'excludeTools'
  | 'interceptors'
  | 'autoAllowSafeCommands'
  | 'protectSensitiveReads'
  | 'blockDangerousCommands'
  | 'classifyPermission'
  | 'classifyPermissionTimeoutMs'
  | 'deniedReadPaths'
  | 'activeSandbox'
  | 'researchLimits'
  | 'researchRoles'
  | 'resolveResearchProvider'
  | 'maxTotalWorkerTokens'
  | 'maxConsecutiveResearchFailures'
  | 'codeMode'
  | 'delegateTask'
  | 'operations'
  | 'bashDefaultTimeoutMs'
  | 'promptPreset'
  | 'appendSystemPrompt'
  | 'cacheRetention'
  | 'discoverGuidance'
  | 'runtimeMeter'
> & {
  defaultPermissionMode?: TurnContextOptions['permissionMode']
  applicationInputBudgetTokens?: number | false
  disableResearch?: boolean
  maxSteps?: number
  maxDurationMs?: number
  maxAttempts?: number
  retryDelayMs?: number
}

type TurnAdmissionOptions = {
  resolveTurnPolicy?: (projectId: string | null, sessionId?: string) => TurnPolicy
  getProjectReferences?: TurnContextOptions['getProjectReferences']
  skillPreferences?: TurnContextOptions['skillPreferences']
  requestApproval: RequestApproval
  createTelemetrySink?: (input: TurnTelemetrySinkInput) => TelemetrySink | undefined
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
  excludeTools?: readonly string[]
  codeMode?: TurnContextOptions['codeMode']
  delegateTask?: TurnContextOptions['delegateTask']
  operations?: WorkspaceOperations
  promptPreset?: PromptPreset
  cacheRetention?: CacheRetention
  maxSteps?: number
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
  compactor,
  getAutoCompactionPercent,
  getSessionState,
  resolveTurnPolicy,
  maxSteps,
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
    const isRetry = request.retry === true || request.retryRunId !== undefined
    const preview = isRetry
      ? undefined
      : runtime.previewTurn(request.sessionId, request.requestId, request.userMessage)
    const retryProfile = isRetry
      ? runtime.getRetryProfile(request.sessionId, request.retryRunId)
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
    if (!isRetry && !preview?.existing) {
      effectiveThinkingEffort = await waitForSetup(
        signal,
        resolveEffectiveThinkingEffort(provider, requestedThinkingEffort)
      )
      assertCanAccept()
    }
    const sessionState = getSessionState?.(request.sessionId)
    const observationBackingStore = runtime.getObservationBackingStore?.(request.sessionId)
    let activeRunId: string | undefined
    const telemetrySink = createTelemetrySink?.({
      sessionId: request.sessionId,
      requestId: request.requestId,
      getRunId: () => activeRunId,
      providerId: configuration.provider,
      modelId: configuration.modelId
    })
    const turnTelemetry: TelemetryContext | undefined = telemetrySink
      ? { traceId: request.requestId, sink: telemetrySink }
      : undefined
    const readSessionTaint = runtime.readSessionTaint
      ? () => runtime.readSessionTaint?.(request.sessionId) ?? null
      : undefined
    const recordSessionTaint = runtime.recordSessionTaint
      ? (update: { privateDataRead?: boolean; untrustedExternalIngested?: boolean }) =>
          runtime.recordSessionTaint?.(request.sessionId, update)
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
    let approvalWaitMs = 0
    let latestCompactionDecision: ContextProjectionCompactionDecision | undefined
    const preparationOptions: TurnContextOptions = {
      ...contextOptions,
      applicationInputBudgetTokens,
      extensions: extensionRunner,
      getCompactionDecision: () => latestCompactionDecision,
      sessionState,
      observationBackingStore,
      readSessionTaint,
      recordSessionTaint,
      onAuthorizationDecision,
      taskGraphStore,
      telemetry: turnTelemetry,
      listConstraints,
      listContextFolds,
      recordContextFold,
      researchProvider: provider,
      parentModelKey: `${configuration.provider}:${configuration.modelId}`,
      readTaskProgress: runtime.readTaskProgress?.bind(runtime, request.sessionId),
      permissionMode: request.permissionMode ?? 'default',
      sessionId: request.sessionId,
      requestApproval: async (call, signal) => {
        const waitStartedAt = Date.now()
        try {
          const approvalRequest: Parameters<RequestApproval>[0] = {
            ...call,
            ownerId,
            sessionId: request.sessionId,
            requestId: request.requestId
          }
          if (activeRunId !== undefined) approvalRequest.runId = activeRunId
          return await requestApproval(approvalRequest, signal, (data) =>
            emit({
              type: 'chunk',
              requestId: request.requestId,
              chunk: { type: 'data-tool-permission', id: data.approvalId, data }
            })
          )
        } finally {
          approvalWaitMs += Math.max(0, Date.now() - waitStartedAt)
        }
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
      if (policy) {
        effectiveInputBudgetTokens = resolveEffectiveBudget(policy.applicationInputBudgetTokens)
        preparationOptions.applicationInputBudgetTokens = effectiveInputBudgetTokens
        preparationOptions.onlyBuiltInTools = policy.onlyBuiltInTools
        if (policy.excludeTools !== undefined) preparationOptions.excludeTools = policy.excludeTools
        preparationOptions.interceptors = policy.interceptors
        if (policy.autoAllowSafeCommands !== undefined) {
          preparationOptions.autoAllowSafeCommands = policy.autoAllowSafeCommands
        }
        preparationOptions.protectSensitiveReads = policy.protectSensitiveReads
        preparationOptions.blockDangerousCommands = policy.blockDangerousCommands
        preparationOptions.classifyPermission =
          ownerId === 'scheduler' ? undefined : policy.classifyPermission
        if (policy.classifyPermissionTimeoutMs !== undefined) {
          preparationOptions.classifyPermissionTimeoutMs = policy.classifyPermissionTimeoutMs
        }
        if (policy.deniedReadPaths !== undefined) {
          preparationOptions.deniedReadPaths = policy.deniedReadPaths
        }
        if (policy.activeSandbox !== undefined) {
          preparationOptions.activeSandbox = policy.activeSandbox
        }
        preparationOptions.researchLimits = policy.researchLimits
        if (policy.researchRoles !== undefined) {
          preparationOptions.researchRoles = policy.researchRoles
        }
        if (policy.resolveResearchProvider !== undefined) {
          preparationOptions.resolveResearchProvider = policy.resolveResearchProvider
        }
        if (policy.maxTotalWorkerTokens !== undefined) {
          preparationOptions.maxTotalWorkerTokens = policy.maxTotalWorkerTokens
        }
        if (policy.maxConsecutiveResearchFailures !== undefined) {
          preparationOptions.maxConsecutiveResearchFailures = policy.maxConsecutiveResearchFailures
        }
        if (policy.codeMode !== undefined) {
          preparationOptions.codeMode = policy.codeMode
        }
        if (policy.delegateTask !== undefined) {
          preparationOptions.delegateTask = policy.delegateTask
        }
        if (policy.maxDurationMs !== undefined) {
          preparationOptions.maxDurationMs = policy.maxDurationMs
        }
        if (policy.operations !== undefined) {
          preparationOptions.operations = { ...contextOptions.operations, ...policy.operations }
        }
        if (policy.bashDefaultTimeoutMs !== undefined) {
          preparationOptions.bashDefaultTimeoutMs = policy.bashDefaultTimeoutMs
        }
        if (policy.promptPreset !== undefined) preparationOptions.promptPreset = policy.promptPreset
        if (policy.appendSystemPrompt !== undefined) {
          preparationOptions.appendSystemPrompt = policy.appendSystemPrompt
        }
        if (policy.cacheRetention !== undefined) {
          preparationOptions.cacheRetention = policy.cacheRetention
        }
        if (policy.discoverGuidance !== undefined) {
          preparationOptions.discoverGuidance = policy.discoverGuidance
        }
        if (policy.runtimeMeter !== undefined) preparationOptions.runtimeMeter = policy.runtimeMeter
        if (request.permissionMode === undefined && policy.defaultPermissionMode !== undefined) {
          preparationOptions.permissionMode = policy.defaultPermissionMode
        }
        if (policy.disableResearch) delete preparationOptions.researchProvider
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
        replay: () =>
          runtime.previewTurn(request.sessionId, request.requestId, request.userMessage)
            .replayMessages,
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
      await compactPendingContext(pendingOptions)
      assertCanAccept()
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
      retry: isRetry,
      retryRunId: request.retryRunId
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
      getApprovalWaitMs: () => approvalWaitMs,
      contextWindow: configuration.parameters?.contextWindow,
      maxTokens:
        configuration.parameters?.maxTokens ??
        (configuration.provider === 'anthropic-compatible' ? configuration.maxTokens : undefined)
    }
  }
}

export { createTurnAdmission, waitForSetup, type TurnAdmissionOptions, type TurnTelemetrySinkInput }
