import { describe, expect, it } from 'vitest'

import {
  createRequestNegotiator,
  type OptionalRequestFeature,
  type RequestVariant
} from '../request-negotiator'

function statusResponse(status: number, body?: string): Response {
  return new Response(body ?? null, { status })
}

function createRecorder(responses: Response[]) {
  const variants: RequestVariant[] = []
  const attempt = async (variant: RequestVariant) => {
    variants.push({ ...variant })
    return responses[Math.min(variants.length, responses.length) - 1]
  }
  return { variants, attempt }
}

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

  it('user sees server failures stay observable when the endpoint errors, then no retry hides them', async () => {
    const { variants, attempt } = createRecorder([statusResponse(500)])
    const negotiate = createRequestNegotiator({
      supportsFallbackAuth: true,
      supportsFallbackThinking: true
    })

    const response = await negotiate({ thinkingEffort: 'high', attempt })

    expect(response.status).toBe(500)
    expect(variants).toHaveLength(1)
  })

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
})
