import { TextGeneration, type TextGenerationRequest } from '@mico/agent-core'
import type {
  CacheRetention,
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
  buildClassifierSharedPrefix,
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

/**
 * Creates a two-stage reasoning-blind + output-blind permission auto-classifier
 * conforming to `ToolPermissionOptions['classifyPermission']`.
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
  let disposed = false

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

  const classifyPermission: ClassifyPermissionFn = async (
    request: PermissionClassificationRequest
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

    const controller = new AbortController()
    let timedOut = false
    const onParentAbort = (): void => {
      controller.abort(request.signal.reason)
    }
    request.signal.addEventListener('abort', onParentAbort, { once: true })
    activeControllers.add(controller)
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`Auto-classifier timed out after ${timeoutMs}ms.`))
    }, timeoutMs)

    try {
      const context = await raceWithSignal(controller.signal, () =>
        Promise.resolve(options.getContext())
      )
      if (controller.signal.aborted) {
        return {
          decision: 'escalate',
          reason: timedOut
            ? `Auto-classifier timed out after ${timeoutMs}ms.`
            : 'Auto-classifier aborted.'
        }
      }

      const stage2Provider = options.resolveProvider ? options.resolveProvider() : options.provider
      const stage1Provider =
        (options.resolveStage1Provider
          ? options.resolveStage1Provider()
          : options.stage1Provider) ?? stage2Provider
      if (!stage1Provider || !stage2Provider) {
        return {
          decision: 'escalate',
          reason: 'Auto-classifier model provider is unavailable.'
        }
      }

      const telemetry = options.getTelemetry ? options.getTelemetry() : options.telemetry
      const mergedRules = mergePolicyRules(options.policyRules, context.policyRules)
      const effectiveContext: AutoClassifierContext =
        mergedRules !== undefined ? { ...context, policyRules: mergedRules } : context
      const sharedPrefix = buildClassifierSharedPrefix(request, effectiveContext)

      // Stage 1: Fast Gate (single-token ALLOW or FLAG, thinking disabled, short prompt cache)
      const stage1GenRequest: TextGenerationRequest = {
        provider: stage1Provider,
        request: buildStageStreamInput(
          sharedPrefix,
          STAGE1_USER_INSTRUCTION,
          'none',
          controller.signal
        ),
        maxOutputChars: STAGE1_MAX_OUTPUT_CHARS,
        telemetrySpanName: 'auto_classifier_stage1'
      }
      if (telemetry !== undefined) {
        stage1GenRequest.telemetry = telemetry
      }
      if (options.onUsage !== undefined) {
        const onUsage = options.onUsage
        stage1GenRequest.onUsage = (usage: ProviderUsage) => onUsage(usage, 'stage1')
      }
      const stage1Output = await raceWithSignal(controller.signal, () =>
        textGeneration.generate(stage1GenRequest)
      )
      const stage1Token = parseStage1Token(stage1Output)
      if (stage1Token === null) {
        return {
          decision: 'escalate',
          reason: 'Auto-classifier Stage 1 returned an unrecognized verdict token.'
        }
      }
      if (stage1Token === 'ALLOW') {
        breaker.recordAllow()
        return {
          decision: 'allow',
          rationale: 'stage1: fast-allow'
        }
      }

      // Stage 2: Deep CoT Judgment reusing the byte-identical sharedPrefix for KV cache hits
      const stage2GenRequest: TextGenerationRequest = {
        provider: stage2Provider,
        request: buildStageStreamInput(
          sharedPrefix,
          STAGE2_USER_INSTRUCTION,
          stage2ThinkingEffort,
          controller.signal
        ),
        maxOutputChars: STAGE2_MAX_OUTPUT_CHARS,
        telemetrySpanName: 'auto_classifier_stage2'
      }
      if (telemetry !== undefined) {
        stage2GenRequest.telemetry = telemetry
      }
      if (options.onUsage !== undefined) {
        const onUsage = options.onUsage
        stage2GenRequest.onUsage = (usage: ProviderUsage) => onUsage(usage, 'stage2')
      }
      const stage2Output = await raceWithSignal(controller.signal, () =>
        textGeneration.generate(stage2GenRequest)
      )
      const stage2Judgment = parseStage2Judgment(stage2Output)
      if (stage2Judgment === null) {
        return {
          decision: 'escalate',
          reason: 'Auto-classifier Stage 2 returned a malformed or invalid JSON judgment.'
        }
      }

      return evaluateStage2Judgment(stage2Judgment, breaker)
    } catch (error) {
      if (timedOut) {
        return {
          decision: 'escalate',
          reason: `Auto-classifier timed out after ${timeoutMs}ms.`
        }
      }
      if (request.signal.aborted || controller.signal.aborted) {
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
      activeControllers.delete(controller)
    }
  }

  const dispose = (): void => {
    disposed = true
    for (const controller of activeControllers) {
      controller.abort(new Error('Auto-classifier disposed.'))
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

export { createAutoPermissionClassifier }
