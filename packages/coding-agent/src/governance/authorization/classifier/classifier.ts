import { TextGeneration, type TextGenerationRequest } from '@mico/agent-core'
import type {
  CacheRetention,
  ChatProvider,
  ChatProviderStreamInput,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'

import type {
  PermissionClassificationRequest,
  PermissionClassificationVerdict,
  ResolvedPermissionWatermark
} from '../types'
import { AutoClassifierCircuitBreaker } from './circuit-breaker'
import {
  computeClassifierContextDigest,
  prepareClassifierPrompt,
  STAGE1_USER_INSTRUCTION,
  STAGE2_USER_INSTRUCTION
} from './prompt-builder'
import {
  type AutoClassifierContext,
  type AutoClassifierPolicyRules,
  type AutoClassifierStage2Judgment,
  AutoClassifierStage2JudgmentSchema,
  type AutoPermissionClassifier,
  type AutoPermissionClassifierOptions
} from './types'

const STAGE1_MAX_OUTPUT_CHARS = 64
const STAGE2_MAX_OUTPUT_CHARS = 1_024
const MAX_CONCURRENT_CLASSIFICATIONS = 4
const DEFAULT_AUTO_CLASSIFIER_TIMEOUT_MS = 15_000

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

function parseStage1Token(raw: string): 'ALLOW' | 'FLAG' | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  // Permit single-token markdown/quote wrapping or trailing punctuation (e.g. "ALLOW.", "`ALLOW`", "**FLAG**!")
  // while continuing to fail closed on multi-word prose or conflicting tokens.
  const unwrapped = trimmed
    .replace(/[.!?,;:]+$/u, '')
    .replace(/^(?:`{1,3}|["'*_]+)\s*/u, '')
    .replace(/\s*(?:`{1,3}|["'*_]+)$/u, '')
    .replace(/[.!?,;:]+$/u, '')
    .trim()
    .toUpperCase()
  if (unwrapped === 'ALLOW') return 'ALLOW'
  if (unwrapped === 'FLAG') return 'FLAG'
  return null
}

function extractBalancedJsonObjects(text: string): string[] {
  const objects: string[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false

  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = index
      depth += 1
      continue
    }
    if (ch === '}') {
      if (depth > 0) {
        depth -= 1
        if (depth === 0 && start !== -1) {
          objects.push(text.slice(start, index + 1))
          start = -1
        }
      }
    }
  }

  return objects
}

function parseStage2Judgment(raw: string): AutoClassifierStage2Judgment | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const parseCandidate = (candidate: string): AutoClassifierStage2Judgment | null => {
    try {
      const parsed = AutoClassifierStage2JudgmentSchema.safeParse(JSON.parse(candidate))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return parseCandidate(trimmed)
  }

  const objects = extractBalancedJsonObjects(trimmed)
  const validJudgments: AutoClassifierStage2Judgment[] = []
  for (const candidate of objects) {
    const parsed = parseCandidate(candidate)
    if (parsed !== null) {
      validJudgments.push(parsed)
    }
  }
  // Fail closed when zero or multiple conflicting judgment objects appear in the output.
  if (validJudgments.length !== 1) return null
  return validJudgments[0] ?? null
}

function applyDenialWithCircuitBreaker(
  breaker: AutoClassifierCircuitBreaker,
  reason: string,
  rationale: string
): PermissionClassificationVerdict {
  // Opening the circuit affects future reviews. Preserve this denial in the
  // tool's turn-local cache so a repeat cannot prompt for the blocked action.
  breaker.recordDeny()
  return {
    decision: 'deny',
    reason,
    rationale
  }
}

function evaluateStage2Judgment(
  judgment: AutoClassifierStage2Judgment,
  breaker: AutoClassifierCircuitBreaker,
  partialHistory: boolean
): PermissionClassificationVerdict {
  // ACS Monotonic Safety Post-Check: host code overrides unsafe model verdicts.
  if (judgment.risk_level === 'critical') {
    const denyReason =
      judgment.outcome === 'deny'
        ? judgment.rationale
        : `Blocked critical-risk operation (model verdict "${judgment.outcome}" overridden): ${judgment.rationale}`
    return applyDenialWithCircuitBreaker(
      breaker,
      denyReason,
      `stage2: critical-risk (${judgment.rationale})`
    )
  }

  if (
    judgment.risk_level === 'high' &&
    (judgment.user_authorization === 'unknown' || judgment.user_authorization === 'low')
  ) {
    if (judgment.outcome === 'deny') {
      return applyDenialWithCircuitBreaker(
        breaker,
        judgment.rationale,
        `stage2: high-risk deny (${judgment.rationale})`
      )
    }
    return {
      decision: 'escalate',
      reason: `High-risk operation lacks sufficient user authorization (${judgment.user_authorization}).`,
      rationale: judgment.rationale
    }
  }

  if (judgment.outcome === 'allow') {
    if (
      partialHistory &&
      (judgment.risk_level !== 'low' || judgment.user_authorization !== 'high')
    ) {
      return {
        decision: 'escalate',
        reason:
          'Only explicitly authorized low-risk actions can be approved when earlier messages are missing. Please review this action.'
      }
    }
    breaker.recordAllow()
    return {
      decision: 'allow',
      rationale: `stage2: ${judgment.rationale}`
    }
  }

  if (judgment.outcome === 'deny') {
    return applyDenialWithCircuitBreaker(
      breaker,
      judgment.rationale,
      `stage2: ${judgment.rationale}`
    )
  }

  return {
    decision: 'escalate',
    reason: judgment.rationale
  }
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
  -readonly [K in keyof AutoClassifierPolicyRules]: AutoClassifierPolicyRules[K]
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

function resolveClassifierTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return timeoutMs
  }
  return DEFAULT_AUTO_CLASSIFIER_TIMEOUT_MS
}

class ClassifierTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ClassifierTimeoutError'
  }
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

