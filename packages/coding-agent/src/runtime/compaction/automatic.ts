import type { CacheRetention, ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import {
  MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES,
  resolveCacheWriteReadRatio,
  shouldTriggerCompaction,
  type CompactionEconomicsInput,
  type ShouldTriggerCompactionInput
} from '../../context/compaction/cut-point'
import { estimatePreparedContextTokens } from '../../context/context-estimator'
import { toProviderCheckpointContext } from '../../context/provider-messages'
import type { SessionCompactor } from './compactor'
import type { SessionCompactionReadStore, SessionStore } from '../../session/session-store'
import { ContextAdmissionError, ContextBudgetExceeded } from '../turn/failure'

interface PendingContextOptions {
  sessionId: string
  budget: number | false
  autoCompactionPercent?: number | false
  captured: {
    estimate: (replay: ChatProviderMessage[], thinkingEffort: ThinkingSelection) => number
  }
  replay: () => ReturnType<SessionStore['previewTurn']>['replayMessages']
  runtime: SessionCompactionReadStore
  compactor:
    | (Pick<SessionCompactor, 'compact'> &
        Partial<Pick<SessionCompactor, 'isAutoCompactionCircuitOpen'>>)
    | undefined
  thinkingEffort: ThinkingSelection
  signal: AbortSignal
  /** Claude Code `snipTokensFreed` correction subtracted from stale reported watermarks. */
  reclaimedObservationTokens?: number
  lastReportedInputTokens?: number
  contextWindow?: number
  reserveTokens?: number
  providerId?: string
  cacheRetention?: CacheRetention
  remainingSteps?: number
}

function buildPendingEconomics(
  options: PendingContextOptions,
  estimated: number,
  sourceMessages: readonly ChatProviderMessage[]
): CompactionEconomicsInput | undefined {
  if (options.remainingSteps === undefined) return undefined
  const cacheWriteReadRatio = resolveCacheWriteReadRatio(options.providerId, options.cacheRetention)
  const sourceTokens =
    sourceMessages.length > 0
      ? estimatePreparedContextTokens(sourceMessages).estimatedInputTokens
      : 0
  const estimatedSummaryTokens =
    sourceTokens > 0 ? Math.max(256, Math.floor(sourceTokens * 0.25)) : 0
  const estimatedEvictedTokens = Math.max(0, sourceTokens - estimatedSummaryTokens)
  const estimatedPostCompactPrefixTokens = Math.max(0, estimated - estimatedEvictedTokens)
  return {
    cacheWriteReadRatio,
    remainingSteps: options.remainingSteps,
    estimatedPostCompactPrefixTokens,
    estimatedEvictedTokens
  }
}

/** At most one bounded compaction; acceptance and pinning happen only after this returns. */
async function compactPendingContext(options: PendingContextOptions): Promise<void> {
  const {
    sessionId,
    budget,
    autoCompactionPercent,
    captured,
    replay,
    runtime,
    compactor,
    thinkingEffort,
    signal
  } = options
  if (budget === false) return
  const estimate = (): number => captured.estimate(replay(), thinkingEffort)
  const estimated = estimate()
  const source = autoCompactionPercent === false ? null : runtime.getCompactionSource(sessionId)
  if (
    !source ||
    !compactor ||
    source.throughSequence <= runtime.getLatestCheckpointCoverage(sessionId) ||
    compactor.isAutoCompactionCircuitOpen?.(sessionId)
  ) {
    if (estimated > budget) throw new ContextBudgetExceeded(estimated, budget)
    return
  }

  // Early summaries respect cache economics without lowering the hard input budget.
  if (estimated <= budget) {
    const triggerInput: ShouldTriggerCompactionInput = {
      estimatedTokens: estimated,
      budgetTokens: budget
    }
    if (autoCompactionPercent && autoCompactionPercent > 0 && autoCompactionPercent < 100) {
      triggerInput.triggerAtTokens = Math.ceil((budget * autoCompactionPercent) / 100)
    }
    if (options.lastReportedInputTokens !== undefined) {
      triggerInput.lastReportedInputTokens = options.lastReportedInputTokens
    }
    if (
      options.reclaimedObservationTokens !== undefined &&
      options.reclaimedObservationTokens > 0
    ) {
      triggerInput.reclaimedObservationTokens = options.reclaimedObservationTokens
    }
    if (options.contextWindow !== undefined) {
      triggerInput.contextWindow = options.contextWindow
    }
    if (options.reserveTokens !== undefined) {
      triggerInput.reserveTokens = options.reserveTokens
    }
    if (options.remainingSteps !== undefined) {
      triggerInput.economics = buildPendingEconomics(options, estimated, source.messages)
    }
    if (!shouldTriggerCompaction(triggerInput)) return
  }

  const outcome = await compactor.compact(sessionId, {
    trigger: 'auto',
    signal,
    canRetainTail: (tail, maxSummaryChars) => {
      const projected = [
        toProviderCheckpointContext(''),
        ...tail,
        ...replay().slice(source.messages.length)
      ]
      // Reserve a realistic upper bound for the serialized summary (~3 chars/token)
      // instead of worst-case 6-byte `\uXXXX` expansion, so retained tail turns fit.
      const summaryReserve = Math.ceil(maxSummaryChars / 3)
      return captured.estimate(projected, thinkingEffort) + summaryReserve <= budget
    }
  })
  signal.throwIfAborted()
  if (outcome.status !== 'accepted') {
    if (estimated <= budget) return
    throw new ContextAdmissionError(
      outcome.status === 'failed'
        ? `Automatic compaction failed before the request was accepted. ${outcome.message}`
        : 'Automatic compaction was cancelled before the request was accepted.'
    )
  }
  const afterSummary = estimate()
  if (afterSummary > budget) throw new ContextBudgetExceeded(afterSummary, budget)
}

function validateApplicationInputBudget(value: number | false): number | false {
  if (value !== false && (!Number.isSafeInteger(value) || value <= 0))
    throw new Error('The application input budget must be a positive safe integer or false.')
  return value
}

export {
  MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES,
  compactPendingContext,
  validateApplicationInputBudget
}
export type { PendingContextOptions }
