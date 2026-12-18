import type { ThinkingSelection } from '../contracts'
import { responseHasContextOverflow } from './provider-error'
import { isOptimisticThinkingEffort } from '../thinking-preferences'

type OptionalRequestFeature =
  | 'cacheControl'
  | 'cacheControlTtl'
  | 'promptCacheKey'
  | 'promptCacheRetention'
  | 'reasoningEncryptedContent'
  | 'streamOptions'
  | 'toolChoiceNone'

/**
 * One attempt's request aspects. Adapters apply these flags when building
 * their native request; the negotiator owns when each flag may be true.
 */
type RequestVariant = {
  includeThinking: boolean
  /** Use the provider's fallback thinking format (for example, budget instead of adaptive thinking). */
  useFallbackThinking: boolean
  /** Downgraded effort to use in place of the requested effort while keeping primary thinking mode. */
  thinkingEffortOverride?: ThinkingSelection
  /** Use the fallback authentication variant (for example, bearer instead of x-api-key). */
  useFallbackAuth: boolean
  /** Optional protocol features rejected on this endpoint and omitted from this attempt. */
  disabledFeatures?: ReadonlySet<OptionalRequestFeature>
}

type NegotiatedRequest = {
  /** The optimistic thinking selection, or null when the request never carries thinking. */
  signal?: AbortSignal
  thinkingEffort: ThinkingSelection | null
  /**
   * Optional downgraded effort to probe under primary thinking before falling
   * back to secondary thinking formats (for example, Anthropic adaptive 'max' -> 'high').
   */
  fallbackAdaptiveEffort?: ThinkingSelection
  /** Optional protocol features active on this request that may be stripped on 400/422. */
  features?: readonly OptionalRequestFeature[]
  attempt: (variant: RequestVariant) => Promise<Response>
}

type RequestNegotiator = ((request: NegotiatedRequest) => Promise<Response>) & {
  /** True after a 2xx retry confirmed that primary thinking fell back to the secondary format. */
  readonly usesFallbackThinking: () => boolean
  /** True after a 2xx retry confirmed that an optional feature is unsupported on this endpoint. */
  readonly isFeatureRejected: (feature: OptionalRequestFeature) => boolean
}

function isNegotiatedThinkingEffort(selection: ThinkingSelection): boolean {
  return isOptimisticThinkingEffort(selection) || selection === 'minimal' || selection === 'max'
}

type NegotiatedCandidate = {
  includeThinking: boolean
  useFallbackThinking: boolean
  thinkingEffortOverride?: ThinkingSelection
  disabledFeatures: ReadonlySet<OptionalRequestFeature>
  commitFallbackThinking: boolean
  commitDowngradedEffort?: ThinkingSelection
  commitRejectedEffort: boolean
}

