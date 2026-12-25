import type { CacheRetention, ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import type { ContextProjectionCompactionDecision } from '../../contracts'
import {
  MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES,
  MIN_COMPACTION_ROI_REMAINING_STEPS,
  resolveCacheWriteReadRatio,
  resolveCompactionLimits,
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
        Partial<Pick<SessionCompactor, 'isAutoCompactionCircuitOpen' | 'selectSource'>>)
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
  /** Optional diagnostic observer receiving the pre-turn compaction ROI decision. */
  onDecision?: (decision: ContextProjectionCompactionDecision) => void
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

function computeEffectiveTokens(
  estimated: number,
  lastReportedInputTokens?: number,
  reclaimedObservationTokens?: number
): number {
  const safeEstimated = Number.isFinite(estimated) ? Math.max(0, Math.trunc(estimated)) : 0
  const rawReported =
    lastReportedInputTokens !== undefined &&
    Number.isFinite(lastReportedInputTokens) &&
    lastReportedInputTokens > 0
      ? lastReportedInputTokens
      : 0
  const reclaimed =
    reclaimedObservationTokens !== undefined &&
    Number.isFinite(reclaimedObservationTokens) &&
    reclaimedObservationTokens > 0
      ? reclaimedObservationTokens
      : 0
  return Math.max(safeEstimated, Math.max(0, Math.trunc(rawReported - reclaimed)))
}

function buildCompactionDecision(
  outcome: ContextProjectionCompactionDecision['outcome'],
  effectiveTokens: number,
  thresholdTokens: number | null,
  economics: CompactionEconomicsInput | undefined,
  reason: string
): ContextProjectionCompactionDecision {
  const decision: ContextProjectionCompactionDecision = {
    outcome,
    effectiveTokens: Math.max(0, Math.trunc(effectiveTokens)),
    thresholdTokens: thresholdTokens !== null ? Math.max(0, Math.trunc(thresholdTokens)) : null,
    reason
  }
  if (economics?.cacheWriteReadRatio !== undefined) {
    decision.cacheWriteReadRatio = economics.cacheWriteReadRatio
  }
  if (
    economics?.cacheWriteReadRatio !== undefined &&
    economics.estimatedPostCompactPrefixTokens !== undefined
  ) {
    decision.rebuildCostTokens = Math.max(
      0,
      Math.round(economics.cacheWriteReadRatio * economics.estimatedPostCompactPrefixTokens)
    )
  }
  if (economics?.remainingSteps !== undefined) {
    decision.remainingSteps = Math.max(0, Math.trunc(economics.remainingSteps))
    if (economics.estimatedEvictedTokens !== undefined) {
      decision.projectedSavingsTokens = Math.max(
        0,
        Math.round(economics.remainingSteps * economics.estimatedEvictedTokens)
      )
    }
  }
  return decision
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
    signal,
    onDecision
  } = options
  if (budget === false) return
  const estimate = (): number => captured.estimate(replay(), thinkingEffort)
  const estimated = estimate()
  const effectiveTokens = computeEffectiveTokens(
    estimated,
    options.lastReportedInputTokens,
    options.reclaimedObservationTokens
  )
  const { threshold, windowLimit } = resolveCompactionLimits({
    contextWindow: options.contextWindow,
    reserveTokens: options.reserveTokens,
    budgetTokens: budget
  })
  const triggerAtTokens =
    autoCompactionPercent && autoCompactionPercent > 0 && autoCompactionPercent < 100
      ? Math.ceil((budget * autoCompactionPercent) / 100)
      : undefined
  const effectiveThreshold =
    triggerAtTokens !== undefined && threshold !== undefined
      ? Math.min(threshold, triggerAtTokens)
      : (triggerAtTokens ?? threshold ?? null)

  const source = autoCompactionPercent === false ? null : runtime.getCompactionSource(sessionId)
  const coverage = source ? runtime.getLatestCheckpointCoverage(sessionId) : 0
  const circuitOpen = Boolean(compactor?.isAutoCompactionCircuitOpen?.(sessionId))
  if (!source || !compactor || source.throughSequence <= coverage || circuitOpen) {
    if (onDecision) {
      if (circuitOpen) {
        onDecision(
          buildCompactionDecision(
            'skipped_circuit_open',
            effectiveTokens,
            effectiveThreshold,
            undefined,
            'Automatic compaction circuit breaker is open after consecutive failures'
          )
        )
      } else {
        onDecision(
          buildCompactionDecision(
            'skipped_no_source',
            effectiveTokens,
            effectiveThreshold,
            undefined,
            !compactor
              ? 'No session compactor configured'
              : autoCompactionPercent === false
                ? 'Automatic compaction disabled'
                : 'No uncompacted completed turns available'
          )
        )
      }
    }
    if (estimated > budget) throw new ContextBudgetExceeded(estimated, budget)
    return
  }

  const canRetainTail = (tail: ChatProviderMessage[], maxSummaryChars: number) => {
    const projected = [
      toProviderCheckpointContext(''),
      ...tail,
      ...replay().slice(source.messages.length)
    ]
    const summaryReserve = Math.ceil(maxSummaryChars / 3)
    return captured.estimate(projected, thinkingEffort) + summaryReserve <= budget
  }
  let economics: CompactionEconomicsInput | undefined

  // Early summaries respect cache economics without lowering the hard input budget.
  if (estimated <= budget) {
    const triggerInput: ShouldTriggerCompactionInput = {
      estimatedTokens: estimated,
      budgetTokens: budget
    }
    if (triggerAtTokens !== undefined) {
      triggerInput.triggerAtTokens = triggerAtTokens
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
    if (options.remainingSteps !== undefined && shouldTriggerCompaction(triggerInput)) {
      const selected = compactor.selectSource?.(sessionId, source, canRetainTail) ?? source
      // Both stores replay a covered checkpoint first. It must be carried
      // forward, so only previously uncovered evidence can pay for a rewrite.
      const fresh = coverage > 0 ? selected.messages.slice(1) : selected.messages
      economics = buildPendingEconomics(options, estimated, fresh)
      if (economics) triggerInput.economics = economics
    }
    if (!shouldTriggerCompaction(triggerInput)) {
      if (onDecision) {
        const early = triggerAtTokens !== undefined && estimated >= triggerAtTokens
        const aboveSoftThreshold = threshold !== undefined && (early || effectiveTokens > threshold)
        const exceedsHardWindow = windowLimit !== undefined && effectiveTokens > windowLimit
        if (aboveSoftThreshold && !exceedsHardWindow && economics !== undefined) {
          const isTail =
            economics.remainingSteps !== undefined &&
            economics.remainingSteps <= MIN_COMPACTION_ROI_REMAINING_STEPS
          onDecision(
            buildCompactionDecision(
              isTail ? 'skipped_tail_of_run' : 'skipped_roi',
              effectiveTokens,
              effectiveThreshold,
              economics,
              isTail
                ? `Skipped soft compaction at tail of run (${economics.remainingSteps} steps left)`
                : 'Skipped soft compaction: projected savings below KV-cache rebuild cost'
            )
          )
        } else {
          onDecision(
            buildCompactionDecision(
              'not_needed',
              effectiveTokens,
              effectiveThreshold,
              economics,
              'Effective input tokens remain below compaction threshold'
            )
          )
        }
      }
      return
    }
  }

  const outcome = await compactor.compact(sessionId, {
    trigger: 'auto',
    signal,
    canRetainTail
  })
  signal.throwIfAborted()
  if (outcome.status !== 'accepted') {
    onDecision?.(
      buildCompactionDecision(
        outcome.status === 'failed' ? 'failed' : 'cancelled',
        effectiveTokens,
        effectiveThreshold,
        economics,
        outcome.status === 'failed'
          ? outcome.message
          : 'Automatic compaction cancelled or rejected before acceptance'
      )
    )
    if (estimated <= budget) return
    throw new ContextAdmissionError(
      outcome.status === 'failed'
        ? `Automatic compaction failed before the request was accepted. ${outcome.message}`
        : 'Automatic compaction was cancelled before the request was accepted.'
    )
  }
  onDecision?.(
    buildCompactionDecision(
      'compacted',
      effectiveTokens,
      effectiveThreshold,
      economics,
      'Automatic pre-turn compaction accepted'
    )
  )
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
