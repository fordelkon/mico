import type { CacheRetention } from '@mico/ai-providers'
import { resolveModelInputLimit } from '@mico/protocol'

/**
 * Claude Code 5-Tier circuit breaker: after 3 consecutive failed automatic
 * compaction attempts in one session, stop retrying LLM summary generation and
 * fall back to observation pruning until manual `/compact` or session reset.
 */
const MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES = 3

/**
 * SoL-Pi Issue #70: compacting with <= 2 steps left never amortizes the KV-cache
 * rebuild cost on soft-budget triggers.
 */
const MIN_COMPACTION_ROI_REMAINING_STEPS = 2

interface CompactionEconomicsInput {
  cacheWriteReadRatio?: number
  remainingSteps?: number
  estimatedPostCompactPrefixTokens?: number
  estimatedEvictedTokens?: number
}

interface CompactionEconomicsDecision {
  worthCompacting: boolean
  reason: 'positive_roi' | 'tail_of_run' | 'negative_roi' | 'insufficient_data'
  rebuildCostTokens?: number
  projectedSavingsTokens?: number
}

interface ShouldTriggerCompactionInput {
  estimatedTokens: number
  /** An optional early trigger based only on the current request estimate. */
  triggerAtTokens?: number
  lastReportedInputTokens?: number
  /**
   * Claude Code `snipTokensFreed` correction: tokens freed during the current
   * projection by observation eviction/sweeps are subtracted from the stale
   * provider-reported watermark so observation pruning suppresses spurious compaction.
   */
  reclaimedObservationTokens?: number
  contextWindow?: number
  budgetTokens: number | false
  reserveTokens?: number
  /**
   * Optional SoL-Pi Online Context Compact break-even ROI gate. Applied only to
   * soft-budget auto-compaction when not exceeding the hard model context window.
   */
  economics?: CompactionEconomicsInput
}

/**
 * Protocol-aware prompt-cache write-to-read cost multiplier used by the SoL-Pi
 * break-even compaction ROI gate:
 * - Anthropic 5m (`short`/default): 1.25x write / 0.1x read = 12.5x
 * - Anthropic 1h (`long`): 2.0x write / 0.1x read = 20.0x
 * - OpenAI Responses / Compatible: 1.0x write / 0.5x read = 2.0x
 * - Ollama / `cacheRetention === 'none'` / unknown: 1.0x
 */
function resolveCacheWriteReadRatio(provider?: string, cacheRetention?: CacheRetention): number {
  if (cacheRetention === 'none' || provider === 'ollama') return 1.0
  if (provider === 'anthropic-compatible') {
    return cacheRetention === 'long' ? 20.0 : 12.5
  }
  if (provider === 'openai-responses' || provider === 'openai-compatible') {
    return 2.0
  }
  return 1.0
}

/**
 * SoL-Pi Online Context Compact break-even ROI gate for soft-budget compaction.
 * Rewriting history invalidates the warm KV-cache prefix, paying `ratio * prefix`
 * up front to save `remainingSteps * evictedTokens` over the rest of the run.
 * When `remainingSteps <= 2` or projected savings fall below rebuild cost, keep
 * the warm KV cache instead of triggering a negative-ROI soft compaction.
 */
function evaluateCompactionEconomics(input: CompactionEconomicsInput): CompactionEconomicsDecision {
  if (input.remainingSteps === undefined || !Number.isFinite(input.remainingSteps)) {
    return { worthCompacting: true, reason: 'insufficient_data' }
  }
  const remainingSteps = Math.max(0, input.remainingSteps)
  if (remainingSteps <= MIN_COMPACTION_ROI_REMAINING_STEPS) {
    return { worthCompacting: false, reason: 'tail_of_run' }
  }
  if (
    input.estimatedPostCompactPrefixTokens === undefined ||
    !Number.isFinite(input.estimatedPostCompactPrefixTokens) ||
    input.estimatedPostCompactPrefixTokens < 0 ||
    input.estimatedEvictedTokens === undefined ||
    !Number.isFinite(input.estimatedEvictedTokens) ||
    input.estimatedEvictedTokens < 0
  ) {
    return { worthCompacting: true, reason: 'insufficient_data' }
  }
  const ratio =
    input.cacheWriteReadRatio !== undefined &&
    Number.isFinite(input.cacheWriteReadRatio) &&
    input.cacheWriteReadRatio > 0
      ? input.cacheWriteReadRatio
      : 1.0
  const rebuildCostTokens = ratio * input.estimatedPostCompactPrefixTokens
  const projectedSavingsTokens = remainingSteps * input.estimatedEvictedTokens
  if (projectedSavingsTokens < rebuildCostTokens) {
    return {
      worthCompacting: false,
      reason: 'negative_roi',
      rebuildCostTokens,
      projectedSavingsTokens
    }
  }
  return {
    worthCompacting: true,
    reason: 'positive_roi',
    rebuildCostTokens,
    projectedSavingsTokens
  }
}

function resolveCompactionLimits(input: {
  contextWindow?: number
  reserveTokens?: number
  budgetTokens?: number | false
}) {
  const windowLimit = resolveModelInputLimit(input.contextWindow, input.reserveTokens)
  const budget = input.budgetTokens
  const threshold =
    budget !== false && budget !== undefined && Number.isFinite(budget) && budget > 0
      ? Math.min(windowLimit ?? Infinity, budget)
      : windowLimit
  return { windowLimit, threshold }
}

function shouldTriggerCompaction(input: ShouldTriggerCompactionInput): boolean {
  const estimated = Number.isFinite(input.estimatedTokens) ? Math.max(0, input.estimatedTokens) : 0
  const rawReported =
    input.lastReportedInputTokens !== undefined &&
    Number.isFinite(input.lastReportedInputTokens) &&
    input.lastReportedInputTokens > 0
      ? input.lastReportedInputTokens
      : 0
  const reclaimed =
    input.reclaimedObservationTokens !== undefined &&
    Number.isFinite(input.reclaimedObservationTokens) &&
    input.reclaimedObservationTokens > 0
      ? input.reclaimedObservationTokens
      : 0
  const adjustedReported = Math.max(0, rawReported - reclaimed)
  const effectiveTokens = Math.max(estimated, adjustedReported)

  const { threshold, windowLimit } = resolveCompactionLimits(input)

  const early = input.triggerAtTokens !== undefined && estimated >= input.triggerAtTokens
  if (threshold === undefined || (!early && effectiveTokens <= threshold)) {
    return false
  }

  // Hard model context-window protection always overrides soft KV-cache ROI economics.
  const exceedsHardWindow = windowLimit !== undefined && effectiveTokens > windowLimit
  if (!exceedsHardWindow && input.economics !== undefined) {
    return evaluateCompactionEconomics(input.economics).worthCompacting
  }

  return true
}

export type { CompactionEconomicsDecision, CompactionEconomicsInput, ShouldTriggerCompactionInput }
export {
  MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES,
  MIN_COMPACTION_ROI_REMAINING_STEPS,
  evaluateCompactionEconomics,
  resolveCacheWriteReadRatio,
  resolveCompactionLimits,
  shouldTriggerCompaction
}
