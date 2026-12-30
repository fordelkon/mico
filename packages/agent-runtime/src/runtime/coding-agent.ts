import type { TelemetryContext } from '@mico/agent-core'
import type { ChatProvider, ModelReasoningCapabilities } from '@mico/ai-providers'
import type {
  CodeModeExecutionEvent,
  ExecutionProfileSnapshot,
  SteeringReceipt,
  SubagentRunRecord,
  SubagentStreamEvent,
  TurnStartRequest,
  TurnSteerRequest,
  TurnStreamEvent
} from '@mico/protocol'
import { createLazyExtensionRunner } from '@mico/coding-agent/primitives'
import type { SubagentCoordinator } from '@mico/plugin-subagents'
import { QuickJsWarmWorkerPool } from '@mico/plugin-code-mode'
import { SessionModelProfile, type SessionModels } from '../models/model-profile'
import type { ModelSelection } from '../models/model-selection'
import type {
  DiscardWorktreeResult,
  InspectWorktreeDiffRequest,
  ListSubagentRunsFilter,
  MergeWorktreeResult,
  SessionStore,
  SubagentRunStorePort,
  SubagentSendResult,
  SubagentStopResult,
  SubagentWorktreeDiffResult
} from '../ports'
import type {
  McpAnnotationGate,
  McpToolAnnotationLookup,
  SetActiveToolsOptions,
  ToolCallPredicate
} from '@mico/plugin-knowledge'
import {
  type CompactionOptions,
  type SessionCompactionOutcome,
  SessionCompactor
} from './compaction/compactor'
import { SessionRuntime } from './session-runtime'
import type { SessionTitleUpdate } from './title-generator'
import { type TurnExecutionHooks, TurnExecutor, type TurnExecutorOptions } from './turn/executor'

type SubagentControlAction =
  'steer' | 'wrap_up' | 'abort' | 'resume' | 'merge_worktree' | 'discard_worktree'

type SubagentControlRequest =
  | {
      readonly action: 'steer'
      readonly sessionId: string
      readonly runId: string
      readonly assignmentId?: string
      readonly message: string
      readonly replyTo?: string
      readonly wait?: boolean
      readonly timeoutMs?: number
    }
  | {
      readonly action: 'resume'
      readonly sessionId: string
      readonly runId: string
      readonly assignmentId?: string
      readonly message: string
      readonly wait?: boolean
      readonly timeoutMs?: number
    }
  | {
      readonly action: 'wrap_up'
      readonly sessionId: string
      readonly runId: string
      readonly reason?: string
      readonly discardWorktree?: boolean
    }
  | {
      readonly action: 'abort'
      readonly sessionId: string
      readonly runId: string
      readonly reason?: string
      readonly discardWorktree?: boolean
    }
  | {
      readonly action: 'merge_worktree'
      readonly sessionId: string
      readonly runId: string
      readonly verifyCommand?: string
      readonly requiredChecks?: readonly string[]
    }
  | {
      readonly action: 'discard_worktree'
      readonly sessionId: string
      readonly runId: string
      readonly reason?: string
    }

type SubagentControlResult =
  | { readonly action: 'steer'; readonly result: SubagentSendResult }
  | { readonly action: 'resume'; readonly result: SubagentSendResult }
  | { readonly action: 'wrap_up'; readonly result: SubagentStopResult }
  | { readonly action: 'abort'; readonly result: SubagentStopResult }
  | { readonly action: 'merge_worktree'; readonly result: MergeWorktreeResult }
  | { readonly action: 'discard_worktree'; readonly result: DiscardWorktreeResult }

interface TurnLifecycleHooks {
  /** Runs right before a turn starts; may return a cleanup callback invoked on settlement or start rejection. */
  readonly onStart?: (input: {
    ownerId: string
    request: TurnStartRequest
  }) => ((outcome: 'finish' | 'error' | 'cancelled' | 'rejected') => void) | void
  /** Runs synchronously after `startTurn` accepts the request. */
  readonly onAccepted?: (input: { ownerId: string; request: TurnStartRequest }) => void
}

interface CodingAgentOptions
  extends Omit<TurnExecutorOptions, 'runtime' | 'profiles' | 'compactor' | 'getSessionState'> {
  runtime: SessionStore
  models: SessionModels
  resolveCompactionModel?: () => ModelSelection | undefined
  maxSummaryChars?: number
  onTurnLifecycle?: TurnLifecycleHooks
}

