import type { ThinkingSelection } from './contracts'
import { responseHasContextOverflow } from './provider-error'
import { isOptimisticThinkingEffort } from './thinking-preferences'

type OptionalRequestFeature =
  | 'cacheControl'
  | 'promptCacheKey'
  | 'streamOptions'
  | 'thinkingDisabled'
  | 'toolChoiceNone'

/**
 * One attempt's request aspects. Adapters apply these flags when building
 * their native request; the negotiator owns when each flag may be true.
 */
type RequestVariant = {
  includeThinking: boolean
  /** Use the provider's fallback thinking format (for example, budget instead of adaptive thinking). */
  useFallbackThinking: boolean
  /** Use the fallback authentication variant (for example, bearer instead of x-api-key). */
  useFallbackAuth: boolean
  /** Optional protocol features rejected on this endpoint and omitted from this attempt. */
  disabledFeatures?: ReadonlySet<OptionalRequestFeature>
}

type NegotiatedRequest = {
  /** The optimistic thinking selection, or null when the request never carries thinking. */
  signal?: AbortSignal
  thinkingEffort: ThinkingSelection | null
  /** Optional protocol features active on this request that may be stripped on 400/422. */
  features?: readonly OptionalRequestFeature[]
  attempt: (variant: RequestVariant) => Promise<Response>
}

function isNegotiatedThinkingEffort(selection: ThinkingSelection): boolean {
  return isOptimisticThinkingEffort(selection) || selection === 'minimal' || selection === 'max'
}

type NegotiatedCandidate = {
  includeThinking: boolean
  useFallbackThinking: boolean
  disabledFeatures: ReadonlySet<OptionalRequestFeature>
  commitFallbackThinking: boolean
  commitRejectedEffort: boolean
}

function buildFallbackCandidates(options: {
  optimistic: boolean
  thinkingEffort: ThinkingSelection | null
  supportsFallbackThinking: boolean
  thinkingFallbackRejected: boolean
  rejectedFeatures: ReadonlySet<OptionalRequestFeature>
  remainingFeatures: readonly OptionalRequestFeature[]
}): NegotiatedCandidate[] {
  const candidates: NegotiatedCandidate[] = []

  const pushFeatureStrips = (mode: {
    includeThinking: boolean
    useFallbackThinking: boolean
    includeBaseline: boolean
    commitFallbackThinking: boolean
    commitRejectedEffort: boolean
  }): void => {
    const disabled = new Set(options.rejectedFeatures)
    if (mode.includeBaseline) {
      candidates.push({
        includeThinking: mode.includeThinking,
        useFallbackThinking: mode.useFallbackThinking,
        disabledFeatures: new Set(disabled),
        commitFallbackThinking: mode.commitFallbackThinking,
        commitRejectedEffort: mode.commitRejectedEffort
      })
    }
    for (const feature of options.remainingFeatures) {
      disabled.add(feature)
      candidates.push({
        includeThinking: mode.includeThinking,
        useFallbackThinking: mode.useFallbackThinking,
        disabledFeatures: new Set(disabled),
        commitFallbackThinking: mode.commitFallbackThinking,
        commitRejectedEffort: mode.commitRejectedEffort
      })
    }
  }

  pushFeatureStrips({
    includeThinking: options.optimistic,
    useFallbackThinking: options.thinkingFallbackRejected,
    includeBaseline: false,
    commitFallbackThinking: false,
    commitRejectedEffort: false
  })

  if (options.optimistic && options.thinkingEffort !== null) {
    let triedFallbackThinking = options.thinkingFallbackRejected
    if (options.supportsFallbackThinking && !options.thinkingFallbackRejected) {
      triedFallbackThinking = true
      pushFeatureStrips({
        includeThinking: true,
        useFallbackThinking: true,
        includeBaseline: true,
        commitFallbackThinking: true,
        commitRejectedEffort: false
      })
    }
    pushFeatureStrips({
      includeThinking: false,
      useFallbackThinking: triedFallbackThinking,
      includeBaseline: true,
      commitFallbackThinking: false,
      commitRejectedEffort: true
    })
  }

  return candidates
}

