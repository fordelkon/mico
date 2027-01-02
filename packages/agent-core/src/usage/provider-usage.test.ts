import { describe, expect, it } from 'vitest'
import {
  addProviderUsage,
  emptyAggregatedUsage,
  normalizeProviderUsage,
  summarizeStepUsages
} from './provider-usage'

describe('provider usage accounting', () => {
  it('user normalizes provider usage when counters are absent or invalid, then only non-negative finite fields survive', () => {
    expect(normalizeProviderUsage(undefined)).toBeUndefined()
    expect(normalizeProviderUsage({})).toBeUndefined()
    expect(
      normalizeProviderUsage({
        inputTokens: -1,
        cachedInputTokens: Number.NaN,
        cacheWriteTokens: Number.POSITIVE_INFINITY,
        outputTokens: Number.NEGATIVE_INFINITY,
        reasoningTokens: -0.5,
        totalTokens: Number.NaN
      })
    ).toBeUndefined()

    expect(
      normalizeProviderUsage({
        inputTokens: 0,
        cachedInputTokens: -5,
        cacheWriteTokens: 12,
        outputTokens: Number.NaN,
        reasoningTokens: 0,
        totalTokens: Number.POSITIVE_INFINITY
      })
    ).toEqual({
      inputTokens: 0,
      cacheWriteTokens: 12,
      reasoningTokens: 0
    })
  })

  it('user initializes and accumulates usage when valid and invalid steps arrive, then counts stay immutable and ignore invalid steps', () => {
    const start = emptyAggregatedUsage()
    expect(start).toEqual({
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      stepsWithUsage: 0
    })

    const afterUndefined = addProviderUsage(start, undefined)
    expect(afterUndefined).toEqual(start)
    expect(afterUndefined).not.toBe(start)

    const afterInvalid = addProviderUsage(afterUndefined, {
      inputTokens: -10,
      outputTokens: Number.NaN,
      totalTokens: Number.POSITIVE_INFINITY
    })
    expect(afterInvalid).toEqual(start)

    const afterFirst = addProviderUsage(afterInvalid, {
      inputTokens: 100,
      cachedInputTokens: 25,
      cacheWriteTokens: -3,
      outputTokens: 40,
      reasoningTokens: 15,
      totalTokens: 165
    })
    const afterSecond = addProviderUsage(afterFirst, {
      inputTokens: 50,
      cachedInputTokens: Number.NaN,
      cacheWriteTokens: 10,
      outputTokens: 20,
      totalTokens: 80
    })

    expect(afterFirst.stepsWithUsage).toBe(1)
    expect(afterSecond).toEqual({
      inputTokens: 150,
      cachedInputTokens: 25,
      cacheWriteTokens: 10,
      outputTokens: 60,
      reasoningTokens: 15,
      totalTokens: 245,
      stepsWithUsage: 2
    })
  })

  it('user summarizes step usages when coverage is empty, missing, or partial, then unavailable fields remain null', () => {
    expect(summarizeStepUsages([])).toEqual({
      inputTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      totalInputTokens: null,
      cacheHitRate: null,
      stepsTotal: 0,
      stepsWithUsage: 0,
      stepsReportingCacheRead: 0,
      stepsReportingCacheWrite: 0,
      stepsReportingReasoning: 0,
      usageStatus: 'missing'
    })

    expect(
      summarizeStepUsages([undefined, { inputTokens: -1, outputTokens: Number.NaN }])
    ).toMatchObject({
      inputTokens: null,
      outputTokens: null,
      totalInputTokens: null,
      cacheHitRate: null,
      stepsTotal: 2,
      stepsWithUsage: 0,
      usageStatus: 'missing'
    })

    expect(summarizeStepUsages([{ inputTokens: 80, totalTokens: 80 }, undefined])).toMatchObject({
      inputTokens: 80,
      outputTokens: null,
      totalTokens: 80,
      totalInputTokens: 80,
      cacheHitRate: null,
      stepsTotal: 2,
      stepsWithUsage: 1,
      usageStatus: 'partial'
    })
  })

  it('user summarizes complete step usages when cache and reasoning fields are reported, then cache hit rate aligns to cache-reporting steps', () => {
    const zeroCache = summarizeStepUsages([
      { inputTokens: 0, cachedInputTokens: 0, outputTokens: 5, totalTokens: 5 }
    ])
    expect(zeroCache).toMatchObject({
      inputTokens: 0,
      cachedInputTokens: 0,
      totalInputTokens: 0,
      cacheHitRate: null,
      stepsReportingCacheRead: 1,
      usageStatus: 'complete'
    })

    const summary = summarizeStepUsages([
      { inputTokens: 500, outputTokens: 25, reasoningTokens: 10, totalTokens: 525 },
      {
        inputTokens: 20,
        cachedInputTokens: 60,
        cacheWriteTokens: 20,
        outputTokens: 15,
        reasoningTokens: 5,
        totalTokens: 115
      }
    ])
    expect(summary).toEqual({
      inputTokens: 520,
      cachedInputTokens: 60,
      cacheWriteTokens: 20,
      outputTokens: 40,
      reasoningTokens: 15,
      totalTokens: 640,
      totalInputTokens: 600,
      cacheHitRate: 0.6,
      stepsTotal: 2,
      stepsWithUsage: 2,
      stepsReportingCacheRead: 1,
      stepsReportingCacheWrite: 1,
      stepsReportingReasoning: 2,
      usageStatus: 'complete'
    })
  })
})