/** Coordinates session admission, active turns, multi-agent orchestration, summaries, and graceful shutdown. */
class CodingAgent {
  private readonly runtimeStore: SessionStore
  private readonly profiles: SessionModelProfile
  private readonly executor: TurnExecutor
  private readonly compactor: SessionCompactor
  private readonly codeModePool: QuickJsWarmWorkerPool | undefined
  private readonly onTurnLifecycle?: TurnLifecycleHooks
  private readonly sessionStates = new SessionRuntime()
  private readonly subagentEventListeners = new Set<
    (sessionId: string, event: SubagentStreamEvent) => void
  >()
  private readonly codeModeEventListeners = new Set<
    (sessionId: string, event: CodeModeExecutionEvent) => void
  >()

  constructor({
    runtime,
    models,
    maxSummaryChars,
    resolveCompactionModel,
    onTurnLifecycle,
    getExtensionRunner: customGetExtensionRunner,
    onSubagentEvent: upstreamOnSubagentEvent,
    onCodeModeEvent: upstreamOnCodeModeEvent,
    ...options
  }: CodingAgentOptions) {
    this.runtimeStore = runtime
    this.onTurnLifecycle = onTurnLifecycle
    const extensionOptions =
      options.onExtensionError !== undefined || options.extensionHookTimeoutMs !== undefined
        ? {
            onError: options.onExtensionError,
            hookTimeoutMs: options.extensionHookTimeoutMs
          }
        : undefined
    const getExtensionRunner =
      customGetExtensionRunner ?? createLazyExtensionRunner(options.extensions, extensionOptions)
    this.profiles = new SessionModelProfile({ models, runtime })
    this.compactor = new SessionCompactor({
      runtime,
      modelProfile: this.profiles,
      resolveCompactionModel,
      maxSummaryChars,
      getExtensionRunner,
      createTelemetry: (sessionId, profile, runId) => {
        if (options.telemetry) return options.telemetry
        if (!options.createTelemetrySink) return undefined
        const traceId = crypto.randomUUID()
        const sink = options.createTelemetrySink({
          sessionId,
          requestId: traceId,
          getRunId: () => runId,
          providerId: profile.providerId,
          modelId: profile.modelId
        })
        return sink ? { traceId, sink } : undefined
      },
      getHotCacheContext: (sessionId) => this.sessionStates.getHotCacheContext(sessionId),
      onCompacted: (sessionId, details) => this.sessionStates.reset(sessionId, details)
    })
    this.codeModePool =
      options.codeMode?.executor === undefined && options.codeMode?.loadout !== 'off'
        ? new QuickJsWarmWorkerPool()
        : undefined
    const effectiveCodeMode =
      this.codeModePool !== undefined
        ? { ...options.codeMode, executor: this.codeModePool }
        : options.codeMode
    this.executor = new TurnExecutor({
      ...options,
      codeMode: effectiveCodeMode,
      runtime,
      profiles: this.profiles,
      compactor: this.compactor,
      getExtensionRunner,
      getSessionState: (sessionId) => this.sessionStates.forTurn(sessionId),
      onSubagentEvent: (sessionId, event) => {
        if (upstreamOnSubagentEvent) {
          try {
            upstreamOnSubagentEvent(sessionId, event)
          } catch {
            // Observer failures must never disrupt subagent execution.
          }
        }
        for (const listener of this.subagentEventListeners) {
          try {
            listener(sessionId, event)
          } catch {
            // Observer failures must never disrupt subagent execution.
          }
        }
      },
      onCodeModeEvent: (sessionId, event) => {
        if (upstreamOnCodeModeEvent) {
          try {
            upstreamOnCodeModeEvent(sessionId, event)
          } catch {
            // Observer failures must never disrupt Code Mode execution.
          }
        }
        for (const listener of this.codeModeEventListeners) {
          try {
            listener(sessionId, event)
          } catch {
            // Observer failures must never disrupt Code Mode execution.
          }
        }
      }
    })
  }

  subscribeCodeModeEvents(
    listener: (sessionId: string, event: CodeModeExecutionEvent) => void
  ): () => void {
    this.codeModeEventListeners.add(listener)
    return () => {
      this.codeModeEventListeners.delete(listener)
    }
  }

  subscribeSubagentEvents(
    listener: (sessionId: string, event: SubagentStreamEvent) => void
  ): () => void {
    this.subagentEventListeners.add(listener)
    return () => {
      this.subagentEventListeners.delete(listener)
    }
  }

  getSubagentCoordinator(sessionId: string): SubagentCoordinator | undefined {
    return this.sessionStates.getSubagentCoordinator(sessionId)
  }