function toRequestVariant(
  candidate: NegotiatedCandidate,
  useFallbackAuth: boolean,
  hasActiveFeatures: boolean
): RequestVariant {
  const variant: RequestVariant = {
    includeThinking: candidate.includeThinking,
    useFallbackThinking: candidate.useFallbackThinking,
    useFallbackAuth
  }
  if (hasActiveFeatures) variant.disabledFeatures = new Set(candidate.disabledFeatures)
  return variant
}

/**
 * Owns the probe-reject-remember policy shared by optimistic providers.
 * Rejections are tracked tentatively per request and committed to the provider
 * instance only after a retry succeeds (2xx), so unrelated 400/422 errors or
 * adaptive-thinking rejections never permanently poison optional features like
 * prompt caching. Only parameter-validation responses (400/422) identify an
 * unsupported mapping (excluding explicit context-overflow errors), so
 * authentication, rate-limit, and server failures remain observable.
 */
function createRequestNegotiator(options: {
  supportsFallbackAuth: boolean
  supportsFallbackThinking: boolean
}) {
  const rejectedEfforts = new Set<ThinkingSelection>()
  const rejectedFeatures = new Set<OptionalRequestFeature>()
  let thinkingFallbackRejected = false
  let authRejected = false

  return async function send(request: NegotiatedRequest): Promise<Response> {
    const { thinkingEffort } = request
    const optimistic =
      thinkingEffort !== null &&
      isNegotiatedThinkingEffort(thinkingEffort) &&
      !rejectedEfforts.has(thinkingEffort)
    const activeFeatures = request.features ?? []
    const hasActiveFeatures = activeFeatures.length > 0
    const remainingFeatures: OptionalRequestFeature[] = []
    for (const feature of activeFeatures) {
      if (!rejectedFeatures.has(feature) && !remainingFeatures.includes(feature)) {
        remainingFeatures.push(feature)
      }
    }

    let tentativeFallbackAuth = authRejected
    let current: NegotiatedCandidate = {
      includeThinking: optimistic,
      useFallbackThinking: thinkingFallbackRejected,
      disabledFeatures: new Set(rejectedFeatures),
      commitFallbackThinking: false,
      commitRejectedEffort: false
    }

    request.signal?.throwIfAborted()
    let response = await request.attempt(
      toRequestVariant(current, tentativeFallbackAuth, hasActiveFeatures)
    )
    if (response.status === 401 && options.supportsFallbackAuth && !tentativeFallbackAuth) {
      tentativeFallbackAuth = true
      request.signal?.throwIfAborted()
      void response.body?.cancel().catch(() => undefined)
      response = await request.attempt(
        toRequestVariant(current, tentativeFallbackAuth, hasActiveFeatures)
      )
    }

    if (response.status === 400 || response.status === 422) {
      const candidates = buildFallbackCandidates({
        optimistic,
        thinkingEffort,
        supportsFallbackThinking: options.supportsFallbackThinking,
        thinkingFallbackRejected,
        rejectedFeatures,
        remainingFeatures
      })
      for (const nextCandidate of candidates) {
        if (response.status !== 400 && response.status !== 422) break
        try {
          if (await responseHasContextOverflow(response, request.signal)) return response
        } catch (cause) {
          void response.body?.cancel().catch(() => undefined)
          throw cause
        }
        current = nextCandidate
        request.signal?.throwIfAborted()
        void response.body?.cancel().catch(() => undefined)
        response = await request.attempt(
          toRequestVariant(current, tentativeFallbackAuth, hasActiveFeatures)
        )
      }
    }

    if (response.ok) {
      if (tentativeFallbackAuth) authRejected = true
      for (const feature of current.disabledFeatures) rejectedFeatures.add(feature)
      if (current.commitFallbackThinking) thinkingFallbackRejected = true
      if (current.commitRejectedEffort && thinkingEffort !== null) {
        rejectedEfforts.add(thinkingEffort)
      }
    }
    return response
  }
}

export type { OptionalRequestFeature, RequestVariant }
export { createRequestNegotiator }
