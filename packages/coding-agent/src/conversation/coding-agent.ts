import type { ModelReasoningCapabilities } from '@mico/ai-providers'
import type {
  ExecutionProfileSnapshot,
  SteeringReceipt,
  TurnStartRequest,
  TurnSteerRequest,
  TurnStreamEvent
} from '../contracts'
import { createLazyExtensionRunner } from '../extensions/runner'
import type { SessionStore } from './session-store'
import { SessionModelProfile, type SessionModels } from './model-profile'
import { TurnExecutor, type TurnExecutorOptions } from './turn'
import {
  createSessionTurnState,
  resetSessionTurnState,
  type SessionTurnState
} from './turn-context'
import { SessionCompactor, type SessionCompactionOutcome } from './compaction'
import type { SessionTitleUpdate } from './title-generator'
import { DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS } from './auto-compaction'

const MAX_SESSION_TURN_STATES = 256

interface CodingAgentOptions
  extends Omit<
    TurnExecutorOptions,
    'runtime' | 'profiles' | 'compactor' | 'getExtensionRunner' | 'getSessionState'
  > {
  runtime: SessionStore
  models: SessionModels
  maxSummaryChars?: number
}

/** Coordinates session admission, active turns, summaries, and graceful shutdown. */
class CodingAgent {
  private readonly profiles: SessionModelProfile
  private readonly executor: TurnExecutor
  private readonly compactor: SessionCompactor
  private readonly sessionStates = new Map<string, SessionTurnState>()

  constructor({
    runtime,
    models,
    maxSummaryChars,
    applicationInputBudgetTokens = DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
    ...options
  }: CodingAgentOptions) {
    const extensionOptions =
      options.onExtensionError !== undefined || options.extensionHookTimeoutMs !== undefined
        ? {
            onError: options.onExtensionError,
            hookTimeoutMs: options.extensionHookTimeoutMs
          }
        : undefined
    const getExtensionRunner = createLazyExtensionRunner(options.extensions, extensionOptions)
    this.profiles = new SessionModelProfile({ models, runtime })
    this.compactor = new SessionCompactor({
      runtime,
      modelProfile: this.profiles,
      maxSummaryChars,
      getExtensionRunner,
      getHotCacheContext: (sessionId) => this.sessionStates.get(sessionId)?.hotCacheContext,
      onCompacted: (sessionId) => this.clearSessionState(sessionId)
    })
    this.executor = new TurnExecutor({
      ...options,
      runtime,
      profiles: this.profiles,
      compactor: this.compactor,
      applicationInputBudgetTokens,
      getExtensionRunner,
      getSessionState: (sessionId) => this.getOrCreateSessionState(sessionId)
    })
  }

  private getOrCreateSessionState(sessionId: string): SessionTurnState {
    const existing = this.sessionStates.get(sessionId)
    if (existing) {
      // Refresh recency for bounded LRU eviction.
      this.sessionStates.delete(sessionId)
      this.sessionStates.set(sessionId, existing)
      return existing
    }
    if (this.sessionStates.size >= MAX_SESSION_TURN_STATES) {
      const oldest = this.sessionStates.keys().next().value
      if (oldest !== undefined) {
        const evicted = this.sessionStates.get(oldest)
        if (evicted) resetSessionTurnState(evicted)
        this.sessionStates.delete(oldest)
      }
    }
    const created = createSessionTurnState()
    this.sessionStates.set(sessionId, created)
    return created
  }

  /** Releases in-memory observation latches and prefix state for a compacted or deleted session. */
  clearSessionState(sessionId: string): void {
    const existing = this.sessionStates.get(sessionId)
    if (existing) {
      resetSessionTurnState(existing)
      this.sessionStates.delete(sessionId)
    }
  }

  startTurn(
    input: { ownerId: string; request: TurnStartRequest },
    emit: (event: TurnStreamEvent) => void,
    onTitleUpdated?: (update: SessionTitleUpdate) => void
  ): void {
    if (
      this.compactor.isCompacting(input.request.sessionId) &&
      !this.executor.isSessionExecuting(input.request.sessionId)
    )
      throw new Error(
        'A summary is running for this session. Wait for it to settle before sending.'
      )
    this.executor.startTurn(input, emit, onTitleUpdated)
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

  async compact(sessionId: string): Promise<SessionCompactionOutcome> {
    if (this.isSessionActive(sessionId))
      throw new Error('Session has an active request. Wait for it to settle before continuing.')
    return this.compactor.compact(sessionId)
  }

  isSessionActive(sessionId: string): boolean {
    return this.executor.isSessionExecuting(sessionId)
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
        for (const state of this.sessionStates.values()) {
          resetSessionTurnState(state)
        }
        this.sessionStates.clear()
      }
    }
  }
}

export { CodingAgent }
export type { CodingAgentOptions }
