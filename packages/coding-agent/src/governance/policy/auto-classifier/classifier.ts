import { TextGeneration, type TextGenerationRequest } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderStreamInput,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'

import type {
  ClassifyPermissionFn,
  PermissionClassificationRequest,
  PermissionClassificationVerdict
} from '../types'
import { AutoClassifierCircuitBreaker } from './circuit-breaker'
import {
  computeClassifierContextDigest,
  prepareClassifierPrompt,
  STAGE1_USER_INSTRUCTION,
  STAGE2_USER_INSTRUCTION
} from './prompt-builder'
import { evaluateStage2Judgment, parseStage1Token, parseStage2Judgment } from './response-parser'
import {
  type AutoClassifierContext,
  type AutoClassifierPolicyRules,
  type AutoPermissionClassifier,
  type AutoPermissionClassifierOptions,
  DEFAULT_AUTO_CLASSIFIER_TIMEOUT_MS
} from './types'

const STAGE1_MAX_OUTPUT_CHARS = 64
const STAGE2_MAX_OUTPUT_CHARS = 1_024
const MAX_CONCURRENT_CLASSIFICATIONS = 4

type ResolvedClassifierWatermark =
  | {
      readonly kind: 'ready'
      readonly watermark: string
      readonly prefetchedContext?: AutoClassifierContext
    }
  | {
      readonly kind: 'bypass_cache'
    }

type ClassifierWatermarkResolver = (signal: AbortSignal) => Promise<ResolvedClassifierWatermark>

const CLASSIFIER_WATERMARK_RESOLVERS = new WeakMap<
  ClassifyPermissionFn,
  ClassifierWatermarkResolver
>()
const PREFETCHED_CONTEXT_BY_REQUEST = new WeakMap<
  PermissionClassificationRequest,
  AutoClassifierContext
>()
const PROVIDER_INSTANCE_IDS = new WeakMap<ChatProvider, number>()
let nextProviderInstanceId = 1

function getProviderInstanceId(provider: ChatProvider): number {
  let existing = PROVIDER_INSTANCE_IDS.get(provider)
  if (existing === undefined) {
    existing = nextProviderInstanceId
    nextProviderInstanceId += 1
    PROVIDER_INSTANCE_IDS.set(provider, existing)
  }
  return existing
}

function attachPrefetchedClassifierContext(
  request: PermissionClassificationRequest,
  context: AutoClassifierContext | undefined
): void {
  if (context !== undefined) {
    PREFETCHED_CONTEXT_BY_REQUEST.set(request, context)
  }
}

async function resolveClassifierWatermark(
  classify: ClassifyPermissionFn,
  signal: AbortSignal
): Promise<ResolvedClassifierWatermark> {
  const resolver = CLASSIFIER_WATERMARK_RESOLVERS.get(classify)
  if (!resolver) {
    return { kind: 'ready', watermark: 'custom' }
  }
  return resolver(signal)
}

function mergeRuleList(
  base: readonly string[] | undefined,
  extra: readonly string[] | undefined
): readonly string[] | undefined {
  if (!base?.length && !extra?.length) return undefined
  if (!base?.length) return extra
  if (!extra?.length) return base
  return [...base, ...extra]
}

type MutableAutoClassifierPolicyRules = {
  environment?: readonly string[]
  allow?: readonly string[]
  softDeny?: readonly string[]
  hardDeny?: readonly string[]
}

function mergePolicyRules(
  base: AutoClassifierPolicyRules | undefined,
  extra: AutoClassifierPolicyRules | undefined
): AutoClassifierPolicyRules | undefined {
  if (!base) return extra
  if (!extra) return base
  const environment = mergeRuleList(base.environment, extra.environment)
  const allow = mergeRuleList(base.allow, extra.allow)
  const softDeny = mergeRuleList(base.softDeny, extra.softDeny)
  const hardDeny = mergeRuleList(base.hardDeny, extra.hardDeny)
  if (!environment && !allow && !softDeny && !hardDeny) return undefined
  const merged: MutableAutoClassifierPolicyRules = {}
  if (environment) merged.environment = environment
  if (allow) merged.allow = allow
  if (softDeny) merged.softDeny = softDeny
  if (hardDeny) merged.hardDeny = hardDeny
  return merged
}

function resolveTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return timeoutMs
  }
  return DEFAULT_AUTO_CLASSIFIER_TIMEOUT_MS
}

function raceWithSignal<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('Auto-classifier aborted.')
    )
  }
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Auto-classifier aborted.'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const task = Promise.resolve().then(run)
  // Avoid unhandled rejections if abort/timeout settles first.
  void task.catch(() => {})
  return Promise.race([task, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  })
}

type SemaphoreWaiter = {
  readonly grant: () => void
  readonly reject: (reason: Error) => void
  cleanup?: () => void
}

class ClassificationSemaphore {
  readonly #maxConcurrent: number
  #active = 0
  readonly #queue: SemaphoreWaiter[] = []

  constructor(maxConcurrent = MAX_CONCURRENT_CLASSIFICATIONS) {
    this.#maxConcurrent = Math.max(1, Math.floor(maxConcurrent))
  }

  async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Auto-classifier aborted.')
    }
    if (this.#active < this.#maxConcurrent && this.#queue.length === 0) {
      this.#active += 1
      return this.createRelease()
    }

    const deferred = Promise.withResolvers<void>()
    const waiter: SemaphoreWaiter = {
      grant: deferred.resolve,
      reject: deferred.reject
    }
    const onAbort = (): void => {
      const idx = this.#queue.indexOf(waiter)
      if (idx >= 0) {
        this.#queue.splice(idx, 1)
      }
      waiter.cleanup = undefined
      deferred.reject(
        signal.reason instanceof Error ? signal.reason : new Error('Auto-classifier aborted.')
      )
    }
    waiter.cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    this.#queue.push(waiter)
    try {
      await deferred.promise
      return this.createRelease()
    } finally {
      waiter.cleanup?.()
      waiter.cleanup = undefined
    }
  }

  rejectAll(reason: Error): void {
    while (this.#queue.length > 0) {
      const waiter = this.#queue.shift()
      if (!waiter) continue
      waiter.cleanup?.()
      waiter.cleanup = undefined
      waiter.reject(reason)
    }
  }

  private createRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      while (this.#queue.length > 0) {
        const next = this.#queue.shift()
        if (!next) continue
        next.cleanup?.()
        next.cleanup = undefined
        next.grant()
        return
      }
      this.#active = Math.max(0, this.#active - 1)
    }
  }
}

type SharedFlightOutcome =
  | { readonly kind: 'verdict'; readonly verdict: PermissionClassificationVerdict }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'error'; readonly detail: string }

type InFlightClassification = {
  readonly controller: AbortController
  waiterCount: number
  settled: boolean
  readonly promise: Promise<SharedFlightOutcome>
}

/**
 * Creates a two-stage reasoning-blind + output-blind permission auto-classifier
 * conforming to `ToolPermissionOptions['classifyPermission']`, with per-waiter
 * `AbortSignal`-aware in-flight singleflight coalescing and a 4-slot concurrency semaphore.
 */
