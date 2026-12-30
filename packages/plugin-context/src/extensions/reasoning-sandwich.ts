import { type ChatProvider, type ThinkingSelection } from '@mico/ai-providers'
import { defineExtension, type Extension } from '@mico/coding-agent/primitives'
import {
  BashCommandInputSchema,
  hasMaskedExitCode,
  isVerificationSuiteCommand,
  type VerificationShellAnalyzer
} from './verification-command'
import { resolveSessionKey } from './session-key'

export interface ReasoningSandwichOptions {
  readonly planningEffort?: ThinkingSelection
  readonly implementationEffort?: ThinkingSelection
  readonly verificationEffort?: ThinkingSelection
  readonly planningSteps?: number
  /**
   * Optional provider inspected for budget-mode cache safety: when
   * `provider.isAdaptiveThinking?.() === false`, mid-turn effort mutations are skipped
   * unless `allowBudgetMode` is explicitly enabled.
   */
  readonly provider?: Pick<ChatProvider, 'isAdaptiveThinking'>
  /** Allow per-step effort switching even on non-adaptive budget-mode providers. */
  readonly allowBudgetMode?: boolean
  /** Effort level to escalate to after repeated verification failures (default: `'medium'`). */
  readonly escalationEffort?: ThinkingSelection
  /**
   * Consecutive verification failures before escalating from `implementationEffort` to
   * `escalationEffort` (`false` or `0` disables escalation; default: `2`).
   */
  readonly escalateAfterVerifyFailures?: number | false
  /** Optional shell command analyzer used to classify verification commands. */
  readonly shellAnalyzer?: VerificationShellAnalyzer
}

/**
 * Allocates compute dynamically across model steps ("Reasoning Sandwich"):
 * high reasoning effort on initial planning step(s) and final post-verification synthesis,
 * low reasoning effort on routine intermediate tool-execution steps, while keeping
 * `tools` and `system` byte-identical so prompt caching stays 100% intact.
 *
 * Budget-mode safety: skips per-step effort overrides when `provider.isAdaptiveThinking?.() === false`
 * (or `event.adaptiveThinking === false`) unless `allowBudgetMode` is explicitly enabled, preventing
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
  const shellAnalyzer = options.shellAnalyzer
  const stateBySession = new Map<
    string,
    { hasEdits: boolean; verifiedClean: boolean; consecutiveVerifyFailures: number }
  >()

  return defineExtension({
    name: 'reasoning-sandwich',
    setup(api) {
      api.onBeforeTurn((event) => {
        stateBySession.set(resolveSessionKey(event.sessionId), {
          hasEdits: false,
          verifiedClean: false,
          consecutiveVerifyFailures: 0
        })
      })

      api.onAfterTurn((event) => {
        stateBySession.delete(resolveSessionKey(event.sessionId))
      })

      api.onToolResult((event) => {
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
        if (!state) return
        if (!event.isError && (event.toolName === 'Edit' || event.toolName === 'Write')) {
          state.hasEdits = true
          state.verifiedClean = false
        } else if (event.toolName === 'Bash') {
          const parsed = BashCommandInputSchema.safeParse(event.input)
          if (
            parsed.success &&
            isVerificationSuiteCommand(parsed.data.command, shellAnalyzer) &&
            !hasMaskedExitCode(parsed.data.command, shellAnalyzer)
          ) {
            if (!event.isError) {
              state.verifiedClean = true
              state.consecutiveVerifyFailures = 0
            } else {
              state.verifiedClean = false
              state.consecutiveVerifyFailures += 1
            }
          }
        }
      })

      api.onBeforeModelStep((event) => {
        if (
          !allowBudgetMode &&
          (options.provider?.isAdaptiveThinking?.() === false || event.adaptiveThinking === false)
        ) {
          return undefined
        }
        if (event.step <= planningSteps) {
          return { thinkingEffort: planningEffort }
        }
        const state = stateBySession.get(resolveSessionKey(event.sessionId))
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
