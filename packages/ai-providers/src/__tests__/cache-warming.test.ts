import { describe, expect, it } from 'vitest'

import {
  CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY,
  CACHE_WARMING_MAX_AGE_MS,
  CACHE_WARMING_MAX_IDLE_AGE_MS,
  CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS,
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  isCacheWarmingReplayable,
  type CacheWarmingPricing,
  type DiscoverableProviderId,
  type ThinkingSelection
} from '../index'

const anthropicSonnetPricing: CacheWarmingPricing = {
  inputPerMillionTokens: 3,
  cacheReadPerMillionTokens: 0.3,
  cacheWritePerMillionTokens: 3.75,
  outputPerMillionTokens: 15
}

const openAiPricing: CacheWarmingPricing = {
  inputPerMillionTokens: 1.25,
  cacheReadPerMillionTokens: 0.125,
  outputPerMillionTokens: 10
}

describe('cache warming', () => {
  it('user gets standard cache warming policy bounds when reading defaults, then horizons and thresholds match', () => {
    expect(CACHE_WARMING_MAX_AGE_MS).toBe(3_600_000)
    expect(CACHE_WARMING_MAX_IDLE_AGE_MS).toBe(1_800_000)
    expect(CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS).toBe(0.05)
    expect(CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY).toBe(0.15)
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 5_000, 10_000])(
    'user skips warming delay when TTL %s is invalid or too short, then undefined is returned',
    (ttlMs) => {
      expect(getCacheWarmingDelayMs(ttlMs)).toBeUndefined()
    }
  )

  it.each([
    { ttlMs: 10_000.5, expected: 1 },
    { ttlMs: 10_001, expected: 1 },
    { ttlMs: 30_000, expected: 20_000 },
    { ttlMs: 100_000, expected: 90_000 },
    { ttlMs: 300_000, expected: 270_000 },
    { ttlMs: 300_009, expected: 270_008 },
    { ttlMs: 3_600_000, expected: 3_240_000 }
  ])(
    'user schedules cache refresh at $expected ms when TTL is $ttlMs ms, then safety margin holds',
    ({ ttlMs, expected }) => {
      expect(getCacheWarmingDelayMs(ttlMs)).toBe(expected)
    }
  )

  it.each<ThinkingSelection>(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])(
    'user blocks warming replay when Anthropic uses budget thinking %s, then adaptive thinking unlocks it',
    (thinkingEffort) => {
      expect(
        isCacheWarmingReplayable({
          provider: 'anthropic-compatible',
          thinkingEffort
        })
      ).toBe(false)
      expect(
        isCacheWarmingReplayable({
          provider: 'anthropic-compatible',
          thinkingEffort,
          usesAdaptiveThinking: false
        })
      ).toBe(false)
      expect(
        isCacheWarmingReplayable({
          provider: 'anthropic-compatible',
          thinkingEffort,
          usesAdaptiveThinking: true
        })
      ).toBe(true)
    }
  )

  it.each<ThinkingSelection>(['none', 'default', 'auto'])(
    'user allows warming replay when Anthropic thinking effort is %s, then cache keys stay stable',
    (thinkingEffort) => {
      expect(
        isCacheWarmingReplayable({
          provider: 'anthropic-compatible',
          thinkingEffort,
          usesAdaptiveThinking: false
        })
      ).toBe(true)
    }
  )

  it.each<DiscoverableProviderId>(['openai-responses', 'openai-compatible', 'ollama'])(
    'user allows warming replay when provider is %s with thinking enabled, then replay stays permitted',
    (provider) => {
      expect(
        isCacheWarmingReplayable({
          provider,
          thinkingEffort: 'high',
          usesAdaptiveThinking: false
        })
      ).toBe(true)
    }
  )

  it('user gets warm action during streaming when prompt savings exceed threshold, then exact costs are reported', () => {
    const decision = evaluateCacheWarming({
      promptTokens: 50_000,
      phase: 'streaming',
      pricing: anthropicSonnetPricing
    })

    expect(decision.phase).toBe('streaming')
    expect(decision.continuationProbability).toBe(1)
    expect(decision.warmCost).toBeCloseTo(0.015015, 10)
    expect(decision.missCost).toBeCloseTo(0.1725, 10)
    expect(decision.expectedSavings).toBeCloseTo(0.157485, 10)
    expect(decision.economicsAvailable).toBe(true)
    expect(decision.action).toBe('warm')
  })

  it('user gets stop on medium idle prompts and warm on large idle prompts when idle probability applies, then spend is bounded', () => {
    const mediumIdle = evaluateCacheWarming({
      promptTokens: 50_000,
      phase: 'idle',
      pricing: anthropicSonnetPricing
    })
    const largeIdle = evaluateCacheWarming({
      promptTokens: 250_000,
      phase: 'idle',
      pricing: anthropicSonnetPricing
    })

    expect(mediumIdle.continuationProbability).toBe(CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY)
    expect(mediumIdle.expectedSavings).toBeCloseTo(0.01086, 10)
    expect(mediumIdle.economicsAvailable).toBe(true)
    expect(mediumIdle.action).toBe('stop')

    expect(largeIdle.warmCost).toBeCloseTo(0.075015, 10)
    expect(largeIdle.missCost).toBeCloseTo(0.8625, 10)
    expect(largeIdle.expectedSavings).toBeCloseTo(0.05436, 10)
    expect(largeIdle.economicsAvailable).toBe(true)
    expect(largeIdle.action).toBe('warm')
  })

  it('user falls back to input pricing when cacheWritePerMillionTokens is omitted, then OpenAI economics evaluate accurately', () => {
    const decision = evaluateCacheWarming({
      promptTokens: 100_000,
      phase: 'streaming',
      pricing: openAiPricing
    })

    expect(decision.warmCost).toBeCloseTo(0.01251, 10)
    expect(decision.missCost).toBeCloseTo(0.1125, 10)
    expect(decision.expectedSavings).toBeCloseTo(0.09999, 10)
    expect(decision.economicsAvailable).toBe(true)
    expect(decision.action).toBe('warm')
  })

  it('user overrides savings threshold and idle probability when evaluating, then boundary equality triggers warm', () => {
    const baseline = evaluateCacheWarming({
      promptTokens: 50_000,
      phase: 'idle',
      pricing: anthropicSonnetPricing,
      idleContinuationProbability: 0.5
    })
    const atBoundary = evaluateCacheWarming({
      promptTokens: 50_000,
      phase: 'idle',
      pricing: anthropicSonnetPricing,
      idleContinuationProbability: 0.5,
      minExpectedSavingsUsd: baseline.expectedSavings
    })
    const clampedHigh = evaluateCacheWarming({
      promptTokens: 50_000,
      phase: 'idle',
      pricing: anthropicSonnetPricing,
      idleContinuationProbability: 2
    })
    const clampedLow = evaluateCacheWarming({
      promptTokens: 50_000,
      phase: 'idle',
      pricing: anthropicSonnetPricing,
      idleContinuationProbability: -0.5
    })

    expect(baseline.continuationProbability).toBe(0.5)
    expect(baseline.expectedSavings).toBeCloseTo(0.071235, 10)
    expect(baseline.action).toBe('warm')
    expect(atBoundary.action).toBe('warm')
    expect(clampedHigh.continuationProbability).toBe(1)
    expect(clampedLow.continuationProbability).toBe(0)
    expect(clampedLow.action).toBe('stop')
  })

  it('user gets stop with unavailable economics when prompt tokens are missing or model is free, then warming never triggers', () => {
    const zeroPrompt = evaluateCacheWarming({
      promptTokens: 0,
      phase: 'streaming',
      pricing: anthropicSonnetPricing,
      minExpectedSavingsUsd: 0
    })
    const negativePrompt = evaluateCacheWarming({
      promptTokens: -500,
      phase: 'streaming',
      pricing: anthropicSonnetPricing,
      minExpectedSavingsUsd: 0
    })
    const freeModel = evaluateCacheWarming({
      promptTokens: 100_000,
      phase: 'streaming',
      pricing: {
        inputPerMillionTokens: 0,
        cacheReadPerMillionTokens: 0,
        outputPerMillionTokens: 0
      },
      minExpectedSavingsUsd: 0
    })
    const invalidPricing = evaluateCacheWarming({
      promptTokens: 100_000,
      phase: 'streaming',
      pricing: {
        inputPerMillionTokens: Number.NaN,
        cacheReadPerMillionTokens: 0.3,
        outputPerMillionTokens: 15
      },
      minExpectedSavingsUsd: 0
    })

    expect(zeroPrompt.economicsAvailable).toBe(false)
    expect(zeroPrompt.action).toBe('stop')
    expect(negativePrompt.economicsAvailable).toBe(false)
    expect(negativePrompt.action).toBe('stop')
    expect(freeModel.economicsAvailable).toBe(false)
    expect(freeModel.action).toBe('stop')
    expect(invalidPricing.economicsAvailable).toBe(false)
    expect(invalidPricing.warmCost).toBe(0)
    expect(invalidPricing.missCost).toBe(0)
    expect(invalidPricing.action).toBe('stop')
  })

  it('user gets zero miss cost and stop action when cache reads cost at least as much as misses, then negative savings stop warming', () => {
    const decision = evaluateCacheWarming({
      promptTokens: 100_000,
      phase: 'streaming',
      pricing: {
        inputPerMillionTokens: 2,
        cacheReadPerMillionTokens: 2.5,
        outputPerMillionTokens: 10
      }
    })

    expect(decision.missCost).toBe(0)
    expect(decision.expectedSavings).toBeCloseTo(-decision.warmCost, 10)
    expect(decision.economicsAvailable).toBe(true)
    expect(decision.action).toBe('stop')
  })
})
