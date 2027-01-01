import { type TelemetryContext, TextGeneration, TextGenerationRejected } from '@mico/agent-core'
import type { ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import type { ExecutionProfileSnapshot } from '@mico/protocol'
import { estimatePreparedContextTokens } from '../../context/budget/estimator'
import { MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES } from '../../context/compaction/economics'
import {
  type CompactionSummaryInput,
  type CompactionSummaryResult,
  DEFAULT_MAX_SUMMARY_CHARS,
  generateCompactionSummary,
  type HotCacheCompactionContext
} from '../../context/compaction/summarizer'
import { ProviderInputLimitExceeded } from '../../context/compaction/summary-envelope'
import type { ExtensionRunner } from '../../extensions/runner'
import { modelInputBudget, type SessionModelProfile } from '../../models/model-profile'
import type { ModelSelection } from '../../models/model-selection'
import type { CompactionNoticeReason, SessionCompactionStore, SessionStore } from '../../ports'
import { waitForSetup } from '../setup-cancellation'

const MAX_NOTICE_MESSAGE_CHARS = 2_000
const MAX_PERSISTENCE_FAILURE_SAMPLES = 10
const MAX_RETAINED_TURN_TOKENS = 8_000
const MAX_TRACKED_CIRCUIT_SESSIONS = 1_024

function resolveCompactionThinkingEffort(
  sessionEffort: ThinkingSelection | undefined
): ThinkingSelection {
  if (
    !sessionEffort ||
    sessionEffort === 'none' ||
    sessionEffort === 'default' ||
    sessionEffort === 'auto'
  ) {
    return 'none'
  }
  return sessionEffort === 'minimal' ? 'minimal' : 'low'
}

export type CompactionFailureReason = Exclude<CompactionNoticeReason, 'cancelled'>

/**
 * What one manual summary operation ended as. `accepted` carries the durable
 * checkpoint id; `cancelled` and `failed` outcomes are recorded as durable
 * compaction notices before the outcome reaches the caller.
 */
export type SessionCompactionOutcome =
  { status: 'accepted'; checkpointEventId: string } | UncommittedCompaction

export type MidTurnCompactionOutcome =
  | {
      status: 'accepted'
      summary: string
      retainedObservationHandles: readonly string[]
      checkpointEventId?: string
    }
  | UncommittedCompaction

type UncommittedCompaction =
  { status: 'cancelled' } | { status: 'failed'; reason?: CompactionFailureReason; message: string }

export interface MidTurnCompactionOptions {
  readonly runId?: string
  readonly messagesToSummarize: readonly ChatProviderMessage[]
  readonly signal?: AbortSignal
  readonly thinkingEffort?: ThinkingSelection
  /**
   * When true, the session has ingested untrusted external output; compaction preserves
   * previously recorded clean constraints without promoting new `session_constraints`.
   */
  readonly untrustedExternalIngested?: boolean
}

/** Direct refusal of a summary request; nothing durable was captured, so no notice applies. */
class CompactionRefused extends Error {}
class CompactionPersistenceFailed extends Error {}
/** The compaction source moved while the summary was being generated. */
class CompactionSourceChanged extends Error {}
/** The session's model profile changed while the summary was being generated. */
class CompactionProfileChanged extends Error {}

type CompactionSource = NonNullable<ReturnType<SessionCompactionStore['getCompactionSource']>>

export interface CompactionRetentionDetails {
  readonly retainedHandles: readonly string[]
  readonly checkpointEventId?: string
}

type SessionCompactorDependencies = {
  runtime: SessionCompactionStore & Pick<SessionStore, 'readSessionTaint'>
  modelProfile: Pick<SessionModelProfile, 'resolveForSession' | 'toProfile'>
  resolveCompactionModel?: () => ModelSelection | undefined
  createTelemetry?: (
    sessionId: string,
    profile: ExecutionProfileSnapshot,
    runId?: string
  ) => TelemetryContext | undefined
  maxSummaryChars?: number
  getExtensionRunner?: () => Promise<ExtensionRunner> | undefined
  getHotCacheContext?: (sessionId: string) => HotCacheCompactionContext | undefined
  /** Optional runtime taint probe for callers whose store does not persist `session_taint`. */
  isSessionUntrusted?: (sessionId: string) => boolean
  /** Backward-compatible callback; optional `details` carries retained scroll handles. */
  onCompacted?: (sessionId: string, details?: CompactionRetentionDetails) => void
}

export interface CompactionAcceptedDetails {
  readonly checkpointEventId: string
  readonly summary: string
  readonly tokensBefore: number
  readonly readFiles: string[]
  readonly modifiedFiles: string[]
  readonly pinnedConstraints: string[]
}

export interface CompactionOptions {
  trigger?: 'manual' | 'auto'
  signal?: AbortSignal
  customInstructions?: string
  keepRecentTokens?: number
  thinkingEffort?: ThinkingSelection
  canRetainTail?: (tail: ChatProviderMessage[], maxSummaryChars: number) => boolean
  /**
   * When true, the session has ingested untrusted external output; compaction preserves
   * previously recorded clean constraints without promoting new `session_constraints`.
   */
  untrustedExternalIngested?: boolean
  /** Optional post-commit observer receiving rich summary and file-operation metadata. */
  onAccepted?: (details: CompactionAcceptedDetails) => void
}

type CompactionOperation = {
  controller: AbortController
  promise: Promise<SessionCompactionOutcome | MidTurnCompactionOutcome>
}

/**
 * One bounded compaction per session. Completed evidence is summarized in order,
 * with provisional checkpoints kept in memory. Only a complete handoff from the
 * frozen source/profile is accepted; failure and cancellation preserve history.
 */
class SessionCompactor {
  private readonly dependencies: SessionCompactorDependencies
  private readonly operations = new Map<string, CompactionOperation>()
  private readonly consecutiveAutoFailures = new Map<string, number>()
  private readonly textGeneration = new TextGeneration()
  private pendingPersistenceFailures: Error[] = []
  private pendingPersistenceFailureCount = 0
  private isDisposed = false
  private readonly maxSummaryChars: number

  constructor(dependencies: SessionCompactorDependencies) {
    this.dependencies = dependencies
    this.maxSummaryChars = dependencies.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS
  }

  /** Whether automatic compaction has tripped the 3-failure circuit breaker for this session. */
  isAutoCompactionCircuitOpen(sessionId: string): boolean {
    return (
      (this.consecutiveAutoFailures.get(sessionId) ?? 0) >= MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES
    )
  }

  hasActiveCompactions(): boolean {
    return this.operations.size > 0
  }

  compact(sessionId: string, options: CompactionOptions = {}): Promise<SessionCompactionOutcome> {
    return this.runExclusive(sessionId, options.trigger ?? 'manual', options.signal, (signal) =>
      this.runOperation(sessionId, signal, options)
    )
  }

  /** The turn controller selects a settled prefix. Recheck tool outcomes under the lease and at commit. */
  compactMidTurn(
    sessionId: string,
    options: MidTurnCompactionOptions
  ): Promise<MidTurnCompactionOutcome> {
    return this.runExclusive(sessionId, 'mid-turn', options.signal, (signal) =>
      this.runMidTurnOperation(sessionId, signal, options)
    )
  }

  private runExclusive<T extends SessionCompactionOutcome | MidTurnCompactionOutcome>(
    sessionId: string,
    kind: 'manual' | 'auto' | 'mid-turn',
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>
  ): Promise<T | UncommittedCompaction> {
    if (this.isDisposed)
      return Promise.reject(new Error('The application is shutting down. Summaries cannot start.'))
    if (this.operations.has(sessionId))
      return Promise.reject(new Error('A summary is already running for this session.'))
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (kind !== 'manual' && this.isAutoCompactionCircuitOpen(sessionId)) {
      return Promise.resolve({
        status: 'failed',
        reason: 'rejected',
        message:
          'Automatic compaction is paused after consecutive failures. Use /compact to retry manually.'
      })
    }
    if (kind === 'mid-turn' && this.dependencies.runtime.hasUnsettledToolOutcomes?.(sessionId)) {
      return Promise.resolve(unsettledTools())
    }
    const controller = new AbortController()
    const abort = (): void => controller.abort(signal?.reason)
    signal?.addEventListener('abort', abort, { once: true })
    const promise = run(controller.signal)
      .catch((error: Error) => {
        if (error instanceof CompactionPersistenceFailed) {
          this.pendingPersistenceFailureCount += 1
          if (this.pendingPersistenceFailures.length < MAX_PERSISTENCE_FAILURE_SAMPLES)
            this.pendingPersistenceFailures.push(
              new Error(error.message.slice(0, MAX_NOTICE_MESSAGE_CHARS))
            )
        }
        throw error
      })
      .finally(() => {
        signal?.removeEventListener('abort', abort)
        if (this.operations.get(sessionId)?.promise === promise) this.operations.delete(sessionId)
      })
    this.operations.set(sessionId, { controller, promise })
    // Shutdown can own the operation after its original caller has stopped waiting.
    void promise.catch(() => {})
    return promise
  }

  /**
   * Aborts the running summary; the returned promise settles once the durable
   * cancellation notice is persisted (or the operation failed otherwise).
   * Cancelling without a running summary is a no-op.
   */
  async cancel(sessionId: string): Promise<void> {
    const operation = this.operations.get(sessionId)
    if (!operation) return
    operation.controller.abort()
    await operation.promise
  }

  /** Whether one summary currently owns this session's per-session gate. */
  isCompacting(sessionId: string): boolean {
    return this.operations.has(sessionId)
  }

  /** Aborts every running summary; each operation then records its durable notice. */
  dispose(): void {
    this.isDisposed = true
    for (const operation of this.operations.values()) operation.controller.abort()
    this.textGeneration.dispose()
  }

  /**
   * Resolves when every running summary has settled, so shutdown can close the
   * database only after notices and checkpoints are durable. Persistence failures
   * survive operation settlement and are reported once per drain, then consumed.
   */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.operations.values()].map((operation) => operation.promise))
    const failures = this.pendingPersistenceFailures
    const failureCount = this.pendingPersistenceFailureCount
    this.pendingPersistenceFailures = []
    this.pendingPersistenceFailureCount = 0
    if (failureCount)
      throw new AggregateError(
        failures,
        `Failed to persist ${failureCount} conversation summary outcomes during shutdown; ${failures.length} error samples retained.`
      )
  }

  private async runOperation(
    sessionId: string,
    signal: AbortSignal,
    options: CompactionOptions
  ): Promise<SessionCompactionOutcome> {
    const { runtime } = this.dependencies
    runtime.beginCompaction(sessionId)
    try {
      const latest = runtime.getCompactionSource(sessionId)
      if (!latest) throw new CompactionRefused('No completed turns are available to summarize yet.')
      if (latest.throughSequence <= runtime.getLatestCheckpointCoverage(sessionId))
        throw new CompactionRefused('No new completed turns are available since the last summary.')
      const source = this.selectSource(
        sessionId,
        latest,
        options.canRetainTail,
        options.keepRecentTokens
      )
      const tokensBefore = estimatePreparedContextTokens(source.messages).estimatedInputTokens
      const capturedProfile = runtime.getDefaultProfile(sessionId)
      let committed: CompactionSummaryResult & {
        checkpointEventId: string
        extensionRunner: ExtensionRunner | undefined
      }
      try {
        const pendingRunner = this.dependencies.getExtensionRunner?.()
        const extensionRunner = pendingRunner
          ? await waitForSetup(signal, pendingRunner)
          : undefined
        signal.throwIfAborted()

        let extensionCustomInstructions: string | undefined
        if (extensionRunner) {
          const beforeCompact = await waitForSetup(
            signal,
            extensionRunner.runBeforeCompact({
              sessionId,
              messageCount: source.messages.length,
              estimatedTokens: tokensBefore
            })
          )
          signal.throwIfAborted()
          if (beforeCompact.cancel) {
            this.recordNotice(
              sessionId,
              source,
              'cancelled',
              'The conversation summary was cancelled by an extension.'
            )
            return { status: 'cancelled' }
          }
          extensionCustomInstructions = beforeCompact.customInstructions
        }
        const combinedInstructions = [
          options.customInstructions?.trim(),
          extensionCustomInstructions?.trim()
        ]
          .filter((entry): entry is string => Boolean(entry))
          .join('\n\n')
        const prepared = this.prepareSummary(sessionId, capturedProfile, options, {
          messages: source.messages,
          signal,
          customInstructions: combinedInstructions || undefined
        })
        const result = await generateCompactionSummary(prepared.input)
        signal.throwIfAborted()
        this.assertSourceUnchanged(sessionId, latest)
        prepared.checkProfile()
        signal.throwIfAborted()
        const { checkpointEventId } = runtime.acceptContextCheckpoint({
          sessionId,
          summary: result.summary,
          trigger: options.trigger ?? 'manual',
          coverage: { throughSequence: source.throughSequence },
          sourceDigest: source.sourceDigest
        })
        prepared.persistConstraints(result.hardConstraints)
        committed = { ...result, checkpointEventId, extensionRunner }
      } catch (error) {
        if (error instanceof CompactionPersistenceFailed) throw error
        return this.settleFailure(
          sessionId,
          source,
          signal,
          error instanceof Error
            ? error
            : new Error('The summary could not be generated. Try summarizing again.'),
          options.trigger ?? 'manual'
        )
      }
      // Once the checkpoint is committed, post-commit observers must not settle a failure notice.
      this.consecutiveAutoFailures.delete(sessionId)
      try {
        options.onAccepted?.({
          checkpointEventId: committed.checkpointEventId,
          summary: committed.summary,
          tokensBefore,
          readFiles: committed.fileOps.readFiles,
          modifiedFiles: committed.fileOps.modifiedFiles,
          pinnedConstraints: committed.pinnedConstraints
        })
      } catch {
        // Ignore post-commit observer errors so the accepted checkpoint remains authoritative.
      }
      try {
        this.dependencies.onCompacted?.(sessionId, {
          retainedHandles: committed.retainedObservationHandles ?? [],
          checkpointEventId: committed.checkpointEventId
        })
      } catch {
        // Ignore post-commit observer errors so the accepted checkpoint remains authoritative.
      }
      if (committed.extensionRunner) {
        await committed.extensionRunner.runAfterCompact({
          sessionId,
          summary: committed.summary,
          readFiles: committed.fileOps.readFiles,
          modifiedFiles: committed.fileOps.modifiedFiles
        })
      }
      return { status: 'accepted', checkpointEventId: committed.checkpointEventId }
    } finally {
      runtime.endCompaction(sessionId)
    }
  }

  private async runMidTurnOperation(
    sessionId: string,
    signal: AbortSignal,
    options: MidTurnCompactionOptions
  ): Promise<MidTurnCompactionOutcome> {
    const { runtime } = this.dependencies
    if (runtime.beginMidTurnCompaction) runtime.beginMidTurnCompaction(sessionId)
    else runtime.beginCompaction(sessionId)
    try {
      if (runtime.hasUnsettledToolOutcomes?.(sessionId)) return unsettledTools()
      const latestCompleted = runtime.getCompactionSource(sessionId)
      const capturedProfile = runtime.getDefaultProfile(sessionId)
      try {
        const prepared = this.prepareSummary(sessionId, capturedProfile, options, {
          messages: options.messagesToSummarize,
          signal
        })
        const { summary, hardConstraints, retainedObservationHandles } =
          await generateCompactionSummary(prepared.input)
        signal.throwIfAborted()
        prepared.checkProfile()
        if (runtime.hasUnsettledToolOutcomes?.(sessionId)) {
          throw new Error(
            'Mid-turn compaction aborted because a tool outcome became unknown before commit.'
          )
        }
        signal.throwIfAborted()

        let checkpointEventId: string | undefined
        if (
          latestCompleted &&
          latestCompleted.throughSequence > runtime.getLatestCheckpointCoverage(sessionId)
        ) {
          this.assertSourceUnchanged(sessionId, latestCompleted)
          const checkpoint = {
            sessionId,
            summary,
            trigger: 'auto' as const,
            coverage: { throughSequence: latestCompleted.throughSequence },
            sourceDigest: latestCompleted.sourceDigest
          }
          const accepted = runtime.acceptMidTurnContextCheckpoint
            ? runtime.acceptMidTurnContextCheckpoint(checkpoint)
            : runtime.acceptContextCheckpoint(checkpoint)
          checkpointEventId = accepted.checkpointEventId
        }

        if (runtime.recordContextFold) {
          const range = runtime.resolveFoldSequenceRange?.(sessionId)
          if (range) {
            try {
              runtime.recordContextFold({
                sessionId,
                startSequence: range.startSequence,
                endSequence: range.endSequence,
                summary: `[mid-turn-compaction] ${summary}`,
                retainedHandles: retainedObservationHandles
              })
            } catch {
              // Best-effort fold mirror; working compaction stays valid.
            }
          }
        }

        prepared.persistConstraints(hardConstraints)
        this.consecutiveAutoFailures.delete(sessionId)
        const outcome: MidTurnCompactionOutcome = {
          status: 'accepted',
          summary,
          retainedObservationHandles: retainedObservationHandles ?? []
        }
        if (checkpointEventId !== undefined) outcome.checkpointEventId = checkpointEventId
        return outcome
      } catch (error) {
        if (error instanceof CompactionPersistenceFailed) throw error
        return this.settleFailure(
          sessionId,
          latestCompleted,
          signal,
          error instanceof Error
            ? error
            : new Error('The mid-turn summary could not be generated.'),
          'auto'
        )
      }
    } finally {
      runtime.endCompaction(sessionId)
    }
  }

  private prepareSummary(
    sessionId: string,
    capturedProfile: ExecutionProfileSnapshot | null,
    options: Pick<CompactionOptions, 'thinkingEffort' | 'untrustedExternalIngested'> & {
      runId?: string
    },
    request: Pick<CompactionSummaryInput, 'messages' | 'signal' | 'customInstructions'>
  ) {
    const { runtime, modelProfile } = this.dependencies
    const override = this.dependencies.resolveCompactionModel?.()
    const selection = override ?? modelProfile.resolveForSession(sessionId)
    if (!selection.provider || !selection.configuration || !selection.modelEntryId)
      throw new Error('Select an enabled model for this session before summarizing.')
    const providerProfile = modelProfile.toProfile(
      selection.configuration,
      selection.modelEntryId,
      'none'
    )
    const checkProfile = (): void =>
      this.assertProfileUnchanged(sessionId, capturedProfile, providerProfile)
    // A separate summary model or custom prompt cannot reuse the live provider's prefix.
    const hotCacheContext =
      request.customInstructions || override
        ? undefined
        : this.dependencies.getHotCacheContext?.(sessionId)
    const untrustedBefore = this.isUntrustedSession(sessionId, options.untrustedExternalIngested)
    const storedConstraints =
      runtime
        .listConstraints?.(sessionId)
        .filter((entry) => entry.kind === 'constraint')
        .map((entry) => entry.content) ?? []
    const input: CompactionSummaryInput = {
      ...request,
      telemetry: this.dependencies.createTelemetry?.(sessionId, providerProfile, options.runId),
      textGeneration: this.textGeneration,
      provider: selection.provider,
      modelInputBudget: modelInputBudget(selection.configuration),
      maxSummaryChars: this.maxSummaryChars,
      priorPinnedConstraints: storedConstraints.length > 0 ? storedConstraints : undefined,
      thinkingEffort: resolveCompactionThinkingEffort(
        options.thinkingEffort ?? capturedProfile?.thinkingEffort
      ),
      hotCacheContext,
      onBeforeBatch: (batchIndex) => {
        // A model change during an earlier batch must prevent further dispatch.
        if (batchIndex > 0) checkProfile()
      }
    }
    // Check taint on both sides of generation before promoting any new durable rule.
    const persistConstraints = (hardConstraints: readonly string[]): void => {
      if (
        untrustedBefore ||
        this.isUntrustedSession(sessionId, options.untrustedExternalIngested) ||
        !runtime.recordConstraint ||
        !hardConstraints.length
      )
        return
      const existing = new Set(storedConstraints)
      for (const content of hardConstraints) {
        if (existing.has(content)) continue
        existing.add(content)
        try {
          runtime.recordConstraint({ sessionId, kind: 'constraint', content })
        } catch {
          // Best-effort constraint pinning cannot invalidate an accepted summary.
        }
      }
    }
    return { input, checkProfile, persistConstraints }
  }

  /**
   * Monotonic fail-closed check for whether untrusted external output has entered this
   * session via explicit caller options, runtime probe, or persisted `session_taint`.
   */
  private isUntrustedSession(sessionId: string, explicitUntrusted?: boolean): boolean {
    if (explicitUntrusted === true) return true
    try {
      if (this.dependencies.isSessionUntrusted?.(sessionId) === true) return true
    } catch {
      return true
    }
    try {
      if (this.dependencies.runtime.readSessionTaint?.(sessionId)?.untrustedExternalIngested) {
        return true
      }
    } catch {
      return true
    }
    return false
  }

  /** Preview the same complete-turn boundary that compaction rechecks under its lease. */
  selectSource(
    sessionId: string,
    latest: CompactionSource,
    canRetainTail: CompactionOptions['canRetainTail'],
    keepRecentTokens?: number
  ): CompactionSource {
    if (keepRecentTokens === 0) return latest
    const previous = this.dependencies.runtime.getCompactionSource(sessionId, {
      beforeSequence: latest.throughSequence
    })
    if (
      !previous ||
      previous.throughSequence >= latest.throughSequence ||
      previous.throughSequence <= this.dependencies.runtime.getLatestCheckpointCoverage(sessionId)
    )
      return latest
    // Boundaries come from completed turns, so the retained suffix includes whole
    // API rounds, signed reasoning and paired calls/results. Never split a round.
    const maxRetainedTokens =
      keepRecentTokens !== undefined && Number.isFinite(keepRecentTokens) && keepRecentTokens > 0
        ? keepRecentTokens
        : MAX_RETAINED_TURN_TOKENS
    const tail = latest.messages.slice(previous.messages.length)
    return tail.length &&
      estimatePreparedContextTokens(tail).estimatedInputTokens <= maxRetainedTokens &&
      (!canRetainTail || canRetainTail(tail, this.maxSummaryChars))
      ? previous
      : latest
  }

  private assertSourceUnchanged(sessionId: string, captured: CompactionSource): void {
    const current = this.dependencies.runtime.getCompactionSource(sessionId)
    if (
      !current ||
      current.throughSequence !== captured.throughSequence ||
      current.sourceDigest !== captured.sourceDigest ||
      JSON.stringify(current.messages) !== JSON.stringify(captured.messages)
    )
      throw new CompactionSourceChanged(
        'The conversation changed while the summary was being generated. Start the summary again to cover the latest turns.'
      )
  }

  private assertProfileUnchanged(
    sessionId: string,
    captured: ExecutionProfileSnapshot | null,
    providerProfile: ExecutionProfileSnapshot
  ): void {
    const current = this.dependencies.runtime.getDefaultProfile(sessionId)
    if (JSON.stringify(current) !== JSON.stringify(captured))
      throw new CompactionProfileChanged(
        'The session model changed while the summary was being generated. Start the summary again.'
      )
    const { configuration, modelEntryId } =
      this.dependencies.resolveCompactionModel?.() ??
      this.dependencies.modelProfile.resolveForSession(sessionId)
    if (
      !configuration ||
      !modelEntryId ||
      JSON.stringify(providerProfile) !==
        JSON.stringify(
          this.dependencies.modelProfile.toProfile(configuration, modelEntryId, 'none')
        )
    )
      throw new CompactionProfileChanged(
        'The provider configuration changed during summary generation. Start the summary again.'
      )
  }

  private settleFailure(
    sessionId: string,
    source: CompactionSource | null,
    signal: AbortSignal,
    error: Error,
    trigger: 'manual' | 'auto'
  ): UncommittedCompaction {
    // Cancellation wins over a concurrent failure. Mid-turn summaries may have no
    // completed source for a durable notice yet.
    if (signal.aborted) {
      if (source)
        this.recordNotice(sessionId, source, 'cancelled', 'The conversation summary was cancelled.')
      return { status: 'cancelled' }
    }
    const failure = toCompactionFailure(error)
    if (source) this.recordNotice(sessionId, source, failure.reason, failure.message)
    if (trigger === 'auto') {
      this.recordAutoCompactionFailure(sessionId)
    }
    return { status: 'failed', reason: failure.reason, message: failure.message }
  }

  private recordAutoCompactionFailure(sessionId: string): void {
    const next = (this.consecutiveAutoFailures.get(sessionId) ?? 0) + 1
    if (this.consecutiveAutoFailures.has(sessionId)) {
      this.consecutiveAutoFailures.delete(sessionId)
    } else if (this.consecutiveAutoFailures.size >= MAX_TRACKED_CIRCUIT_SESSIONS) {
      const oldest = this.consecutiveAutoFailures.keys().next().value
      if (oldest !== undefined) this.consecutiveAutoFailures.delete(oldest)
    }
    this.consecutiveAutoFailures.set(sessionId, next)
  }

  private recordNotice(
    sessionId: string,
    source: CompactionSource,
    reason: CompactionNoticeReason,
    message: string
  ): void {
    try {
      this.dependencies.runtime.recordCompactionNotice({
        sessionId,
        coverage: { throughSequence: source.throughSequence },
        sourceDigest: source.sourceDigest,
        reason,
        message: message.slice(0, MAX_NOTICE_MESSAGE_CHARS)
      })
    } catch (error) {
      throw new CompactionPersistenceFailed(
        error instanceof Error
          ? error.message
          : 'Failed to persist the conversation summary outcome.',
        { cause: error }
      )
    }
  }
}

function unsettledTools(): UncommittedCompaction {
  return {
    status: 'failed',
    reason: 'rejected',
    message: 'Mid-turn compaction cannot run while tool outcomes remain unknown or unsettled.'
  }
}

type CompactionFailure = { reason: CompactionFailureReason; message: string }
function toCompactionFailure(error: Error): CompactionFailure {
  if (error instanceof CompactionSourceChanged)
    return { reason: 'source_changed', message: error.message }
  if (error instanceof CompactionProfileChanged)
    return { reason: 'profile_changed', message: error.message }
  if (error instanceof ProviderInputLimitExceeded)
    return { reason: 'rejected', message: error.message }
  if (error instanceof TextGenerationRejected)
    return {
      reason: 'rejected',
      message:
        error.reason === 'empty'
          ? 'The model returned an empty summary. Try summarizing again.'
          : `The conversation summary was rejected. ${error.message}`
    }
  return {
    reason: 'failed',
    message:
      error instanceof Error && error.message
        ? error.message
        : 'The summary could not be generated. Try summarizing again.'
  }
}

export {
  CompactionPersistenceFailed,
  CompactionRefused,
  MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES,
  SessionCompactor
}