function buildFallbackCandidates(options: {
  optimistic: boolean
  thinkingEffort: ThinkingSelection | null
  fallbackAdaptiveEffort?: ThinkingSelection
  activeDowngradedEffort?: ThinkingSelection
  supportsFallbackThinking: boolean
  thinkingFallbackRejected: boolean
  rejectedFeatures: ReadonlySet<OptionalRequestFeature>
  remainingFeatures: readonly OptionalRequestFeature[]
}): NegotiatedCandidate[] {
  const candidates: NegotiatedCandidate[] = []

  const pushFeatureStrips = (mode: {
    includeThinking: boolean
    useFallbackThinking: boolean
    thinkingEffortOverride?: ThinkingSelection
    includeBaseline: boolean
    commitFallbackThinking: boolean
    commitDowngradedEffort?: ThinkingSelection
    commitRejectedEffort: boolean
  }): void => {
    const baseDisabled = options.rejectedFeatures
    if (mode.includeBaseline) {
      candidates.push({
        includeThinking: mode.includeThinking,
        useFallbackThinking: mode.useFallbackThinking,
        thinkingEffortOverride: mode.thinkingEffortOverride,
        disabledFeatures: new Set(baseDisabled),
        commitFallbackThinking: mode.commitFallbackThinking,
        commitDowngradedEffort: mode.commitDowngradedEffort,
        commitRejectedEffort: mode.commitRejectedEffort
      })
    }
    // Probe single-feature isolation strips first so rejecting one feature
    // (for example promptCacheKey) never disables unrelated features.
    for (const feature of options.remainingFeatures) {
      const disabled = new Set(baseDisabled)
      disabled.add(feature)
      candidates.push({
        includeThinking: mode.includeThinking,
        useFallbackThinking: mode.useFallbackThinking,
        thinkingEffortOverride: mode.thinkingEffortOverride,
        disabledFeatures: disabled,
        commitFallbackThinking: mode.commitFallbackThinking,
        commitDowngradedEffort: mode.commitDowngradedEffort,
        commitRejectedEffort: mode.commitRejectedEffort
      })
    }
    // Fall back to cumulative multi-feature strips only when single-feature
    // isolation was insufficient (multiple optional features rejected together).
    if (options.remainingFeatures.length > 1) {
      const [firstFeature, ...restFeatures] = options.remainingFeatures
      if (firstFeature !== undefined) {
        const cumulative = new Set(baseDisabled)
        cumulative.add(firstFeature)
        for (const feature of restFeatures) {
          cumulative.add(feature)
          candidates.push({
            includeThinking: mode.includeThinking,
            useFallbackThinking: mode.useFallbackThinking,
            thinkingEffortOverride: mode.thinkingEffortOverride,
            disabledFeatures: new Set(cumulative),
            commitFallbackThinking: mode.commitFallbackThinking,
            commitDowngradedEffort: mode.commitDowngradedEffort,
            commitRejectedEffort: mode.commitRejectedEffort
          })
        }
      }
    }
  }

  pushFeatureStrips({
    includeThinking: options.optimistic,
    useFallbackThinking: options.thinkingFallbackRejected,
    thinkingEffortOverride: options.activeDowngradedEffort,
    includeBaseline: false,
    commitFallbackThinking: false,
    commitRejectedEffort: false
  })

  if (options.optimistic && options.thinkingEffort !== null) {
    if (
      !options.thinkingFallbackRejected &&
      options.fallbackAdaptiveEffort !== undefined &&
      options.activeDowngradedEffort === undefined &&
      options.fallbackAdaptiveEffort !== options.thinkingEffort
    ) {
      pushFeatureStrips({
        includeThinking: true,
        useFallbackThinking: false,
        thinkingEffortOverride: options.fallbackAdaptiveEffort,
        includeBaseline: true,
        commitFallbackThinking: false,
        commitDowngradedEffort: options.fallbackAdaptiveEffort,
        commitRejectedEffort: false
      })
    }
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
  if (candidate.thinkingEffortOverride !== undefined) {
    variant.thinkingEffortOverride = candidate.thinkingEffortOverride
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
}): RequestNegotiator {
  const rejectedEfforts = new Set<ThinkingSelection>()
  const downgradedEfforts = new Map<ThinkingSelection, ThinkingSelection>()
  const rejectedFeatures = new Set<OptionalRequestFeature>()
  let thinkingFallbackRejected = false
  let authRejected = false

  async function send(request: NegotiatedRequest): Promise<Response> {
    const { thinkingEffort } = request
    const optimistic =
      thinkingEffort !== null &&
      isNegotiatedThinkingEffort(thinkingEffort) &&
      !rejectedEfforts.has(thinkingEffort)
    const activeDowngradedEffort =
      optimistic && !thinkingFallbackRejected && thinkingEffort !== null
        ? downgradedEfforts.get(thinkingEffort)
        : undefined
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
      thinkingEffortOverride: activeDowngradedEffort,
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
        fallbackAdaptiveEffort: request.fallbackAdaptiveEffort,
        activeDowngradedEffort,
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
      if (current.commitDowngradedEffort !== undefined && thinkingEffort !== null) {
        downgradedEfforts.set(thinkingEffort, current.commitDowngradedEffort)
      }
      if (current.commitFallbackThinking) thinkingFallbackRejected = true
      if (current.commitRejectedEffort && thinkingEffort !== null) {
        rejectedEfforts.add(thinkingEffort)
      }
    }
    return response
  }

  return Object.assign(send, {
    usesFallbackThinking: () => thinkingFallbackRejected,
    isFeatureRejected: (feature: OptionalRequestFeature) => rejectedFeatures.has(feature)
  })
}

export type { OptionalRequestFeature, RequestNegotiator, RequestVariant }
export { createRequestNegotiator }
