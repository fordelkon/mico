import { describe, expect, it } from 'vitest'

import { isNegotiatedThinkingSelection } from '../../contracts/provider'
import {
  buildFallbackCandidates,
  candidateKey,
  candidatePriority,
  createInitialCandidate,
  createNegotiatorMemory,
  pickPrioritizedCandidate,
  type RequestVariant
} from '../../negotiation/candidate-planner'
import type { OptionalRequestFeature } from '../../negotiation/rejection-hints'
import { createRequestNegotiator } from '../../negotiation/request-negotiator'

function statusResponse(status: number, body?: string): Response {
  return new Response(body ?? null, { status })
}

function createRecorder(responder: Response[] | ((variant: RequestVariant) => Response)) {
  const variants: RequestVariant[] = []
  const attempt = async (variant: RequestVariant): Promise<Response> => {
    variants.push(
      variant.disabledFeatures
        ? { ...variant, disabledFeatures: new Set(variant.disabledFeatures) }
        : { ...variant }
    )
    return Array.isArray(responder)
      ? responder[Math.min(variants.length, responder.length) - 1]
      : responder(variant)
  }
  return { variants, attempt }
}

describe('candidate planner', () => {
  it('user negotiates explicit thinking selections when planning, then default and auto stay unnegotiated', () => {
    expect(isNegotiatedThinkingSelection('default')).toBe(false)
    expect(isNegotiatedThinkingSelection('auto')).toBe(false)
    for (const selection of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(isNegotiatedThinkingSelection(selection)).toBe(true)
    }
  })

  it('user prioritizes thinking mode changes over feature stripping when thinking hint arrives, then features survive', () => {
    const memory = createNegotiatorMemory()
    const initial = createInitialCandidate(
      { thinkingEffort: 'none', features: ['cacheControl'] },
      memory
    )
    const pool = buildFallbackCandidates({
      optimistic: initial.optimistic,
      thinkingEffort: 'none',
      allowNoneLowFallback: true,
      supportsFallbackThinking: true,
      thinkingFallbackRejected: false,
      rejectedFeatures: memory.rejectedFeatures,
      remainingFeatures: ['cacheControl']
    })

    const next = pickPrioritizedCandidate(pool, initial.candidate, {
      kind: 'thinking_disabled_unsupported'
    })
    expect(next).toBeDefined()
    expect(next?.thinkingEffortOverride).toBe('low')
    expect(next?.disabledFeatures.size).toBe(0)
    expect(
      next
        ? candidatePriority(next, initial.candidate, { kind: 'thinking_disabled_unsupported' })
        : -1
    ).toBe(0)
    expect(new Set(pool.map(candidateKey)).size).toBe(pool.length)
  })
})