  getSubagentRunStore(sessionId: string): SubagentRunStorePort | undefined {
    return this.sessionStates.get(sessionId)?.subagentRunStore ?? this.runtimeStore.subagentRuns
  }

  async listSubagentRuns(
    sessionId: string,
    filter?: Omit<ListSubagentRunsFilter, 'sessionId'>
  ): Promise<readonly SubagentRunRecord[]> {
    const coordinator = this.getSubagentCoordinator(sessionId)
    if (coordinator) {
      return coordinator.list({ ...filter, sessionId })
    }
    const runStore = this.getSubagentRunStore(sessionId)
    if (!runStore) return []
    return runStore.listRuns({ ...filter, sessionId })
  }

  promoteSubagentToBackground(sessionId: string, runId: string): boolean {
    const coordinator = this.getSubagentCoordinator(sessionId)
    if (!coordinator) return false
    return coordinator.promoteToBackground(runId)
  }

  async inspectSubagentWorktreeDiff(
    sessionId: string,
    runId: string,
    options?: InspectWorktreeDiffRequest
  ): Promise<SubagentWorktreeDiffResult> {
    const coordinator = this.requireSubagentCoordinator(sessionId)
    return coordinator.inspectWorktreeDiff(runId, options)
  }

  async controlSubagent(request: SubagentControlRequest): Promise<SubagentControlResult> {
    const coordinator = this.requireSubagentCoordinator(request.sessionId)
    switch (request.action) {
      case 'steer':
      case 'resume': {
        const replyTo = request.action === 'steer' ? request.replyTo : undefined
        const result = await coordinator.send(
          {
            runId: request.runId,
            assignmentId: request.assignmentId,
            intent: replyTo === undefined ? request.action : 'reply',
            message: request.message,
            replyTo,
            wait: request.wait,
            timeoutMs: request.timeoutMs
          },
          { source: 'user' }
        )
        return { action: request.action, result }
      }
      case 'wrap_up': {
        const result = await coordinator.stop({
          runId: request.runId,
          mode: 'wrap_up',
          reason: request.reason,
          discardWorktree: request.discardWorktree
        })
        return { action: 'wrap_up', result }
      }
      case 'abort': {
        const result = await coordinator.stop({
          runId: request.runId,
          mode: 'abort',
          reason: request.reason,
          discardWorktree: request.discardWorktree
        })
        return { action: 'abort', result }
      }
      case 'merge_worktree': {
        const result = await coordinator.mergeWorktree(request.runId, {
          verifyCommand: request.verifyCommand,
          requiredChecks: request.requiredChecks
        })
        return { action: 'merge_worktree', result }
      }
      case 'discard_worktree': {
        const result = await coordinator.discardWorktree(request.runId, request.reason)
        return { action: 'discard_worktree', result }
      }
    }
  }

  clearSessionState(sessionId: string): void {
    this.sessionStates.delete(sessionId)
  }

  invalidateWorkspaceState(sessionId: string): void {
    this.sessionStates.invalidateWorkspaceState(sessionId)
  }

  resetSessionState(sessionId: string): void {
    this.sessionStates.resetForNewSession(sessionId)
  }

  setActiveTools(
    sessionId: string,
    names: readonly string[],
    options?: SetActiveToolsOptions
  ): void {
    this.sessionStates.forTurn(sessionId).activeTools.setActiveTools(names, options)
  }

  getActiveTools(sessionId: string, preview?: () => readonly string[]): string[] {
    return this.sessionStates.forTurn(sessionId).activeTools.getActiveTools(preview)
  }

  setToolCallPredicate(
    sessionId: string,
    predicate: ToolCallPredicate | null,
    notice?: string
  ): void {
    this.sessionStates.forTurn(sessionId).activeTools.setToolCallPredicate(predicate, notice)
  }

  setMcpAnnotationGate(
    sessionId: string,
    gate: McpAnnotationGate | null,
    lookup?: McpToolAnnotationLookup
  ): void {
    this.sessionStates.forTurn(sessionId).activeTools.setMcpAnnotationGate(gate, lookup)
  }

  getMcpAnnotationGate(sessionId: string): McpAnnotationGate | null {
    return this.sessionStates.forTurn(sessionId).activeTools.getMcpAnnotationGate()
  }

