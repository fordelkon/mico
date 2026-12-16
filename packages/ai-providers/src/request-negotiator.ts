import type { ThinkingSelection } from './contracts'
import { responseHasContextOverflow } from './provider-error'
import { isOptimisticThinkingEffort } from './thinking-preferences'

type OptionalRequestFeature =
  | 'cacheControl'
  | 'promptCacheKey'
  | 'streamOptions'
  | 'thinkingDisabled'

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

/**
 * Owns the probe-reject-remember policy shared by optimistic providers.
 * Rejections are remembered on the provider instance (which is bound to one
 * endpoint and model), so later messages never pay the same rejected request:
 * authentication falls back at most once, each optional protocol feature falls
 * back at most once, the thinking request format falls back at most once, and a
 * rejected thinking effort is remembered per effort. Only parameter-validation
 * responses (400/422) identify an unsupported mapping (excluding explicit
 * context-overflow errors), so authentication, rate-limit, and server failures
 * remain observable.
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
    const variant: RequestVariant = {
      includeThinking: optimistic,
      useFallbackThinking: thinkingFallbackRejected,
      useFallbackAuth: authRejected
    }
    if (activeFeatures.length > 0) variant.disabledFeatures = new Set(rejectedFeatures)

    request.signal?.throwIfAborted()
    let response = await request.attempt(variant)
    if (response.status === 401 && options.supportsFallbackAuth && !authRejected) {
      authRejected = true
      variant.useFallbackAuth = true
      request.signal?.throwIfAborted()
      void response.body?.cancel().catch(() => undefined)
      response = await request.attempt(variant)
    }

    while (response.status === 400 || response.status === 422) {
      const nextFeature = activeFeatures.find((feature) => !rejectedFeatures.has(feature))
      const canFallbackThinking = variant.includeThinking && thinkingEffort !== null
      if (!nextFeature && !canFallbackThinking) return response
      try {
        if (await responseHasContextOverflow(response, request.signal)) return response
      } catch (cause) {
        void response.body?.cancel().catch(() => undefined)
        throw cause
      }
      if (nextFeature) {
        rejectedFeatures.add(nextFeature)
        variant.disabledFeatures = new Set(rejectedFeatures)
      } else if (options.supportsFallbackThinking && !thinkingFallbackRejected) {
        thinkingFallbackRejected = true
        variant.useFallbackThinking = true
      } else if (thinkingEffort !== null) {
        rejectedEfforts.add(thinkingEffort)
        variant.includeThinking = false
      }
      request.signal?.throwIfAborted()
      void response.body?.cancel().catch(() => undefined)
      response = await request.attempt(variant)
    }
    return response
  }
}

export type { OptionalRequestFeature, RequestVariant }
export { createRequestNegotiator }
