import type { TelemetryContext } from '@mico/agent-core'
import type { ChatProvider, ModelReasoningCapabilities } from '@mico/ai-providers'
import type {
  ExecutionProfileSnapshot,
  SteeringReceipt,
  TurnStartRequest,
  TurnSteerRequest,
  TurnStreamEvent
} from '@mico/protocol'
import { createLazyExtensionRunner } from '../extensions/runner'
import type { SessionStore } from '../ports'
import { SessionModelProfile, type SessionModels } from '../models/model-profile'
import type {
  McpAnnotationGate,
  McpToolAnnotationLookup,
  SetActiveToolsOptions,
  ToolCallPredicate
} from '../tools/active-tools'
import { TurnExecutor, type TurnExecutionHooks, type TurnExecutorOptions } from './turn/executor'
import { SessionRuntime } from './session-runtime'
import {
  SessionCompactor,
  type CompactionOptions,
  type SessionCompactionOutcome
} from './compaction/compactor'
import type { SessionTitleUpdate } from './title-generator'
import type { ModelSelection } from '../models/model-selection'

interface CodingAgentOptions
  extends Omit<TurnExecutorOptions, 'runtime' | 'profiles' | 'compactor' | 'getSessionState'> {
  runtime: SessionStore
  models: SessionModels
  resolveCompactionModel?: () => ModelSelection | undefined
  maxSummaryChars?: number
}

/** Coordinates session admission, active turns, summaries, and graceful shutdown. */
class CodingAgent {
  private readonly profiles: SessionModelProfile
  private readonly executor: TurnExecutor
  private readonly compactor: SessionCompactor
  private readonly sessionStates = new SessionRuntime()

  constructor({
    runtime,
    models,
    maxSummaryChars,
    resolveCompactionModel,
    getExtensionRunner: customGetExtensionRunner,
    ...options
  }: CodingAgentOptions) {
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
    this.executor = new TurnExecutor({
      ...options,
      runtime,
      profiles: this.profiles,
      compactor: this.compactor,
      getExtensionRunner,
      getSessionState: (sessionId) => this.sessionStates.forTurn(sessionId)
    })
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

  getActiveTools(sessionId: string, fallbackAvailable?: readonly string[]): string[] {
    return this.sessionStates.forTurn(sessionId).activeTools.getActiveTools(fallbackAvailable)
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
    if (
      this.compactor.isCompacting(input.request.sessionId) &&
      !this.executor.isSessionExecuting(input.request.sessionId)
    )
      throw new Error(
        'A summary is running for this session. Wait for it to settle before sending.'
      )
    this.executor.startTurn(input, emit, onTitleUpdated, hooks)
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
  }

  /** Stops turns and settles all persistence before storage can close. */
  async drain(timeoutMs?: number): Promise<void> {
    try {
      this.executor.dispose()
    } finally {
      try {
        await this.executor.drain(timeoutMs)
      } finally {
        await this.compactor.drain()
      }
    }
  }

  /** Idempotent cancellation of both work owners; drain settles their writes. */
  dispose(): void {
    try {
      this.executor.dispose()
    } finally {
      try {
        this.compactor.dispose()
      } finally {
        this.sessionStates.clear()
      }
    }
  }
}

export { CodingAgent }
export type { CodingAgentOptions }