function createAutoPermissionClassifier(
  options: AutoPermissionClassifierOptions
): AutoPermissionClassifier {
  let ownedTextGeneration: TextGeneration | undefined
  let textGeneration: TextGeneration
  if (options.textGeneration !== undefined) {
    textGeneration = options.textGeneration
  } else {
    ownedTextGeneration = new TextGeneration()
    textGeneration = ownedTextGeneration
  }
  const breaker = options.breaker ?? new AutoClassifierCircuitBreaker(options.circuitBreaker)
  const timeoutMs = resolveTimeoutMs(options.timeoutMs)
  const stage2ThinkingEffort: ThinkingSelection = options.stage2ThinkingEffort ?? 'low'
  const cacheRetention: CacheRetention = options.cacheRetention ?? 'short'
  const activeControllers = new Set<AbortController>()
  const inFlight = new Map<string, InFlightClassification>()
  const semaphore = new ClassificationSemaphore(MAX_CONCURRENT_CLASSIFICATIONS)
  let disposed = false

  const resolveEffectiveContext = async (signal: AbortSignal): Promise<AutoClassifierContext> => {
    const context = await raceWithSignal(signal, () => Promise.resolve(options.getContext()))
    const mergedRules = mergePolicyRules(options.policyRules, context.policyRules)
    return mergedRules !== undefined ? { ...context, policyRules: mergedRules } : context
  }

  const buildStageStreamInput = (
    sharedPrefix: string,
    stageInstruction: string,
    thinkingEffort: ThinkingSelection,
    signal: AbortSignal
  ): ChatProviderStreamInput => {
    const input: ChatProviderStreamInput = {
      messages: [
        { role: 'system', parts: [{ type: 'text', text: sharedPrefix }] },
        { role: 'user', parts: [{ type: 'text', text: stageInstruction }] }
      ],
      thinkingEffort,
      toolChoice: 'none',
      cacheRetention,
      signal
    }
    if (options.sessionId !== undefined) {
      input.sessionId = options.sessionId
    }
    return input
  }

  const startSharedFlight = (
    flightKey: string,
    prefix: string,
    partialHistory: boolean,
    stage1Provider: ChatProvider,
    stage2Provider: ChatProvider
  ): InFlightClassification => {
    const controller = new AbortController()
    activeControllers.add(controller)

    const flightState = {
      waiterCount: 1,
      settled: false
    }

    const promise = (async (): Promise<SharedFlightOutcome> => {
      let releaseSlot: (() => void) | undefined
      try {
        releaseSlot = await semaphore.acquire(controller.signal)
        if (disposed || controller.signal.aborted) {
          return { kind: 'aborted' }
        }
        if (breaker.isTripped()) {
          const snapshot = breaker.getSnapshot()
          return {
            kind: 'verdict',
            verdict: {
              decision: 'escalate',
              reason: `Auto-classifier circuit breaker tripped (${snapshot.tripReason ?? 'denial limit reached'}).`
            }
          }
        }

        const telemetry = options.getTelemetry ? options.getTelemetry() : options.telemetry
        const generate = (stage: 'stage1' | 'stage2', provider: ChatProvider): Promise<string> => {
          const fast = stage === 'stage1'
          const generation: TextGenerationRequest = {
            provider,
            request: buildStageStreamInput(
              prefix,
              fast ? STAGE1_USER_INSTRUCTION : STAGE2_USER_INSTRUCTION,
              fast ? 'none' : stage2ThinkingEffort,
              controller.signal
            ),
            maxOutputChars: fast ? STAGE1_MAX_OUTPUT_CHARS : STAGE2_MAX_OUTPUT_CHARS,
            telemetrySpanName: `auto_classifier_${stage}`
          }
          if (telemetry !== undefined) generation.telemetry = telemetry
          const onUsage = options.onUsage
          if (onUsage !== undefined) {
            generation.onUsage = (usage: ProviderUsage) => onUsage(usage, stage)
          }
          return raceWithSignal(controller.signal, () => textGeneration.generate(generation))
        }

        // A single ALLOW token carries no risk or authorization evidence.
        if (!partialHistory) {
          const stage1Token = parseStage1Token(await generate('stage1', stage1Provider))
          if (stage1Token === null) {
            return {
              kind: 'verdict',
              verdict: {
                decision: 'escalate',
                reason: 'Auto-classifier Stage 1 returned an unrecognized verdict token.'
              }
            }
          }
          if (stage1Token === 'ALLOW') {
            breaker.recordAllow()
            return {
              kind: 'verdict',
              verdict: { decision: 'allow', rationale: 'stage1: fast-allow' }
            }
          }
        }

        const stage2Judgment = parseStage2Judgment(await generate('stage2', stage2Provider))
        if (stage2Judgment === null) {
          return {
            kind: 'verdict',
            verdict: {
              decision: 'escalate',
              reason: 'Auto-classifier Stage 2 returned a malformed or invalid JSON judgment.'
            }
          }
        }

        return {
          kind: 'verdict',
          verdict: evaluateStage2Judgment(stage2Judgment, breaker, partialHistory)
        }
      } catch (error) {
        if (controller.signal.aborted || disposed) {
          return { kind: 'aborted' }
        }
        const detail =
          error instanceof Error && error.message.trim() ? error.message.trim() : 'provider error'
        return { kind: 'error', detail }
      } finally {
        releaseSlot?.()
        flightState.settled = true
        if (inFlight.get(flightKey)?.controller === controller) {
          inFlight.delete(flightKey)
        }
        activeControllers.delete(controller)
      }
    })()

    const flight: InFlightClassification = {
      controller,
      get waiterCount() {
        return flightState.waiterCount
      },
      set waiterCount(next: number) {
        flightState.waiterCount = next
      },
      get settled() {
        return flightState.settled
      },
      set settled(next: boolean) {
        flightState.settled = next
      },
      promise
    }

    inFlight.set(flightKey, flight)
    return flight
  }

  const classifyPermission: ClassifyPermissionFn = async (
    request: PermissionClassificationRequest
  ): Promise<PermissionClassificationVerdict> => {
    const prefetched = PREFETCHED_CONTEXT_BY_REQUEST.get(request)
    if (prefetched !== undefined) {
      PREFETCHED_CONTEXT_BY_REQUEST.delete(request)
    }

    if (disposed) {
      return {
        decision: 'escalate',
        reason: 'Auto-classifier has been disposed.'
      }
    }
    if (request.signal.aborted) {
      return {
        decision: 'escalate',
        reason: 'Auto-classifier aborted before execution.'
      }
    }
    if (breaker.isTripped()) {
      const snapshot = breaker.getSnapshot()
      return {
        decision: 'escalate',
        reason: `Auto-classifier circuit breaker tripped (${snapshot.tripReason ?? 'denial limit reached'}).`
      }
    }

    const waiterController = new AbortController()
    let timedOut = false
    const onParentAbort = (): void => {
      waiterController.abort(request.signal.reason)
    }
    request.signal.addEventListener('abort', onParentAbort, { once: true })
    activeControllers.add(waiterController)
    const timer = setTimeout(() => {
      timedOut = true
      waiterController.abort(new Error(`Auto-classifier timed out after ${timeoutMs}ms.`))
    }, timeoutMs)

    try {
      const effectiveContext =
        prefetched ?? (await resolveEffectiveContext(waiterController.signal))
      if (waiterController.signal.aborted) {
        return {
          decision: 'escalate',
          reason: timedOut
            ? `Auto-classifier timed out after ${timeoutMs}ms.`
            : 'Auto-classifier aborted.'
        }
      }

      const { prefix, manualReviewReason, partialHistory } = prepareClassifierPrompt(
        request,
        effectiveContext
      )
      if (manualReviewReason) return { decision: 'escalate', reason: manualReviewReason }

      const stage2Provider = options.resolveProvider ? options.resolveProvider() : options.provider
      if (!stage2Provider) {
        return {
          decision: 'escalate',
          reason: 'Auto-classifier model provider is unavailable.'
        }
      }
      const stage1Provider =
        (options.resolveStage1Provider
          ? options.resolveStage1Provider()
          : options.stage1Provider) ?? stage2Provider

      const flightKey = `${getProviderInstanceId(stage1Provider)}:${getProviderInstanceId(stage2Provider)}:${partialHistory ? '1' : '0'}:${prefix}`
      let flight = inFlight.get(flightKey)
      if (flight && !flight.settled && !flight.controller.signal.aborted) {
        flight.waiterCount += 1
      } else {
        flight = startSharedFlight(
          flightKey,
          prefix,
          partialHistory,
          stage1Provider,
          stage2Provider
        )
      }

      const activeFlight = flight
      let detached = false
      const detachWaiterOnAbort = (): void => {
        if (detached) return
        detached = true
        activeFlight.waiterCount = Math.max(0, activeFlight.waiterCount - 1)
        if (activeFlight.waiterCount === 0 && !activeFlight.settled) {
          if (inFlight.get(flightKey) === activeFlight) {
            inFlight.delete(flightKey)
          }
          activeFlight.controller.abort(waiterController.signal.reason)
        }
      }

      const outcome = await new Promise<SharedFlightOutcome>((resolveOutcome) => {
        if (waiterController.signal.aborted) {
          detachWaiterOnAbort()
          resolveOutcome({ kind: 'aborted' })
          return
        }
        const onWaiterAbort = (): void => {
          detachWaiterOnAbort()
          resolveOutcome({ kind: 'aborted' })
        }
        waiterController.signal.addEventListener('abort', onWaiterAbort, { once: true })
        void activeFlight.promise.then((result) => {
          waiterController.signal.removeEventListener('abort', onWaiterAbort)
          if (!detached) {
            detached = true
            activeFlight.waiterCount = Math.max(0, activeFlight.waiterCount - 1)
          }
          resolveOutcome(result)
        })
      })

      if (outcome.kind === 'verdict') {
        if (timedOut) {
          return {
            decision: 'escalate',
            reason: `Auto-classifier timed out after ${timeoutMs}ms.`
          }
        }
        if (request.signal.aborted || waiterController.signal.aborted) {
          return {
            decision: 'escalate',
            reason: 'Auto-classifier aborted.'
          }
        }
        return outcome.verdict
      }

      if (timedOut) {
        return {
          decision: 'escalate',
          reason: `Auto-classifier timed out after ${timeoutMs}ms.`
        }
      }
      if (outcome.kind === 'aborted' || request.signal.aborted || waiterController.signal.aborted) {
        return {
          decision: 'escalate',
          reason: 'Auto-classifier aborted.'
        }
      }
      return {
        decision: 'escalate',
        reason: `Auto-classifier failed closed: ${outcome.detail}`
      }
    } catch (error) {
      if (timedOut) {
        return {
          decision: 'escalate',
          reason: `Auto-classifier timed out after ${timeoutMs}ms.`
        }
      }
      if (request.signal.aborted || waiterController.signal.aborted) {
        return {
          decision: 'escalate',
          reason: 'Auto-classifier aborted.'
        }
      }
      const detail =
        error instanceof Error && error.message.trim() ? error.message.trim() : 'provider error'
      return {
        decision: 'escalate',
        reason: `Auto-classifier failed closed: ${detail}`
      }
    } finally {
      clearTimeout(timer)
      request.signal.removeEventListener('abort', onParentAbort)
      activeControllers.delete(waiterController)
    }
  }

  CLASSIFIER_WATERMARK_RESOLVERS.set(classifyPermission, async (signal) => {
    if (disposed || breaker.isTripped()) {
      return { kind: 'bypass_cache' }
    }
    try {
      const effectiveContext = await resolveEffectiveContext(signal)
      return {
        kind: 'ready',
        watermark: computeClassifierContextDigest(effectiveContext, options.sessionId),
        prefetchedContext: effectiveContext
      }
    } catch {
      return { kind: 'bypass_cache' }
    }
  })

  const dispose = (): void => {
    disposed = true
    const reason = new Error('Auto-classifier disposed.')
    inFlight.clear()
    semaphore.rejectAll(reason)
    for (const controller of activeControllers) {
      controller.abort(reason)
    }
    activeControllers.clear()
    ownedTextGeneration?.dispose()
  }

  return {
    classifyPermission,
    breaker,
    dispose
  }
}

export {
  attachPrefetchedClassifierContext,
  createAutoPermissionClassifier,
  MAX_CONCURRENT_CLASSIFICATIONS,
  resolveClassifierWatermark,
  type ResolvedClassifierWatermark
}
