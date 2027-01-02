import { type ChatProvider, type ThinkingSelection } from '@mico/ai-providers'
import { defineExtension, type Extension } from '../types'
import { isVerificationInput } from '../../governance/shell'

export interface ReasoningSandwichOptions {
  readonly planningEffort?: ThinkingSelection
  readonly implementationEffort?: ThinkingSelection
  readonly verificationEffort?: ThinkingSelection
  readonly planningSteps?: number
  /**
   * Optional provider inspected for budget-mode cache safety: when
   * `provider.getProtocolCapabilities?.().thinkingMode === 'budget'`, mid-turn effort mutations are
   * skipped unless `allowBudgetMode` is explicitly enabled.
   */
  readonly provider?: Pick<ChatProvider, 'getProtocolCapabilities'>
  /** Allow per-step effort switching even on non-adaptive budget-mode providers. */
  readonly allowBudgetMode?: boolean
  /** Effort level to escalate to after repeated verification failures (default: `'medium'`). */
  readonly escalationEffort?: ThinkingSelection
  /**
   * Consecutive verification failures before escalating from `implementationEffort` to
   * `escalationEffort` (`false` or `0` disables escalation; default: `2`).
   */
  readonly escalateAfterVerifyFailures?: number | false
}

/**
 * Allocates compute dynamically across model steps ("Reasoning Sandwich"):
 * high reasoning effort on initial planning step(s) and final post-verification synthesis,
 * low reasoning effort on routine intermediate tool-execution steps, while keeping
 * `tools` and `system` byte-identical so prompt caching stays 100% intact.
 *
 * Budget-mode safety: skips per-step effort overrides when
 * `provider.getProtocolCapabilities?.().thinkingMode === 'budget'` (or
 * `event.adaptiveThinking === false`) unless `allowBudgetMode` is explicitly enabled, preventing
 * budget-token KV cache invalidations. Optionally escalates effort after consecutive verification failures.
 */
export function createReasoningSandwichExtension(
  options: ReasoningSandwichOptions = {}
): Extension {
  const planningEffort = options.planningEffort ?? 'high'
  const implementationEffort = options.implementationEffort ?? 'low'
  const verificationEffort = options.verificationEffort ?? 'high'
  const escalationEffort = options.escalationEffort ?? 'medium'
  const escalateAfterVerifyFailures =
    options.escalateAfterVerifyFailures === false
      ? 0
      : Math.max(0, options.escalateAfterVerifyFailures ?? 2)
  const planningSteps = Math.max(1, options.planningSteps ?? 1)
  const allowBudgetMode = options.allowBudgetMode ?? false
  const stateBySession = new Map<
    string,
    { hasEdits: boolean; verifiedClean: boolean; consecutiveVerifyFailures: number }
  >()

  return defineExtension({
    name: 'reasoning-sandwich',
    setup(api) {
      api.onBeforeTurn((event) => {
        stateBySession.set(event.sessionId || '__default__', {
          hasEdits: false,
          verifiedClean: false,
          consecutiveVerifyFailures: 0
        })
      })

      api.onAfterTurn((event) => {
        stateBySession.delete(event.sessionId || '__default__')
      })

      api.onToolResult((event) => {
        const state = stateBySession.get(event.sessionId || '__default__')
        if (!state) return
        if (!event.isError && (event.toolName === 'Edit' || event.toolName === 'Write')) {
          state.hasEdits = true
          state.verifiedClean = false
        } else if (event.toolName === 'Bash' && isVerificationInput(event.input)) {
          state.verifiedClean = !event.isError
          state.consecutiveVerifyFailures = event.isError ? state.consecutiveVerifyFailures + 1 : 0
        }
      })

      api.onBeforeModelStep((event) => {
        if (
          !allowBudgetMode &&
          (options.provider?.getProtocolCapabilities?.().thinkingMode === 'budget' ||
            event.adaptiveThinking === false)
        ) {
          return undefined
        }
        if (event.step <= planningSteps) {
          return { thinkingEffort: planningEffort }
        }
        const state = stateBySession.get(event.sessionId || '__default__')
        if (!event.toolsAllowed || (state?.hasEdits && state.verifiedClean)) {
          return { thinkingEffort: verificationEffort }
        }
        if (
          escalateAfterVerifyFailures > 0 &&
          state !== undefined &&
          state.consecutiveVerifyFailures >= escalateAfterVerifyFailures
        ) {
          return { thinkingEffort: escalationEffort }
        }
        return { thinkingEffort: implementationEffort }
      })
    }
  })
}