describe('request negotiator', () => {
  it('user gets a no-thinking retry when the optimistic effort is rejected, then the rejection is remembered', async () => {
    const { variants, attempt } = createRecorder([statusResponse(400), statusResponse(200)])
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: false
    })

    const first = await negotiate({ thinkingEffort: 'high', attempt })
    const second = await negotiate({ thinkingEffort: 'high', attempt })

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(variants).toEqual([
      { includeThinking: true, useFallbackThinking: false, useFallbackAuth: false },
      { includeThinking: false, useFallbackThinking: false, useFallbackAuth: false },
      { includeThinking: false, useFallbackThinking: false, useFallbackAuth: false }
    ])
  })

  it('user gets one bearer retry when authentication is rejected, then fallback auth is remembered', async () => {
    const { variants, attempt } = createRecorder([statusResponse(401), statusResponse(200)])
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: true,
      supportsFallbackThinking: false
    })

    await negotiate({ thinkingEffort: null, attempt })
    await negotiate({ thinkingEffort: null, attempt })

    expect(variants).toEqual([
      { includeThinking: false, useFallbackThinking: false, useFallbackAuth: false },
      { includeThinking: false, useFallbackThinking: false, useFallbackAuth: true },
      { includeThinking: false, useFallbackThinking: false, useFallbackAuth: true }
    ])
  })

  it('user gets a budget-shape retry when the adaptive shape is rejected, then budget is used directly', async () => {
    const { variants, attempt } = createRecorder([statusResponse(400), statusResponse(200)])
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: true
    })

    await negotiate({ thinkingEffort: 'high', attempt })
    await negotiate({ thinkingEffort: 'high', attempt })

    expect(variants).toEqual([
      { includeThinking: true, useFallbackThinking: false, useFallbackAuth: false },
      { includeThinking: true, useFallbackThinking: true, useFallbackAuth: false },
      { includeThinking: true, useFallbackThinking: true, useFallbackAuth: false }
    ])
  })

  it('user gets fallback auth applied to the shape retry when both are rejected, then no duplicate request is sent', async () => {
    const { variants, attempt } = createRecorder([
      statusResponse(401),
      statusResponse(400),
      statusResponse(200)
    ])
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: true,
      supportsFallbackThinking: true
    })

    const response = await negotiate({ thinkingEffort: 'high', attempt })

    expect(response.status).toBe(200)
    expect(variants).toHaveLength(3)
    expect(variants[2]).toEqual({
      includeThinking: true,
      useFallbackThinking: true,
      useFallbackAuth: true
    })
  })

  it.each([{ statuses: [500] }, { statuses: [401, 422, 429] }, { statuses: [400, 401] }])(
    'user gets $statuses when negotiating, then retries stop and the next request keeps its defaults',
    async ({ statuses }) => {
      const { variants, attempt } = createRecorder(
        [...statuses, 200].map((status) => statusResponse(status))
      )
      const negotiate = createRequestNegotiator({
        supportsFallbackAuth: true,
        supportsFallbackThinking: true
      })
      const request = { thinkingEffort: 'high', features: ['cacheControl'], attempt } as const

      expect((await negotiate(request)).status).toBe(statuses.at(-1))
      expect(variants).toHaveLength(statuses.length)
      expect((await negotiate(request)).status).toBe(200)
      expect(variants.at(-1)).toEqual({
        includeThinking: true,
        useFallbackThinking: false,
        useFallbackAuth: false,
        disabledFeatures: new Set()
      })
    }
  )

  it('user gets optional feature stripped when a gateway returns 422, then rejection is remembered', async () => {
    const { variants, attempt } = createRecorder([statusResponse(422), statusResponse(200)])
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: false
    })
    const features: OptionalRequestFeature[] = ['cacheControl']

    const first = await negotiate({ thinkingEffort: null, features, attempt })
    const second = await negotiate({ thinkingEffort: null, features, attempt })

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(variants).toHaveLength(3)
    expect(variants[0]?.disabledFeatures?.has('cacheControl')).toBe(false)
    expect(variants[1]?.disabledFeatures?.has('cacheControl')).toBe(true)
    expect(variants[2]?.disabledFeatures?.has('cacheControl')).toBe(true)
  })

  it('user sees context overflow preserved when optional features are active, then no fallback occurs', async () => {
    const { variants, attempt } = createRecorder([
      statusResponse(400, JSON.stringify({ error: { code: 'context_length_exceeded' } }))
    ])
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: false
    })

    const response = await negotiate({
      thinkingEffort: 'high',
      features: ['cacheControl'],
      attempt
    })

    expect(response.status).toBe(400)
    expect(variants).toHaveLength(1)
  })

  it('user gets thinking dropped after budget fallback also fails when endpoint rejects both, then third attempt succeeds', async () => {
    const { variants, attempt } = createRecorder([
      statusResponse(400),
      statusResponse(400),
      statusResponse(200)
    ])
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: true
    })

    const response = await negotiate({ thinkingEffort: 'max', attempt })

    expect(response.status).toBe(200)
    expect(variants).toEqual([
      { includeThinking: true, useFallbackThinking: false, useFallbackAuth: false },
      { includeThinking: true, useFallbackThinking: true, useFallbackAuth: false },
      { includeThinking: false, useFallbackThinking: true, useFallbackAuth: false }
    ])
  })

  it('user gets optional feature stripped before thinking fallback when both are sent, then thinking survives', async () => {
    const { variants, attempt } = createRecorder([statusResponse(400), statusResponse(200)])
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: true
    })

    const response = await negotiate({
      thinkingEffort: 'high',
      features: ['cacheControl'],
      attempt
    })

    expect(response.status).toBe(200)
    expect(variants).toHaveLength(2)
    expect(variants[1]?.includeThinking).toBe(true)
    expect(variants[1]?.useFallbackThinking).toBe(false)
    expect(variants[1]?.disabledFeatures?.has('cacheControl')).toBe(true)
  })

  it('user gets budget thinking with cacheControl kept when adaptive thinking returns 400, then caching survives', async () => {
    const { variants, attempt } = createRecorder((variant) =>
      variant.includeThinking && !variant.useFallbackThinking
        ? statusResponse(400)
        : statusResponse(200)
    )
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: true
    })

    const first = await negotiate({
      thinkingEffort: 'high',
      features: ['cacheControl'],
      attempt
    })
    const second = await negotiate({
      thinkingEffort: 'high',
      features: ['cacheControl'],
      attempt
    })

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    const succeededFirst = variants.at(-2)
    expect(succeededFirst?.includeThinking).toBe(true)
    expect(succeededFirst?.useFallbackThinking).toBe(true)
    expect(succeededFirst?.disabledFeatures?.has('cacheControl')).toBe(false)
    const secondCall = variants.at(-1)
    expect(secondCall?.includeThinking).toBe(true)
    expect(secondCall?.useFallbackThinking).toBe(true)
    expect(secondCall?.disabledFeatures?.has('cacheControl')).toBe(false)
  })

  it('user keeps promptCacheKey when a non-reasoning model rejects effort, then later calls retain caching', async () => {
    const { variants, attempt } = createRecorder((variant) =>
      variant.includeThinking ? statusResponse(400) : statusResponse(200)
    )
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: false
    })

    const first = await negotiate({
      thinkingEffort: 'high',
      features: ['promptCacheKey'],
      attempt
    })
    const second = await negotiate({
      thinkingEffort: 'high',
      features: ['promptCacheKey'],
      attempt
    })

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(variants.at(-2)?.includeThinking).toBe(false)
    expect(variants.at(-2)?.disabledFeatures?.has('promptCacheKey')).toBe(false)
    expect(variants.at(-1)?.includeThinking).toBe(false)
    expect(variants.at(-1)?.disabledFeatures?.has('promptCacheKey')).toBe(false)
  })

  it('user gets no feature or thinking poisoning when an unrelated 400 fails all variants, then later calls stay intact', async () => {
    let shouldFailAll = true
    const { variants, attempt } = createRecorder(() =>
      shouldFailAll ? statusResponse(400, 'invalid_payload') : statusResponse(200)
    )
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: true
    })

    const failed = await negotiate({
      thinkingEffort: 'high',
      features: ['cacheControl'],
      attempt
    })
    shouldFailAll = false
    const later = await negotiate({
      thinkingEffort: 'high',
      features: ['cacheControl'],
      attempt
    })

    expect(failed.status).toBe(400)
    expect(later.status).toBe(200)
    const laterCall = variants.at(-1)
    expect(laterCall?.includeThinking).toBe(true)
    expect(laterCall?.useFallbackThinking).toBe(false)
    expect(laterCall?.disabledFeatures?.has('cacheControl')).toBe(false)
    expect(negotiate.usesFallbackThinking()).toBe(false)
    expect(negotiate.isFeatureRejected('cacheControl')).toBe(false)
  })

  it('user isolates a rejected promptCacheKey when multiple features are active, then other features survive', async () => {
    const { variants, attempt } = createRecorder((variant) =>
      variant.disabledFeatures?.has('promptCacheKey') ? statusResponse(200) : statusResponse(400)
    )
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: false
    })
    const features: OptionalRequestFeature[] = ['toolChoiceNone', 'streamOptions', 'promptCacheKey']

    const first = await negotiate({ thinkingEffort: null, features, attempt })
    const second = await negotiate({ thinkingEffort: null, features, attempt })

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(variants.map((variant) => [...(variant.disabledFeatures ?? [])])).toEqual([
      [],
      ['toolChoiceNone'],
      ['streamOptions'],
      ['promptCacheKey'],
      ['promptCacheKey']
    ])
    expect(negotiate.isFeatureRejected('promptCacheKey')).toBe(true)
    expect(negotiate.isFeatureRejected('toolChoiceNone')).toBe(false)
    expect(negotiate.isFeatureRejected('streamOptions')).toBe(false)
  })

  it('user falls back to cumulative stripping when two features are rejected together, then remaining features survive', async () => {
    const { variants, attempt } = createRecorder((variant) => {
      const disabled = variant.disabledFeatures
      return disabled?.has('toolChoiceNone') && disabled.has('streamOptions')
        ? statusResponse(200)
        : statusResponse(400)
    })
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: false
    })
    const features: OptionalRequestFeature[] = ['toolChoiceNone', 'streamOptions', 'promptCacheKey']

    const response = await negotiate({ thinkingEffort: null, features, attempt })

    expect(response.status).toBe(200)
    expect(variants.map((variant) => [...(variant.disabledFeatures ?? [])])).toEqual([
      [],
      ['toolChoiceNone'],
      ['streamOptions'],
      ['promptCacheKey'],
      ['toolChoiceNone', 'streamOptions']
    ])
    expect(negotiate.isFeatureRejected('toolChoiceNone')).toBe(true)
    expect(negotiate.isFeatureRejected('streamOptions')).toBe(true)
    expect(negotiate.isFeatureRejected('promptCacheKey')).toBe(false)
  })

  it('user downgrades adaptive effort before leaving adaptive mode when max effort is rejected, then stays adaptive', async () => {
    const { variants, attempt } = createRecorder((variant) => {
      if (variant.includeThinking && !variant.useFallbackThinking) {
        return variant.thinkingEffortOverride === 'high' ? statusResponse(200) : statusResponse(400)
      }
      return statusResponse(200)
    })
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: true
    })

    const first = await negotiate({
      thinkingEffort: 'xhigh',
      fallbackAdaptiveEffort: 'high',
      features: ['cacheControl'],
      attempt
    })
    const second = await negotiate({
      thinkingEffort: 'xhigh',
      fallbackAdaptiveEffort: 'high',
      features: ['cacheControl'],
      attempt
    })

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(negotiate.usesFallbackThinking()).toBe(false)
    expect(negotiate.isFeatureRejected('cacheControl')).toBe(false)
    expect(variants.at(-2)).toMatchObject({
      includeThinking: true,
      useFallbackThinking: false,
      thinkingEffortOverride: 'high'
    })
    expect(variants.at(-2)?.disabledFeatures?.has('cacheControl')).toBe(false)
    expect(variants.at(-1)).toMatchObject({
      includeThinking: true,
      useFallbackThinking: false,
      thinkingEffortOverride: 'high'
    })
    expect(variants.at(-1)?.disabledFeatures?.has('cacheControl')).toBe(false)
  })

  it('user switches to fallback thinking when downgraded adaptive effort also fails, then fallback mode is remembered', async () => {
    const { variants, attempt } = createRecorder((variant) =>
      variant.useFallbackThinking ? statusResponse(200) : statusResponse(400)
    )
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: true
    })

    const first = await negotiate({
      thinkingEffort: 'xhigh',
      fallbackAdaptiveEffort: 'high',
      attempt
    })
    const second = await negotiate({
      thinkingEffort: 'xhigh',
      fallbackAdaptiveEffort: 'high',
      attempt
    })

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(negotiate.usesFallbackThinking()).toBe(true)
    expect(variants).toEqual([
      { includeThinking: true, useFallbackThinking: false, useFallbackAuth: false },
      {
        includeThinking: true,
        useFallbackThinking: false,
        thinkingEffortOverride: 'high',
        useFallbackAuth: false
      },
      { includeThinking: true, useFallbackThinking: true, useFallbackAuth: false },
      { includeThinking: true, useFallbackThinking: true, useFallbackAuth: false }
    ])
  })

  it('user omits thinking before stripping optional features when thinking_unsupported hint arrives, then features survive', async () => {
    const { variants, attempt } = createRecorder((variant) =>
      variant.includeThinking
        ? statusResponse(
            400,
            JSON.stringify({
              error: { param: 'reasoning_effort', message: 'Unknown parameter: reasoning_effort' }
            })
          )
        : statusResponse(200)
    )
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: false
    })
    const features: OptionalRequestFeature[] = ['streamOptions', 'promptCacheKey']

    const first = await negotiate({ thinkingEffort: 'high', features, attempt })
    const second = await negotiate({ thinkingEffort: 'high', features, attempt })

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(variants).toEqual([
      {
        includeThinking: true,
        useFallbackThinking: false,
        useFallbackAuth: false,
        disabledFeatures: new Set()
      },
      {
        includeThinking: false,
        useFallbackThinking: false,
        useFallbackAuth: false,
        disabledFeatures: new Set()
      },
      {
        includeThinking: false,
        useFallbackThinking: false,
        useFallbackAuth: false,
        disabledFeatures: new Set()
      }
    ])
    expect(negotiate.isFeatureRejected('streamOptions')).toBe(false)
    expect(negotiate.isFeatureRejected('promptCacheKey')).toBe(false)
  })

  it('user isolates hinted features in order when multiple features are rejected, then remaining features survive', async () => {
    const { variants, attempt } = createRecorder((variant) => {
      if (!variant.disabledFeatures?.has('promptCacheKey')) {
        return statusResponse(
          400,
          JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key' } })
        )
      }
      if (!variant.disabledFeatures?.has('streamOptions')) {
        return statusResponse(
          400,
          JSON.stringify({ error: { message: 'Unsupported stream_options.include_usage' } })
        )
      }
      return statusResponse(200)
    })
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: false
    })
    const features: OptionalRequestFeature[] = ['toolChoiceNone', 'streamOptions', 'promptCacheKey']

    const response = await negotiate({ thinkingEffort: 'high', features, attempt })

    expect(response.status).toBe(200)
    expect(variants.map((variant) => [...(variant.disabledFeatures ?? [])])).toEqual([
      [],
      ['promptCacheKey'],
      ['promptCacheKey', 'streamOptions']
    ])
    expect(negotiate.isFeatureRejected('toolChoiceNone')).toBe(false)
    expect(negotiate.isFeatureRejected('promptCacheKey')).toBe(true)
    expect(negotiate.isFeatureRejected('streamOptions')).toBe(true)
  })

  it('user probes bounded low when none fails with thinking_disabled_unsupported, then remembers low on subsequent sends', async () => {
    const { variants, attempt } = createRecorder((variant) => {
      if (variant.includeThinking && variant.thinkingEffortOverride === undefined) {
        return statusResponse(
          400,
          JSON.stringify({ error: { message: "thinking.type 'disabled' is not supported" } })
        )
      }
      if (variant.includeThinking && !variant.useFallbackThinking) {
        return statusResponse(
          400,
          JSON.stringify({ error: { message: "thinking.type 'adaptive' is not supported" } })
        )
      }
      return statusResponse(200)
    })
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: true
    })

    const first = await negotiate({
      thinkingEffort: 'none',
      features: ['cacheControl'],
      attempt
    })
    const second = await negotiate({
      thinkingEffort: 'none',
      features: ['cacheControl'],
      attempt
    })

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(negotiate.usesFallbackThinking()).toBe(true)
    expect(negotiate.isFeatureRejected('cacheControl')).toBe(false)
    expect(variants).toEqual([
      {
        includeThinking: true,
        useFallbackThinking: false,
        useFallbackAuth: false,
        disabledFeatures: new Set()
      },
      {
        includeThinking: true,
        useFallbackThinking: false,
        thinkingEffortOverride: 'low',
        useFallbackAuth: false,
        disabledFeatures: new Set()
      },
      {
        includeThinking: true,
        useFallbackThinking: true,
        thinkingEffortOverride: 'low',
        useFallbackAuth: false,
        disabledFeatures: new Set()
      },
      {
        includeThinking: true,
        useFallbackThinking: true,
        thinkingEffortOverride: 'low',
        useFallbackAuth: false,
        disabledFeatures: new Set()
      }
    ])
  })

  it('user skips low probes when none fails with unknown or thinking_unsupported, then no duplicate variant is ever sent', async () => {
    const { variants, attempt } = createRecorder(() =>
      statusResponse(400, JSON.stringify({ error: { message: 'thinking parameter invalid' } }))
    )
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: false,
      supportsFallbackThinking: true
    })

    const response = await negotiate({
      thinkingEffort: 'none',
      features: ['cacheControl'],
      attempt
    })

    expect(response.status).toBe(400)
    expect(variants.some((variant) => variant.thinkingEffortOverride === 'low')).toBe(false)
    const keys = variants.map(
      (variant) =>
        `${variant.includeThinking}|${variant.useFallbackThinking}|${variant.thinkingEffortOverride ?? ''}|${[...(variant.disabledFeatures ?? [])].sort().join(',')}`
    )
    expect(new Set(keys).size).toBe(keys.length)
  })
})
