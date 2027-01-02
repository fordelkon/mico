import type { ThinkingSelection } from '@mico/protocol'
import { isNegotiatedThinkingSelection } from '../contracts/provider'
import type { OptionalRequestFeature, ParameterRejectionHint } from './rejection-hints'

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

type NegotiationPlanRequest = {
  /** The optimistic thinking selection, or null when the request never carries thinking. */
  thinkingEffort: ThinkingSelection | null
  /**
   * Optional downgraded effort to probe under primary thinking before falling
   * back to secondary thinking formats (for example, Anthropic adaptive 'max' -> 'high').
   */
  fallbackAdaptiveEffort?: ThinkingSelection
  /** Optional protocol features active on this request that may be stripped on 400/422. */
  features?: readonly OptionalRequestFeature[]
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

type NegotiatorMemory = {
  rejectedEfforts: Set<ThinkingSelection>
  downgradedEfforts: Map<ThinkingSelection, ThinkingSelection>
  rejectedFeatures: Set<OptionalRequestFeature>
  thinkingFallbackRejected: boolean
  authRejected: boolean
}

type InitialCandidate = {
  candidate: NegotiatedCandidate
  optimistic: boolean
  hasActiveFeatures: boolean
}

type FallbackCandidateOptions = {
  optimistic: boolean
  thinkingEffort: ThinkingSelection | null
  fallbackAdaptiveEffort?: ThinkingSelection
  activeDowngradedEffort?: ThinkingSelection
  allowNoneLowFallback: boolean
  supportsFallbackThinking: boolean
  thinkingFallbackRejected: boolean
  rejectedFeatures: ReadonlySet<OptionalRequestFeature>
  remainingFeatures: readonly OptionalRequestFeature[]
}

function createNegotiatorMemory(): NegotiatorMemory {
  return {
    rejectedEfforts: new Set<ThinkingSelection>(),
    downgradedEfforts: new Map<ThinkingSelection, ThinkingSelection>(),
    rejectedFeatures: new Set<OptionalRequestFeature>(),
    thinkingFallbackRejected: false,
    authRejected: false
  }
}

function collectRemainingFeatures(
  features: readonly OptionalRequestFeature[],
  rejectedFeatures: ReadonlySet<OptionalRequestFeature>
): OptionalRequestFeature[] {
  const remaining: OptionalRequestFeature[] = []
  for (const feature of features) {
    if (!rejectedFeatures.has(feature) && !remaining.includes(feature)) remaining.push(feature)
  }
  return remaining
}

function createInitialCandidate(
  request: NegotiationPlanRequest,
  memory: NegotiatorMemory
): InitialCandidate {
  const { thinkingEffort } = request
  const optimistic =
    thinkingEffort !== null &&
    isNegotiatedThinkingSelection(thinkingEffort) &&
    !memory.rejectedEfforts.has(thinkingEffort)
  const activeDowngradedEffort =
    optimistic &&
    thinkingEffort !== null &&
    (thinkingEffort === 'none' || !memory.thinkingFallbackRejected)
      ? memory.downgradedEfforts.get(thinkingEffort)
      : undefined
  return {
    optimistic,
    hasActiveFeatures: (request.features?.length ?? 0) > 0,
    candidate: {
      includeThinking: optimistic,
      useFallbackThinking: memory.thinkingFallbackRejected,
      thinkingEffortOverride: activeDowngradedEffort,
      disabledFeatures: new Set(memory.rejectedFeatures),
      commitFallbackThinking: false,
      commitRejectedEffort: false
    }
  }
}

function candidateKey(candidate: NegotiatedCandidate): string {
  const disabled = [...candidate.disabledFeatures].sort().join(',')
  return `${candidate.includeThinking ? '1' : '0'}|${candidate.useFallbackThinking ? '1' : '0'}|${candidate.thinkingEffortOverride ?? ''}|${disabled}`
}

function sameThinkingMode(a: NegotiatedCandidate, b: NegotiatedCandidate): boolean {
  return (
    a.includeThinking === b.includeThinking &&
    a.useFallbackThinking === b.useFallbackThinking &&
    a.thinkingEffortOverride === b.thinkingEffortOverride
  )
}

function sameDisabledFeatures(a: NegotiatedCandidate, b: NegotiatedCandidate): boolean {
  if (a.disabledFeatures.size !== b.disabledFeatures.size) return false
  for (const feature of a.disabledFeatures) {
    if (!b.disabledFeatures.has(feature)) return false
  }
  return true
}

function isExactFeatureAddition(
  candidate: NegotiatedCandidate,
  current: NegotiatedCandidate,
  feature: OptionalRequestFeature
): boolean {
  if (current.disabledFeatures.has(feature) || !candidate.disabledFeatures.has(feature)) {
    return false
  }
  if (candidate.disabledFeatures.size !== current.disabledFeatures.size + 1) return false
  for (const existing of current.disabledFeatures) {
    if (!candidate.disabledFeatures.has(existing)) return false
  }
  return true
}

function candidatePriority(
  candidate: NegotiatedCandidate,
  current: NegotiatedCandidate,
  hint: ParameterRejectionHint
): number {
  if (hint.kind === 'thinking_disabled_unsupported' || hint.kind === 'thinking_unsupported') {
    if (!sameThinkingMode(candidate, current) && sameDisabledFeatures(candidate, current)) return 0
    if (!sameThinkingMode(candidate, current)) return 1
    return 2
  }
  if (hint.kind === 'feature') {
    const sameThinking = sameThinkingMode(candidate, current)
    if (sameThinking && isExactFeatureAddition(candidate, current, hint.feature)) return 0
    if (sameThinking && candidate.disabledFeatures.has(hint.feature)) return 1
    if (candidate.disabledFeatures.has(hint.feature)) return 2
    return 3
  }
  return 0
}

function pickPrioritizedCandidate(
  untried: readonly NegotiatedCandidate[],
  current: NegotiatedCandidate,
  hint: ParameterRejectionHint
): NegotiatedCandidate | undefined {
  let best: NegotiatedCandidate | undefined
  let bestPriority = Number.POSITIVE_INFINITY
  for (const candidate of untried) {
    const priority = candidatePriority(candidate, current, hint)
    if (priority < bestPriority) {
      best = candidate
      bestPriority = priority
      if (priority === 0) break
    }
  }
  return best
}

function buildFallbackCandidates(options: FallbackCandidateOptions): NegotiatedCandidate[] {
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

  const deferInitialStrips =
    options.optimistic &&
    options.thinkingEffort === 'none' &&
    options.allowNoneLowFallback &&
    options.activeDowngradedEffort === undefined

  if (!deferInitialStrips) {
    pushFeatureStrips({
      includeThinking: options.optimistic,
      useFallbackThinking: options.thinkingFallbackRejected,
      thinkingEffortOverride: options.activeDowngradedEffort,
      includeBaseline: false,
      commitFallbackThinking: false,
      commitRejectedEffort: false
    })
  }

  if (options.optimistic && options.thinkingEffort !== null) {
    if (options.thinkingEffort === 'none') {
      if (options.allowNoneLowFallback && options.activeDowngradedEffort === undefined) {
        if (!options.thinkingFallbackRejected) {
          pushFeatureStrips({
            includeThinking: true,
            useFallbackThinking: false,
            thinkingEffortOverride: 'low',
            includeBaseline: true,
            commitFallbackThinking: false,
            commitDowngradedEffort: 'low',
            commitRejectedEffort: false
          })
        }
        if (options.supportsFallbackThinking) {
          pushFeatureStrips({
            includeThinking: true,
            useFallbackThinking: true,
            thinkingEffortOverride: 'low',
            includeBaseline: true,
            commitFallbackThinking: !options.thinkingFallbackRejected,
            commitDowngradedEffort: 'low',
            commitRejectedEffort: false
          })
        }
      } else if (
        options.activeDowngradedEffort !== undefined &&
        options.supportsFallbackThinking &&
        !options.thinkingFallbackRejected
      ) {
        pushFeatureStrips({
          includeThinking: true,
          useFallbackThinking: true,
          thinkingEffortOverride: options.activeDowngradedEffort,
          includeBaseline: true,
          commitFallbackThinking: true,
          commitDowngradedEffort: options.activeDowngradedEffort,
          commitRejectedEffort: false
        })
      }
      pushFeatureStrips({
        includeThinking: false,
        useFallbackThinking: options.thinkingFallbackRejected,
        includeBaseline: true,
        commitFallbackThinking: false,
        commitRejectedEffort: true
      })
      if (deferInitialStrips) {
        pushFeatureStrips({
          includeThinking: true,
          useFallbackThinking: options.thinkingFallbackRejected,
          thinkingEffortOverride: undefined,
          includeBaseline: false,
          commitFallbackThinking: false,
          commitRejectedEffort: false
        })
      }
    } else {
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
  }

  return candidates
}

function appendTargetedFeatureCandidate(
  pool: NegotiatedCandidate[],
  current: NegotiatedCandidate,
  remainingFeatures: readonly OptionalRequestFeature[],
  hint: ParameterRejectionHint
): void {
  if (
    hint.kind !== 'feature' ||
    !remainingFeatures.includes(hint.feature) ||
    current.disabledFeatures.has(hint.feature)
  ) {
    return
  }
  const disabled = new Set(current.disabledFeatures)
  disabled.add(hint.feature)
  const targeted: NegotiatedCandidate = { ...current, disabledFeatures: disabled }
  const targetedKey = candidateKey(targeted)
  if (!pool.some((item) => candidateKey(item) === targetedKey)) {
    pool.push(targeted)
  }
}

function hasUntriedFallbackCandidate(
  potentialPool: readonly NegotiatedCandidate[],
  current: NegotiatedCandidate,
  remainingFeatures: readonly OptionalRequestFeature[],
  triedKeys: ReadonlySet<string>
): boolean {
  return (
    potentialPool.some((item) => !triedKeys.has(candidateKey(item))) ||
    remainingFeatures.some((feature) => {
      if (current.disabledFeatures.has(feature)) return false
      const disabled = new Set(current.disabledFeatures)
      disabled.add(feature)
      return !triedKeys.has(candidateKey({ ...current, disabledFeatures: disabled }))
    })
  )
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

function commitNegotiatedCandidate(
  memory: NegotiatorMemory,
  thinkingEffort: ThinkingSelection | null,
  candidate: NegotiatedCandidate,
  useFallbackAuth: boolean
): void {
  if (useFallbackAuth) memory.authRejected = true
  for (const feature of candidate.disabledFeatures) memory.rejectedFeatures.add(feature)
  if (candidate.commitDowngradedEffort !== undefined && thinkingEffort !== null) {
    memory.downgradedEfforts.set(thinkingEffort, candidate.commitDowngradedEffort)
  }
  if (candidate.commitFallbackThinking) memory.thinkingFallbackRejected = true
  if (candidate.commitRejectedEffort && thinkingEffort !== null) {
    memory.downgradedEfforts.delete(thinkingEffort)
    memory.rejectedEfforts.add(thinkingEffort)
  }
}

export type { NegotiatedCandidate, NegotiationPlanRequest, NegotiatorMemory, RequestVariant }
export {
  appendTargetedFeatureCandidate,
  buildFallbackCandidates,
  candidateKey,
  candidatePriority,
  collectRemainingFeatures,
  commitNegotiatedCandidate,
  createInitialCandidate,
  createNegotiatorMemory,
  hasUntriedFallbackCandidate,
  pickPrioritizedCandidate,
  toRequestVariant
}
