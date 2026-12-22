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

const DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS = 48_000

interface PendingContextOptions {
  sessionId: string
  budget: number | false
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
  const { sessionId, budget, captured, replay, runtime, compactor, thinkingEffort, signal } =
    options
  if (budget === false) return
  const estimate = (): number => captured.estimate(replay(), thinkingEffort)
  let estimated = estimate()
  const source = runtime.getCompactionSource(sessionId)
  const hasNewSource =
    source !== null && source.throughSequence > runtime.getLatestCheckpointCoverage(sessionId)

  // Soft-trigger path (reported watermark or model context window exceeded while still
  // under hard application input budget): respects reclaimedObservationTokens, SoL-Pi
  // break-even ROI economics, and the 3-failure auto-compaction circuit breaker.
  if (estimated <= budget) {
    if (options.lastReportedInputTokens === undefined && options.contextWindow === undefined) {
      return
    }
    const triggerInput: ShouldTriggerCompactionInput = {
      estimatedTokens: estimated,
      budgetTokens: budget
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
      triggerInput.economics = buildPendingEconomics(options, estimated, source?.messages ?? [])
    }
    if (!shouldTriggerCompaction(triggerInput)) return
    if (!compactor || compactor.isAutoCompactionCircuitOpen?.(sessionId) || !hasNewSource) {
      return
    }
    await compactor.compact(sessionId, {
      trigger: 'auto',
      signal,
      canRetainTail: (tail, maxSummaryChars) => {
        const projected = [
          toProviderCheckpointContext(''),
          ...tail,
          ...replay().slice(source.messages.length)
        ]
        const summaryReserve = Math.ceil((maxSummaryChars * 6) / 4)
        return captured.estimate(projected, thinkingEffort) + summaryReserve <= budget
      }
    })
    signal.throwIfAborted()
    return
  }

  // Hard application input budget exceeded: never bypass admission rejection,
  // but avoid burning extra LLM summary calls once the 3-failure breaker trips.
  if (compactor && hasNewSource && !compactor.isAutoCompactionCircuitOpen?.(sessionId)) {
    const outcome = await compactor.compact(sessionId, {
      trigger: 'auto',
      signal,
      canRetainTail: (tail, maxSummaryChars) => {
        const projected = [
          toProviderCheckpointContext(''),
          ...tail,
          ...replay().slice(source.messages.length)
        ]
        // JSON checkpoint escaping can expand one character to six ASCII bytes.
        // Reserve its worst-case heuristic cost, plus all captured request context.
        const summaryReserve = Math.ceil((maxSummaryChars * 6) / 4)
        return captured.estimate(projected, thinkingEffort) + summaryReserve <= budget
      }
    })
    signal.throwIfAborted()
    if (outcome.status !== 'accepted')
      throw new ContextAdmissionError(
        outcome.status === 'failed'
          ? `Automatic compaction failed before the request was accepted. ${outcome.message}`
          : 'Automatic compaction was cancelled before the request was accepted.'
      )
    estimated = estimate()
    if (estimated <= budget) return
  }
  throw new ContextBudgetExceeded(estimated, budget)
}

function validateApplicationInputBudget(value: number | false): number | false {
  if (value !== false && (!Number.isSafeInteger(value) || value <= 0))
    throw new Error('The application input budget must be a positive safe integer or false.')
  return value
}

export {
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES,
  compactPendingContext,
  validateApplicationInputBudget
}
export type { PendingContextOptions }