  startTurn(
    input: { ownerId: string; request: TurnStartRequest },
    emit: (event: TurnStreamEvent) => void,
    onTitleUpdated?: (update: SessionTitleUpdate) => void,
    hooks?: TurnExecutionHooks
  ): void {
    const cleanup = this.onTurnLifecycle?.onStart?.(input)
    let settled = false
    const runCleanup = (outcome: 'finish' | 'error' | 'cancelled' | 'rejected'): void => {
      if (settled) return
      settled = true
      cleanup?.(outcome)
    }
    const wrappedEmit: typeof emit = (event) => {
      if (event.type === 'finish' || event.type === 'error' || event.type === 'cancelled') {
        runCleanup(event.type)
      }
      emit(event)
    }
    try {
      if (
        this.compactor.isCompacting(input.request.sessionId) &&
        !this.executor.isSessionExecuting(input.request.sessionId)
      )
        throw new Error(
          'A summary is running for this session. Wait for it to settle before sending.'
        )
      this.executor.startTurn(input, wrappedEmit, onTitleUpdated, hooks)
    } catch (error) {
      runCleanup('rejected')
      throw error
    }
    this.onTurnLifecycle?.onAccepted?.(input)
  }

  abortTurn(input: { ownerId: string; requestId: string }): Promise<void> {
    return this.executor.abortTurn(input)
  }

  steerTurn(input: { ownerId: string; request: TurnSteerRequest }): SteeringReceipt {
    return this.executor.steerTurn(input)
  }

  abortAllTurns(ownerId: string): void {
    this.executor.abortAllTurns(ownerId)
  }

  async compact(sessionId: string, options?: CompactionOptions): Promise<SessionCompactionOutcome> {
    if (this.isSessionActive(sessionId))
      throw new Error('Session has an active request. Wait for it to settle before continuing.')
    return this.compactor.compact(sessionId, options)
  }

  isSessionActive(sessionId: string): boolean {
    return this.executor.isSessionExecuting(sessionId)
  }

  hasActiveTurns(): boolean {
    return this.executor.hasActiveTurns() || this.compactor.hasActiveCompactions()
  }

  getActiveTurnProvider(sessionId: string): ChatProvider | undefined {
    return this.executor.getActiveTurnProvider(sessionId)
  }

  getActiveTurnTelemetry(sessionId: string): TelemetryContext | undefined {
    return this.executor.getActiveTurnTelemetry(sessionId)
  }

  cancelCompaction(sessionId: string): Promise<void> {
    return this.compactor.cancel(sessionId)
  }

  setSessionModelEntry(sessionId: string, modelEntryId: string): void {
    this.profiles.updateSessionModelEntry(sessionId, modelEntryId)
  }

  setSessionThinkingEffort(
    sessionId: string,
    thinkingEffort: ExecutionProfileSnapshot['thinkingEffort']
  ): void {
    this.profiles.updateSessionThinkingEffort(sessionId, thinkingEffort)
  }

  getCapabilities(sessionId?: string): Promise<ModelReasoningCapabilities | null> {
    return this.profiles.getCapabilities(sessionId)
  }

  /** Stops summaries before shutting down foreground turns. */
  stopCompactions(): void {
    this.compactor.dispose()
  }

  /** Close admission before the host awaits draft saves. Active turns settle during drain. */
  beginShutdown(): void {
    this.executor.stopAdmission()
    this.stopCompactions()
    this.codeModePool?.beginShutdown()
  }

  /** Stops turns, drains all active subagent coordinators, and settles persistence before storage closes. */
  async drain(timeoutMs?: number): Promise<void> {
    const subagentDrain = this.sessionStates.drainAllSubagents('CodingAgent drained.')
    try {
      this.executor.dispose()
    } finally {
      try {
        await this.executor.drain(timeoutMs)
      } finally {
        try {
          await this.compactor.drain()
        } finally {
          try {
            await subagentDrain
          } finally {
            await this.codeModePool?.drain(timeoutMs)
          }
        }
      }
    }
  }

  /** Idempotent cancellation of foreground turns, compactions, and active subagent coordinators. */
  dispose(): void {
    try {
      this.executor.dispose()
    } finally {
      try {
        this.compactor.dispose()
      } finally {
        void this.codeModePool?.dispose()
        this.subagentEventListeners.clear()
        this.codeModeEventListeners.clear()
        this.sessionStates.clear()
      }
    }
  }

  private requireSubagentCoordinator(sessionId: string): SubagentCoordinator {
    const coordinator = this.getSubagentCoordinator(sessionId)
    if (!coordinator) {
      throw new Error(`No active subagent coordinator for session "${sessionId}".`)
    }
    return coordinator
  }
}

export { CodingAgent }
export type {
  CodingAgentOptions,
  SubagentControlAction,
  SubagentControlRequest,
  SubagentControlResult,
  TurnLifecycleHooks
}
