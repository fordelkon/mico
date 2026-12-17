import type { DiscoverableProviderId, ThinkingSelection } from './contracts'

/** Whether a cache refresh should be sent ('warm') or warming should stop until the next real request ('stop'). */
type CacheWarmingAction = 'warm' | 'stop'

/** 'streaming' while the turn that wrote the cache entry is still active; 'idle' after it settled. */
type CacheWarmingPhase = 'streaming' | 'idle'

/** Per-1M-token USD pricing used to evaluate whether a prompt-cache refresh pays for itself. */
type CacheWarmingPricing = {
  inputPerMillionTokens: number
  cacheReadPerMillionTokens: number
  cacheWritePerMillionTokens?: number
  outputPerMillionTokens: number
}

/** Inputs and outcome of one warm-or-stop prompt-cache decision. */
type CacheWarmingDecision = {
  phase: CacheWarmingPhase
  /** Cost in USD of sending a refresh: reading the cached prompt plus generating one output token. */
  warmCost: number
  /** Extra cost in USD of the next real request if the prompt cache entry expires. */
  missCost: number
  /** Estimated probability that a real request arrives before the cache entry expires. */
  continuationProbability: number
  /** Expected net savings in USD: `continuationProbability * missCost - warmCost`. */
  expectedSavings: number
  /** False when prompt token count or pricing cannot establish positive prompt-cache economics. */
  economicsAvailable: boolean
  /** 'warm' when economics are available and expected savings meet or exceed the threshold. */
  action: CacheWarmingAction
}

type CacheWarmingReplayabilityInput = {
  provider: DiscoverableProviderId
  thinkingEffort: ThinkingSelection
  usesAdaptiveThinking?: boolean
}

type EvaluateCacheWarmingInput = {
  promptTokens: number
  phase: CacheWarmingPhase
  pricing: CacheWarmingPricing
  minExpectedSavingsUsd?: number
  idleContinuationProbability?: number
}

/** Streaming warming never continues past this duration after the real request that started it. */
const CACHE_WARMING_MAX_AGE_MS = 60 * 60_000

/** Idle warming uses a shorter horizon because continuation estimates become less reliable with age. */
const CACHE_WARMING_MAX_IDLE_AGE_MS = 30 * 60_000

/** Minimum expected net savings in USD required before sending a cache-warming replay. */
const CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS = 0.05

/** Default probability that a real request arrives before expiration while the session is idle. */
const CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY = 0.15

const MIN_WARMING_TTL_MARGIN_MS = 10_000
const TOKENS_PER_MILLION = 1_000_000

function isValidRate(rate: number): boolean {
  return Number.isFinite(rate) && rate >= 0
}

function costForTokens(tokens: number, ratePerMillionTokens: number): number {
  return (tokens * ratePerMillionTokens) / TOKENS_PER_MILLION
}

function isExplicitThinkingEnabled(thinkingEffort: ThinkingSelection): boolean {
  return thinkingEffort !== 'none' && thinkingEffort !== 'default' && thinkingEffort !== 'auto'
}

function resolveContinuationProbability(
  phase: CacheWarmingPhase,
  idleContinuationProbability: number | undefined
): number {
  if (phase === 'streaming') return 1
  if (idleContinuationProbability === undefined || !Number.isFinite(idleContinuationProbability)) {
    return CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY
  }
  return Math.min(1, Math.max(0, idleContinuationProbability))
}

/**
 * Compute when to refresh a prompt cache entry: 90% of its TTL while preserving
 * at least ten seconds of safety margin before expiration.
 */
function getCacheWarmingDelayMs(ttlMs: number): number | undefined {
  if (!Number.isFinite(ttlMs) || ttlMs <= MIN_WARMING_TTL_MARGIN_MS) return undefined
  return Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - MIN_WARMING_TTL_MARGIN_MS)))
}

/**
 * Determine whether replaying a request with `maxTokens: 1` preserves its cache key.
 * Budget-based Anthropic thinking derives `budget_tokens` from `max_tokens`, so a
 * one-token warming replay would change `budget_tokens` and miss the cache entry.
 */
function isCacheWarmingReplayable(input: CacheWarmingReplayabilityInput): boolean {
  if (
    input.provider === 'anthropic-compatible' &&
    isExplicitThinkingEnabled(input.thinkingEffort)
  ) {
    return input.usesAdaptiveThinking === true
  }
  return true
}

/** Decide whether refreshing a `promptTokens`-sized prompt cache entry pays for itself in `phase`. */
function evaluateCacheWarming(input: EvaluateCacheWarmingInput): CacheWarmingDecision {
  const { phase, pricing } = input
  const continuationProbability = resolveContinuationProbability(
    phase,
    input.idleContinuationProbability
  )
  const missRate = pricing.cacheWritePerMillionTokens ?? pricing.inputPerMillionTokens
  const ratesValid =
    isValidRate(pricing.inputPerMillionTokens) &&
    isValidRate(pricing.cacheReadPerMillionTokens) &&
    isValidRate(missRate) &&
    isValidRate(pricing.outputPerMillionTokens)

  if (!ratesValid) {
    return {
      phase,
      warmCost: 0,
      missCost: 0,
      continuationProbability,
      expectedSavings: 0,
      economicsAvailable: false,
      action: 'stop'
    }
  }

  const hasValidPromptTokens = Number.isFinite(input.promptTokens) && input.promptTokens > 0
  const effectivePromptTokens = hasValidPromptTokens ? input.promptTokens : 0
  const cacheHitCost = costForTokens(effectivePromptTokens, pricing.cacheReadPerMillionTokens)
  const cacheMissCost = costForTokens(effectivePromptTokens, missRate)
  const warmCost = cacheHitCost + costForTokens(1, pricing.outputPerMillionTokens)
  const missCost = Math.max(0, cacheMissCost - cacheHitCost)
  const economicsAvailable = hasValidPromptTokens && (cacheHitCost > 0 || cacheMissCost > 0)
  const expectedSavings = continuationProbability * missCost - warmCost
  const threshold = input.minExpectedSavingsUsd ?? CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS
  const action: CacheWarmingAction =
    economicsAvailable && expectedSavings >= threshold ? 'warm' : 'stop'

  return {
    phase,
    warmCost,
    missCost,
    continuationProbability,
    expectedSavings,
    economicsAvailable,
    action
  }
}

export {
  CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY,
  CACHE_WARMING_MAX_AGE_MS,
  CACHE_WARMING_MAX_IDLE_AGE_MS,
  CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS,
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  isCacheWarmingReplayable
}
export type {
  CacheWarmingAction,
  CacheWarmingDecision,
  CacheWarmingPhase,
  CacheWarmingPricing,
  CacheWarmingReplayabilityInput,
  EvaluateCacheWarmingInput
}
