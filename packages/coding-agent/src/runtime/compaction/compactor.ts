import { type TelemetryContext, TextGeneration, TextGenerationRejected } from '@mico/agent-core'
import type { ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import type { ExecutionProfileSnapshot } from '@mico/protocol'
import * as z from 'zod'
import { extractTypedConstraints } from '../../context/compaction/constraint-triage'
import { MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES } from '../../context/compaction/economics'
import {
  parseEvictionLandmarksSection,
  parseFileOperationsSection,
  parsePinnedConstraintsSection,
  parseVerifiedDeadEndsSection,
  type SerializedFileOperations
} from '../../context/compaction/section-parsers'
import {
  DEFAULT_MAX_SUMMARY_CHARS,
  generateCompactionSummary,
  type HotCacheCompactionContext
} from '../../context/compaction/summarizer'
import { estimatePreparedContextTokens } from '../../context/context-estimator'
import { toProviderCheckpointContext } from '../../context/provider-messages'
import type { ExtensionRunner } from '../../extensions/runner'
import { ProviderInputLimitExceeded } from '../../context/compaction/text-input'
import { modelInputBudget, type SessionModelProfile } from '../../models/model-profile'
import type { ModelSelection } from '../../models/model-selection'
import type { CompactionNoticeReason, SessionCompactionStore, SessionStore } from '../../ports'

const MAX_NOTICE_MESSAGE_CHARS = 2_000
const MAX_PERSISTENCE_FAILURE_SAMPLES = 10
const MAX_RETAINED_TURN_TOKENS = 8_000
const MAX_TRACKED_CIRCUIT_SESSIONS = 1_024
const CheckpointSummarySchema = z.string()
const CHECKPOINT_CONTEXT_PREFIX = (() => {
  const sample = toProviderCheckpointContext('')
  const part = sample.parts[0]
  return part?.type === 'text' ? part.text.slice(0, -2) : ''
})()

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

function extractPriorFileOperations(
  messages: readonly ChatProviderMessage[]
): SerializedFileOperations | undefined {
  if (!CHECKPOINT_CONTEXT_PREFIX) return undefined
  const read = new Set<string>()
  const modified = new Set<string>()

  for (const message of messages) {
    if (message.role !== 'user') continue
    for (const part of message.parts) {
      if (part.type !== 'text' || !part.text.startsWith(CHECKPOINT_CONTEXT_PREFIX)) continue
      const encoded = part.text.slice(CHECKPOINT_CONTEXT_PREFIX.length)
      try {
        const parsed = CheckpointSummarySchema.safeParse(JSON.parse(encoded))
        if (!parsed.success) continue
        const ops = parseFileOperationsSection(parsed.data)
        for (const filePath of ops.readFiles) read.add(filePath)
        for (const filePath of ops.modifiedFiles) modified.add(filePath)
      } catch {
        // Ignore malformed checkpoint payloads and rely on tool-call extraction.
      }
    }
  }

  if (read.size === 0 && modified.size === 0) return undefined
  const modifiedFiles = [...modified].sort()
  const readFiles = [...read].filter((filePath) => !modified.has(filePath)).sort()
  return { readFiles, modifiedFiles }
}

function extractPriorSectionItems(
  messages: readonly ChatProviderMessage[],
  parser: (checkpointSummary: string) => string[]
): string[] | undefined {
  if (!CHECKPOINT_CONTEXT_PREFIX) return undefined
  const items: string[] = []
  const seen = new Set<string>()

  for (const message of messages) {
    if (message.role !== 'user') continue
    for (const part of message.parts) {
      if (part.type !== 'text' || !part.text.startsWith(CHECKPOINT_CONTEXT_PREFIX)) continue
      const encoded = part.text.slice(CHECKPOINT_CONTEXT_PREFIX.length)
      try {
        const parsed = CheckpointSummarySchema.safeParse(JSON.parse(encoded))
        if (!parsed.success) continue
        for (const item of parser(parsed.data)) {
          if (!seen.has(item)) {
            seen.add(item)
            items.push(item)
          }
        }
      } catch {
        // Ignore malformed checkpoint payloads.
      }
    }
  }

  return items.length > 0 ? items : undefined
}

function extractPriorPinnedConstraints(
  messages: readonly ChatProviderMessage[]
): string[] | undefined {
  return extractPriorSectionItems(messages, parsePinnedConstraintsSection)
}

function extractPriorEvictionLandmarks(
  messages: readonly ChatProviderMessage[]
): string[] | undefined {
  return extractPriorSectionItems(messages, parseEvictionLandmarksSection)
}

function extractPriorVerifiedDeadEnds(
  messages: readonly ChatProviderMessage[]
): string[] | undefined {
  return extractPriorSectionItems(messages, parseVerifiedDeadEndsSection)
}

export type CompactionFailureReason = Exclude<CompactionNoticeReason, 'cancelled'>

/**
 * What one manual summary operation ended as. `accepted` carries the durable
 * checkpoint id; `cancelled` and `failed` outcomes are recorded as durable
 * compaction notices before the outcome reaches the caller.
 */
export type SessionCompactionOutcome =
  | { status: 'accepted'; checkpointEventId: string }
  | { status: 'cancelled' }
  | { status: 'failed'; reason?: CompactionFailureReason; message: string }

export type MidTurnCompactionOutcome =
  | {
      status: 'accepted'
      summary: string
      retainedObservationHandles: readonly string[]
      checkpointEventId?: string
    }
  | { status: 'cancelled' }
  | { status: 'failed'; reason?: CompactionFailureReason; message: string }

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
  /** Per-session Claude Code 5-Tier circuit breaker for automatic compaction failures. */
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
    if (this.isDisposed)
      return Promise.reject(new Error('The application is shutting down. Summaries cannot start.'))
    if (this.operations.has(sessionId))
      return Promise.reject(new Error('A summary is already running for this session.'))
    if (options.signal?.aborted) return Promise.reject(options.signal.reason)
    if (options.trigger === 'auto' && this.isAutoCompactionCircuitOpen(sessionId)) {
      return Promise.resolve({
        status: 'failed',
        reason: 'rejected',
        message:
          'Automatic compaction is paused after consecutive failures. Use /compact to retry manually.'
      })
    }
    const controller = new AbortController()
    const abort = (): void => controller.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', abort, { once: true })
    const execution = this.runOperation(sessionId, controller, options)
    const promise = execution
      .catch((error: Error) => {
        if (error instanceof CompactionPersistenceFailed) {
          this.pendingPersistenceFailureCount += 1
          if (this.pendingPersistenceFailures.length < MAX_PERSISTENCE_FAILURE_SAMPLES)
            this.pendingPersistenceFailures = [
              ...this.pendingPersistenceFailures,
              new Error(error.message.slice(0, MAX_NOTICE_MESSAGE_CHARS))
            ]
        }
        throw error
      })
      .finally(() => {
        options.signal?.removeEventListener('abort', abort)
        if (this.operations.get(sessionId)?.promise === promise) this.operations.delete(sessionId)
      })
    this.operations.set(sessionId, { controller, promise })
    // The caller receives the rejecting promise; this observer only prevents an
    // unhandled rejection when shutdown owns the outstanding operation instead.
    void promise.catch(() => {})
    return promise
  }

  /**
   * Desktop mid-turn durable compaction (`CompactionTurnAdmission.tla`):
   * runs at most once per active turn after tool calls settle (`!hasUnsettledToolOutcomes`),
   * acquires the per-session compaction lease so manual compaction and session deletion
   * stay strictly mutually exclusive, commits any settled completed-turn checkpoint plus
   * durable mid-turn fold & constraints, and releases the lease on every exit path.
   */
  compactMidTurn(
    sessionId: string,
    options: MidTurnCompactionOptions
  ): Promise<MidTurnCompactionOutcome> {
    if (this.isDisposed)
      return Promise.reject(new Error('The application is shutting down. Summaries cannot start.'))
    if (this.operations.has(sessionId))
      return Promise.reject(new Error('A summary is already running for this session.'))
    if (options.signal?.aborted) return Promise.reject(options.signal.reason)
    if (this.isAutoCompactionCircuitOpen(sessionId)) {
      return Promise.resolve({
        status: 'failed',
        reason: 'rejected',
        message:
          'Automatic compaction is paused after consecutive failures. Use /compact to retry manually.'
      })
    }
    if (this.dependencies.runtime.hasUnsettledToolOutcomes?.(sessionId)) {
      return Promise.resolve({
        status: 'failed',
        reason: 'rejected',
        message: 'Mid-turn compaction cannot run while tool outcomes remain unknown or unsettled.'
      })
    }
    const controller = new AbortController()
    const abort = (): void => controller.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', abort, { once: true })
    const execution = this.runMidTurnOperation(sessionId, controller, options)
    const promise = execution
      .catch((error: Error) => {
        if (error instanceof CompactionPersistenceFailed) {
          this.pendingPersistenceFailureCount += 1
          if (this.pendingPersistenceFailures.length < MAX_PERSISTENCE_FAILURE_SAMPLES)
            this.pendingPersistenceFailures = [
              ...this.pendingPersistenceFailures,
              new Error(error.message.slice(0, MAX_NOTICE_MESSAGE_CHARS))
            ]
        }
        throw error
      })
      .finally(() => {
        options.signal?.removeEventListener('abort', abort)
        if (this.operations.get(sessionId)?.promise === promise) this.operations.delete(sessionId)
      })
    this.operations.set(sessionId, { controller, promise })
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
    controller: AbortController,
    options: CompactionOptions
  ): Promise<SessionCompactionOutcome> {
    const signal = controller.signal
    this.dependencies.runtime.beginCompaction(sessionId)
    try {
      const latest = this.dependencies.runtime.getCompactionSource(sessionId)
      if (!latest) throw new CompactionRefused('No completed turns are available to summarize yet.')
      if (
        latest.throughSequence <= this.dependencies.runtime.getLatestCheckpointCoverage(sessionId)
      )
        throw new CompactionRefused('No new completed turns are available since the last summary.')
      const source = this.selectSource(
        sessionId,
        latest,
        options.canRetainTail,
        options.keepRecentTokens
      )
      const tokensBefore = estimatePreparedContextTokens(source.messages).estimatedInputTokens
      const capturedProfile = this.dependencies.runtime.getDefaultProfile(sessionId)
      let committed:
        | {
            checkpointEventId: string
            summary: string
            fileOps: SerializedFileOperations
            pinnedConstraints: string[]
            retainedObservationHandles: string[] | undefined
            extensionRunner: ExtensionRunner | undefined
          }
        | undefined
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
        const customInstructions = combinedInstructions || undefined

        const override = this.dependencies.resolveCompactionModel?.()
        const selection = override ?? this.dependencies.modelProfile.resolveForSession(sessionId)
        if (!selection.provider || !selection.configuration || !selection.modelEntryId)
          throw new Error('Select an enabled model for this session before summarizing.')
        const providerProfile = this.dependencies.modelProfile.toProfile(
          selection.configuration,
          selection.modelEntryId,
          'none'
        )
        const checkProfile = (): void =>
          this.assertProfileUnchanged(sessionId, capturedProfile, providerProfile)
        // A separate summary model must never inherit the live provider's cached prefix.
        const hotCacheContext =
          customInstructions || override
            ? undefined
            : this.dependencies.getHotCacheContext?.(sessionId)
        const untrustedBefore = this.isUntrustedSession(
          sessionId,
          options.untrustedExternalIngested
        )
        const priorPinnedConstraints = extractPriorPinnedConstraints(source.messages)
        const storedConstraintTexts =
          this.dependencies.runtime
            .listConstraints?.(sessionId)
            .filter((entry) => entry.kind === 'constraint')
            .map((entry) => entry.content) ?? []
        const mergedPriorConstraints =
          storedConstraintTexts.length > 0 || priorPinnedConstraints?.length
            ? [...new Set([...storedConstraintTexts, ...(priorPinnedConstraints ?? [])])]
            : undefined
        // Guard against indirect prompt injection escalating across compaction boundaries
        // (arXiv:2611.32194 & arXiv:2609.01222): tainted sessions preserve existing clean
        // constraints without extracting or persisting new `session_constraints`.
        const typedConstraints = untrustedBefore
          ? []
          : extractTypedConstraints(source.messages, {
              prior: mergedPriorConstraints
            })
        const compactionThinkingEffort = resolveCompactionThinkingEffort(
          options.thinkingEffort ?? capturedProfile?.thinkingEffort
        )
        const { summary, fileOps, pinnedConstraints, retainedObservationHandles } =
          await generateCompactionSummary({
            telemetry: this.dependencies.createTelemetry?.(sessionId, providerProfile),
            textGeneration: this.textGeneration,
            provider: selection.provider,
            modelInputBudget: modelInputBudget(selection.configuration),
            messages: source.messages,
            signal,
            maxSummaryChars: this.maxSummaryChars,
            priorFileOps: extractPriorFileOperations(source.messages),
            priorPinnedConstraints: mergedPriorConstraints,
            priorEvictionLandmarks: extractPriorEvictionLandmarks(source.messages),
            priorVerifiedDeadEnds: extractPriorVerifiedDeadEnds(source.messages),
            customInstructions,
            thinkingEffort: compactionThinkingEffort,
            hotCacheContext,
            onBeforeBatch: (batchIndex) => {
              // An earlier batch or overflow can yield long enough for the user to
              // switch providers. Do not send any more evidence to the old selection.
              if (batchIndex > 0) checkProfile()
            }
          })
        signal.throwIfAborted()
        this.assertSourceUnchanged(sessionId, latest)
        checkProfile()
        signal.throwIfAborted()
        const { checkpointEventId } = this.dependencies.runtime.acceptContextCheckpoint({
          sessionId,
          summary,
          trigger: options.trigger ?? 'manual',
          coverage: { throughSequence: source.throughSequence },
          sourceDigest: source.sourceDigest
        })
        // Persist newly discovered durable constraints into MVCC constraint storage so
        // they stay quarantined outside lossy checkpoints across future compactions.
        // Never promote new constraints if untrusted external output has tainted the session.
        if (
          !untrustedBefore &&
          !this.isUntrustedSession(sessionId, options.untrustedExternalIngested) &&
          this.dependencies.runtime.recordConstraint &&
          typedConstraints.length > 0
        ) {
          const existingSet = new Set(storedConstraintTexts)
          for (const item of typedConstraints) {
            if (item.kind === 'constraint' && !existingSet.has(item.text)) {
              existingSet.add(item.text)
              try {
                this.dependencies.runtime.recordConstraint({
                  sessionId,
                  kind: 'constraint',
                  content: item.text
                })
              } catch {
                // Best-effort durable constraint pinning never invalidates an accepted checkpoint.
              }
            }
          }
        }
        committed = {
          checkpointEventId,
          summary,
          fileOps,
          pinnedConstraints,
          retainedObservationHandles,
          extensionRunner
        }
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
      this.dependencies.runtime.endCompaction(sessionId)
    }
  }

  private async runMidTurnOperation(
    sessionId: string,
    controller: AbortController,
    options: MidTurnCompactionOptions
  ): Promise<MidTurnCompactionOutcome> {
    const signal = controller.signal
    const acquireLease = this.dependencies.runtime.beginMidTurnCompaction
      ? () => this.dependencies.runtime.beginMidTurnCompaction?.(sessionId)
      : () => this.dependencies.runtime.beginCompaction(sessionId)
    acquireLease()
    try {
      if (this.dependencies.runtime.hasUnsettledToolOutcomes?.(sessionId)) {
        return {
          status: 'failed',
          reason: 'rejected',
          message: 'Mid-turn compaction cannot run while tool outcomes remain unknown or unsettled.'
        }
      }
      const latestCompleted = this.dependencies.runtime.getCompactionSource(sessionId)
      const capturedProfile = this.dependencies.runtime.getDefaultProfile(sessionId)
      try {
        const override = this.dependencies.resolveCompactionModel?.()
        const selection = override ?? this.dependencies.modelProfile.resolveForSession(sessionId)
        if (!selection.provider || !selection.configuration || !selection.modelEntryId) {
          throw new Error('Select an enabled model for this session before summarizing.')
        }
        const providerProfile = this.dependencies.modelProfile.toProfile(
          selection.configuration,
          selection.modelEntryId,
          'none'
        )
        const checkProfile = (): void =>
          this.assertProfileUnchanged(sessionId, capturedProfile, providerProfile)
        const hotCacheContext = override
          ? undefined
          : this.dependencies.getHotCacheContext?.(sessionId)
        const untrustedBefore = this.isUntrustedSession(
          sessionId,
          options.untrustedExternalIngested
        )
        const priorPinnedConstraints = extractPriorPinnedConstraints(options.messagesToSummarize)
        const storedConstraintTexts =
          this.dependencies.runtime
            .listConstraints?.(sessionId)
            .filter((entry) => entry.kind === 'constraint')
            .map((entry) => entry.content) ?? []
        const mergedPriorConstraints =
          storedConstraintTexts.length > 0 || priorPinnedConstraints?.length
            ? [...new Set([...storedConstraintTexts, ...(priorPinnedConstraints ?? [])])]
            : undefined
        const typedConstraints = untrustedBefore
          ? []
          : extractTypedConstraints(options.messagesToSummarize, {
              prior: mergedPriorConstraints
            })

        const compactionThinkingEffort = resolveCompactionThinkingEffort(
          options.thinkingEffort ?? capturedProfile?.thinkingEffort
        )
        const { summary, retainedObservationHandles } = await generateCompactionSummary({
          telemetry: this.dependencies.createTelemetry?.(sessionId, providerProfile, options.runId),
          textGeneration: this.textGeneration,
          provider: selection.provider,
          modelInputBudget: modelInputBudget(selection.configuration),
          messages: options.messagesToSummarize,
          signal,
          maxSummaryChars: this.maxSummaryChars,
          priorFileOps: extractPriorFileOperations(options.messagesToSummarize),
          priorPinnedConstraints: mergedPriorConstraints,
          priorEvictionLandmarks: extractPriorEvictionLandmarks(options.messagesToSummarize),
          priorVerifiedDeadEnds: extractPriorVerifiedDeadEnds(options.messagesToSummarize),
          thinkingEffort: compactionThinkingEffort,
          hotCacheContext,
          onBeforeBatch: (batchIndex) => {
            if (batchIndex > 0) checkProfile()
          }
        })
        signal.throwIfAborted()
        checkProfile()
        if (this.dependencies.runtime.hasUnsettledToolOutcomes?.(sessionId)) {
          throw new Error(
            'Mid-turn compaction aborted because a tool outcome became unknown before commit.'
          )
        }
        signal.throwIfAborted()

        let checkpointEventId: string | undefined
        if (
          latestCompleted &&
          latestCompleted.throughSequence >
            this.dependencies.runtime.getLatestCheckpointCoverage(sessionId)
        ) {
          this.assertSourceUnchanged(sessionId, latestCompleted)
          const acceptFn = this.dependencies.runtime.acceptMidTurnContextCheckpoint
            ? (input: {
                sessionId: string
                summary: string
                trigger: 'manual' | 'auto'
                coverage: { throughSequence: number }
                sourceDigest: string
              }) => this.dependencies.runtime.acceptMidTurnContextCheckpoint?.(input)
            : (input: {
                sessionId: string
                summary: string
                trigger: 'manual' | 'auto'
                coverage: { throughSequence: number }
                sourceDigest: string
              }) => this.dependencies.runtime.acceptContextCheckpoint(input)
          const accepted = acceptFn({
            sessionId,
            summary,
            trigger: 'auto',
            coverage: { throughSequence: latestCompleted.throughSequence },
            sourceDigest: latestCompleted.sourceDigest
          })
          checkpointEventId = accepted?.checkpointEventId
        }

        if (this.dependencies.runtime.recordContextFold) {
          const range = this.dependencies.runtime.resolveFoldSequenceRange?.(sessionId)
          if (range) {
            try {
              this.dependencies.runtime.recordContextFold({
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

        if (
          !untrustedBefore &&
          !this.isUntrustedSession(sessionId, options.untrustedExternalIngested) &&
          this.dependencies.runtime.recordConstraint &&
          typedConstraints.length > 0
        ) {
          const existingSet = new Set(storedConstraintTexts)
          for (const item of typedConstraints) {
            if (item.kind === 'constraint' && !existingSet.has(item.text)) {
              existingSet.add(item.text)
              try {
                this.dependencies.runtime.recordConstraint({
                  sessionId,
                  kind: 'constraint',
                  content: item.text
                })
              } catch {
                // Best-effort durable constraint pinning.
              }
            }
          }
        }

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
        const err =
          error instanceof Error ? error : new Error('The mid-turn summary could not be generated.')
        if (signal.aborted) {
          if (latestCompleted) {
            this.recordNotice(
              sessionId,
              latestCompleted,
              'cancelled',
              'The conversation summary was cancelled.'
            )
          }
          return { status: 'cancelled' }
        }
        const failure = toCompactionFailure(err)
        if (latestCompleted) {
          this.recordNotice(sessionId, latestCompleted, failure.reason, failure.message)
        }
        this.recordAutoCompactionFailure(sessionId)
        return { status: 'failed', reason: failure.reason, message: failure.message }
      }
    } finally {
      this.dependencies.runtime.endCompaction(sessionId)
    }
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
    source: CompactionSource,
    signal: AbortSignal,
    error: Error,
    trigger: 'manual' | 'auto'
  ): SessionCompactionOutcome {
    // Cancel wins even after an awaited failure: an aborted signal always
    // settles as a durable cancellation, whatever the underlying error was.
    if (signal.aborted) {
      this.recordNotice(sessionId, source, 'cancelled', 'The conversation summary was cancelled.')
      return { status: 'cancelled' }
    }
    const failure = toCompactionFailure(error)
    this.recordNotice(sessionId, source, failure.reason, failure.message)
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
