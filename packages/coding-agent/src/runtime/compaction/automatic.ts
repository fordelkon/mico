import type { CacheRetention, ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import type { ContextProjectionCompactionDecision } from '@mico/protocol'
import {
  MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES,
  computeEffectiveCompactionTokens,
  evaluateCompactionTrigger,
  resolveCacheWriteReadRatio,
  resolveCompactionLimits,
  type CompactionEconomicsDecision,
  type CompactionEconomicsInput,
  type ShouldTriggerCompactionInput
} from '../../context/compaction/economics'
import { estimatePreparedContextTokens } from '../../context/budget/estimator'
import { toProviderCheckpointContext } from '../../context/assembly/provider-messages'
import type { SessionCompactor } from './compactor'
import type { SessionCompactionReadStore, SessionStore } from '../../ports'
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

function buildCompactionDecision(
  outcome: ContextProjectionCompactionDecision['outcome'],
  effectiveTokens: number,
  thresholdTokens: number | null,
  economicsInput: CompactionEconomicsInput | undefined,
  economicsDecision: CompactionEconomicsDecision | undefined,
  reason: string
): ContextProjectionCompactionDecision {
  const decision: ContextProjectionCompactionDecision = {
    outcome,
    effectiveTokens: Math.max(0, Math.trunc(effectiveTokens)),
    thresholdTokens: thresholdTokens !== null ? Math.max(0, Math.trunc(thresholdTokens)) : null,
    reason
  }
  if (economicsInput?.cacheWriteReadRatio !== undefined) {
    decision.cacheWriteReadRatio = economicsInput.cacheWriteReadRatio
  }
  if (economicsDecision?.rebuildCostTokens !== undefined) {
    decision.rebuildCostTokens = Math.max(0, Math.round(economicsDecision.rebuildCostTokens))
  }
  if (economicsInput?.remainingSteps !== undefined) {
    decision.remainingSteps = Math.max(0, Math.trunc(economicsInput.remainingSteps))
  }
  if (economicsDecision?.projectedSavingsTokens !== undefined) {
    decision.projectedSavingsTokens = Math.max(
      0,
      Math.round(economicsDecision.projectedSavingsTokens)
    )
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
  const effectiveTokens = computeEffectiveCompactionTokens(
    estimated,
    options.lastReportedInputTokens,
    options.reclaimedObservationTokens
  )
  const { threshold } = resolveCompactionLimits({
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
  let economicsDecision: CompactionEconomicsDecision | undefined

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
    let trigger = evaluateCompactionTrigger(triggerInput)
    if (options.remainingSteps !== undefined && trigger.shouldCompact) {
      const selected = compactor.selectSource?.(sessionId, source, canRetainTail) ?? source
      // Both stores replay a covered checkpoint first. It must be carried
      // forward, so only previously uncovered evidence can pay for a rewrite.
      const fresh = coverage > 0 ? selected.messages.slice(1) : selected.messages
      economics = buildPendingEconomics(options, estimated, fresh)
      if (economics) {
        trigger = evaluateCompactionTrigger({ ...triggerInput, economics })
      }
    }
    economicsDecision = trigger.economics
    if (!trigger.shouldCompact) {
      if (onDecision) {
        if (trigger.outcome === 'skipped_tail_of_run') {
          const remaining = Math.max(0, Math.trunc(economics?.remainingSteps ?? 0))
          onDecision(
            buildCompactionDecision(
              'skipped_tail_of_run',
              trigger.effectiveTokens,
              effectiveThreshold,
              economics,
              economicsDecision,
              `Skipped soft compaction at tail of run (${remaining} steps left)`
            )
          )
        } else if (trigger.outcome === 'skipped_roi') {
          onDecision(
            buildCompactionDecision(
              'skipped_roi',
              trigger.effectiveTokens,
              effectiveThreshold,
              economics,
              economicsDecision,
              'Skipped soft compaction: projected savings below KV-cache rebuild cost'
            )
          )
        } else {
          onDecision(
            buildCompactionDecision(
              'not_needed',
              trigger.effectiveTokens,
              effectiveThreshold,
              economics,
              economicsDecision,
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
        economicsDecision,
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
      economicsDecision,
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