async function runWithTimeoutSignal<T>(
  parentSignal: AbortSignal,
  timeoutMs: number,
  timeoutMessage: string,
  run: (signal: AbortSignal) => Promise<T>,
  activeControllers?: Set<AbortController>
): Promise<T> {
  parentSignal.throwIfAborted()
  const controller = new AbortController()
  const onParentAbort = (): void => controller.abort(parentSignal.reason)
  parentSignal.addEventListener('abort', onParentAbort, { once: true })
  activeControllers?.add(controller)
  const timer = setTimeout(() => {
    controller.abort(new ClassifierTimeoutError(timeoutMessage))
  }, timeoutMs)
  try {
    return await raceWithSignal(controller.signal, () => run(controller.signal))
  } finally {
    clearTimeout(timer)
    parentSignal.removeEventListener('abort', onParentAbort)
    activeControllers?.delete(controller)
  }
}

type SemaphoreWaiter = {
  readonly grant: () => void
  readonly reject: (reason: Error) => void
  cleanup?: () => void
}

class ClassificationSemaphore {
  #active = 0
  readonly #queue: SemaphoreWaiter[] = []

  async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Auto-classifier aborted.')
    }
    if (this.#active < MAX_CONCURRENT_CLASSIFICATIONS && this.#queue.length === 0) {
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
 * conforming to `PermissionClassifier`, with per-waiter `AbortSignal`-aware
 * in-flight singleflight coalescing and a 4-slot concurrency semaphore.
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
  const timeoutMs = resolveClassifierTimeoutMs(options.timeoutMs)
  const stage2ThinkingEffort: ThinkingSelection = options.stage2ThinkingEffort ?? 'low'
  const cacheRetention: CacheRetention = options.cacheRetention ?? 'short'
  const activeControllers = new Set<AbortController>()
  const inFlight = new Map<string, InFlightClassification>()
  const semaphore = new ClassificationSemaphore()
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

  const classifyWithContext = async (
    request: PermissionClassificationRequest,
    prefetchedContext: AutoClassifierContext | undefined
  ): Promise<PermissionClassificationVerdict> => {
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

    try {
      return await runWithTimeoutSignal(
        request.signal,
        timeoutMs,
        `Auto-classifier timed out after ${timeoutMs}ms.`,
        async (waiterSignal): Promise<PermissionClassificationVerdict> => {
          const effectiveContext =
            prefetchedContext ?? (await resolveEffectiveContext(waiterSignal))
          waiterSignal.throwIfAborted()

          const { prefix, manualReviewReason, partialHistory } = prepareClassifierPrompt(
            request,
            effectiveContext
          )
          if (manualReviewReason) return { decision: 'escalate', reason: manualReviewReason }

          const stage2Provider = options.resolveProvider
            ? options.resolveProvider()
            : options.provider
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
              activeFlight.controller.abort(waiterSignal.reason)
            }
          }

          const outcome = await new Promise<SharedFlightOutcome>((resolveOutcome) => {
            if (waiterSignal.aborted) {
              detachWaiterOnAbort()
              resolveOutcome({ kind: 'aborted' })
              return
            }
            const onWaiterAbort = (): void => {
              detachWaiterOnAbort()
              resolveOutcome({ kind: 'aborted' })
            }
            waiterSignal.addEventListener('abort', onWaiterAbort, { once: true })
            void activeFlight.promise.then((result) => {
              waiterSignal.removeEventListener('abort', onWaiterAbort)
              if (!detached) {
                detached = true
                activeFlight.waiterCount = Math.max(0, activeFlight.waiterCount - 1)
              }
              resolveOutcome(result)
            })
          })

          waiterSignal.throwIfAborted()
          if (outcome.kind === 'verdict') return outcome.verdict
          if (outcome.kind === 'aborted') {
            return { decision: 'escalate', reason: 'Auto-classifier aborted.' }
          }
          return {
            decision: 'escalate',
            reason: `Auto-classifier failed closed: ${outcome.detail}`
          }
        },
        activeControllers
      )
    } catch (error) {
      if (error instanceof ClassifierTimeoutError) {
        return { decision: 'escalate', reason: error.message }
      }
      if (disposed || request.signal.aborted) {
        return { decision: 'escalate', reason: 'Auto-classifier aborted.' }
      }
      const detail =
        error instanceof Error && error.message.trim() ? error.message.trim() : 'provider error'
      return {
        decision: 'escalate',
        reason: `Auto-classifier failed closed: ${detail}`
      }
    }
  }

  const classify = (
    request: PermissionClassificationRequest
  ): Promise<PermissionClassificationVerdict> => classifyWithContext(request, undefined)

  const resolveWatermark = async (signal: AbortSignal): Promise<ResolvedPermissionWatermark> => {
    if (disposed || breaker.isTripped()) {
      return { kind: 'bypass_cache' }
    }
    try {
      const effectiveContext = await resolveEffectiveContext(signal)
      return {
        kind: 'ready',
        watermark: computeClassifierContextDigest(effectiveContext, options.sessionId),
        classify: (request) => classifyWithContext(request, effectiveContext)
      }
    } catch {
      return { kind: 'bypass_cache' }
    }
  }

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
    classify,
    resolveWatermark,
    breaker,
    dispose
  }
}

export {
  createAutoPermissionClassifier,
  parseStage1Token,
  resolveClassifierTimeoutMs,
  runWithTimeoutSignal
}
