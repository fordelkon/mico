import {
  appendTargetedFeatureCandidate,
  buildFallbackCandidates,
  candidateKey,
  collectRemainingFeatures,
  commitNegotiatedCandidate,
  createInitialCandidate,
  createNegotiatorMemory,
  hasUntriedFallbackCandidate,
  type NegotiatedCandidate,
  type NegotiationPlanRequest,
  type NegotiatorMemory,
  pickPrioritizedCandidate,
  type RequestVariant,
  toRequestVariant
} from './candidate-planner'
import { inspectParameterRejection, type OptionalRequestFeature } from './rejection-hints'

type NegotiatedRequest = NegotiationPlanRequest & {
  signal?: AbortSignal
  attempt: (variant: RequestVariant) => Promise<Response>
}

type RequestNegotiator = ((request: NegotiatedRequest) => Promise<Response>) & {
  /** True after a 2xx retry confirmed that primary thinking fell back to the secondary format. */
  readonly usesFallbackThinking: () => boolean
  /** True after a 2xx retry confirmed that an optional feature is unsupported on this endpoint. */
  readonly isFeatureRejected: (feature: OptionalRequestFeature) => boolean
}

type NegotiatorOptions = {
  supportsFallbackAuth: boolean
  supportsFallbackThinking: boolean
}

async function attemptWithAuthFallback(
  request: NegotiatedRequest,
  options: NegotiatorOptions,
  candidate: NegotiatedCandidate,
  useFallbackAuth: boolean,
  hasActiveFeatures: boolean
): Promise<{ response: Response; useFallbackAuth: boolean }> {
  request.signal?.throwIfAborted()
  let response = await request.attempt(
    toRequestVariant(candidate, useFallbackAuth, hasActiveFeatures)
  )
  if (response.status === 401 && options.supportsFallbackAuth && !useFallbackAuth) {
    request.signal?.throwIfAborted()
    void response.body?.cancel().catch(() => undefined)
    response = await request.attempt(toRequestVariant(candidate, true, hasActiveFeatures))
    return { response, useFallbackAuth: true }
  }
  return { response, useFallbackAuth }
}

async function retryParameterVariants(
  request: NegotiatedRequest,
  options: NegotiatorOptions,
  memory: NegotiatorMemory,
  initial: {
    response: Response
    candidate: NegotiatedCandidate
    optimistic: boolean
    hasActiveFeatures: boolean
    useFallbackAuth: boolean
  }
): Promise<{ response: Response; candidate: NegotiatedCandidate }> {
  let { response, candidate } = initial
  if (response.status !== 400 && response.status !== 422) return { response, candidate }

  const remainingFeatures = collectRemainingFeatures(
    request.features ?? [],
    memory.rejectedFeatures
  )
  if (!initial.optimistic && remainingFeatures.length === 0) return { response, candidate }

  const triedKeys = new Set<string>([candidateKey(candidate)])
  let allowNoneLowFallback = false

  const getPool = (allowNoneLow: boolean): NegotiatedCandidate[] =>
    buildFallbackCandidates({
      optimistic: initial.optimistic,
      thinkingEffort: request.thinkingEffort,
      fallbackAdaptiveEffort: request.fallbackAdaptiveEffort,
      activeDowngradedEffort: initial.candidate.thinkingEffortOverride,
      allowNoneLowFallback: allowNoneLow,
      supportsFallbackThinking: options.supportsFallbackThinking,
      thinkingFallbackRejected: memory.thinkingFallbackRejected,
      rejectedFeatures: memory.rejectedFeatures,
      remainingFeatures
    })

  while (response.status === 400 || response.status === 422) {
    const couldUnlockNoneLow =
      !allowNoneLowFallback &&
      initial.optimistic &&
      request.thinkingEffort === 'none' &&
      initial.candidate.thinkingEffortOverride === undefined &&
      candidate.includeThinking &&
      candidate.thinkingEffortOverride === undefined
    const potentialPool = getPool(allowNoneLowFallback || couldUnlockNoneLow)
    if (!hasUntriedFallbackCandidate(potentialPool, candidate, remainingFeatures, triedKeys)) break

    const hint = await inspectParameterRejection(response, request.signal)
    if (hint.kind === 'context_overflow') return { response, candidate }
    if (
      hint.kind === 'thinking_disabled_unsupported' &&
      initial.optimistic &&
      request.thinkingEffort === 'none' &&
      initial.candidate.thinkingEffortOverride === undefined
    ) {
      allowNoneLowFallback = true
    }

    const pool = getPool(allowNoneLowFallback)
    appendTargetedFeatureCandidate(pool, candidate, remainingFeatures, hint)

    const untried = pool.filter((item) => !triedKeys.has(candidateKey(item)))
    const nextCandidate = pickPrioritizedCandidate(untried, candidate, hint)
    if (!nextCandidate) break

    candidate = nextCandidate
    triedKeys.add(candidateKey(candidate))
    request.signal?.throwIfAborted()
    void response.body?.cancel().catch(() => undefined)
    response = await request.attempt(
      toRequestVariant(candidate, initial.useFallbackAuth, initial.hasActiveFeatures)
    )
  }
  return { response, candidate }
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
function createRequestNegotiator(options: NegotiatorOptions): RequestNegotiator {
  const memory = createNegotiatorMemory()

  async function send(request: NegotiatedRequest): Promise<Response> {
    const initial = createInitialCandidate(request, memory)
    const firstAttempt = await attemptWithAuthFallback(
      request,
      options,
      initial.candidate,
      memory.authRejected,
      initial.hasActiveFeatures
    )
    const negotiated = await retryParameterVariants(request, options, memory, {
      response: firstAttempt.response,
      candidate: initial.candidate,
      optimistic: initial.optimistic,
      hasActiveFeatures: initial.hasActiveFeatures,
      useFallbackAuth: firstAttempt.useFallbackAuth
    })
    if (negotiated.response.ok) {
      commitNegotiatedCandidate(
        memory,
        request.thinkingEffort,
        negotiated.candidate,
        firstAttempt.useFallbackAuth
      )
    }
    return negotiated.response
  }

  return Object.assign(send, {
    usesFallbackThinking: () => memory.thinkingFallbackRejected,
    isFeatureRejected: (feature: OptionalRequestFeature) => memory.rejectedFeatures.has(feature)
  })
}

export type { RequestNegotiator }
export { createRequestNegotiator }
