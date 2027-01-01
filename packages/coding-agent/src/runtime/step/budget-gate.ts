import type { TurnStreamEvent } from '@mico/protocol'
import type { PreparedProviderInput } from '../../context/pipeline/prepare-turn-input'
import type { TurnRunHandle } from '../../ports/thread-store'
import { StepBudgetExceeded } from '../turn/active-turn'

interface StepBudgetGateInput {
  readonly prepared: PreparedProviderInput
  readonly requestId: string
  readonly modelEntryId: string
  readonly contextWindow: number | undefined
  readonly fallbackMaxTokens: number | undefined
  readonly stepNumber: number | undefined
  readonly suppressed: boolean
  readonly onEnableMidTurnSnip: () => void
  readonly persist: (action: () => void) => void
  readonly recordContextProjection: TurnRunHandle['recordContextProjection']
  readonly emit: (event: TurnStreamEvent) => void
}

/**
 * Evaluates post-prepare budget thresholds, persists the enriched context projection
 * snapshot best-effort, emits `context-measurement` when within budget, and throws
 * `StepBudgetExceeded` when the prepared input exceeds the application budget.
 */
function evaluatePreparedStepBudget(input: StepBudgetGateInput): void {
  const { estimatedInputTokens, applicationInputBudgetTokens } = input.prepared.measurement
  if (
    applicationInputBudgetTokens &&
    estimatedInputTokens >= Math.floor(applicationInputBudgetTokens * 0.85)
  ) {
    input.onEnableMidTurnSnip()
  }
  const budgetExceeded = Boolean(
    applicationInputBudgetTokens && estimatedInputTokens > applicationInputBudgetTokens
  )
  if (!input.suppressed) {
    const measurement = {
      ...input.prepared.measurement,
      modelEntryId: input.modelEntryId
    }
    if (input.contextWindow !== undefined) {
      measurement.contextWindow = input.contextWindow
    }
    const outputLimit = input.prepared.request.maxTokens ?? input.fallbackMaxTokens
    if (outputLimit !== undefined) {
      measurement.maxTokens = outputLimit
    }
    const recordProjection = input.recordContextProjection
    if (input.prepared.projection && recordProjection) {
      const stepNumber = input.stepNumber ?? input.prepared.projection.stepIndex
      const snapshot = budgetExceeded
        ? {
            ...input.prepared.projection,
            measurement,
            pipeline: {
              ...input.prepared.projection.pipeline,
              budgetExceeded: true
            }
          }
        : {
            ...input.prepared.projection,
            measurement
          }
      input.persist(() => {
        try {
          recordProjection(stepNumber, snapshot)
        } catch {
          // Best-effort diagnostic persistence never disrupts model execution.
        }
      })
    }
    if (!budgetExceeded) {
      input.emit({
        type: 'context-measurement',
        requestId: input.requestId,
        measurement
      })
    }
  }
  if (budgetExceeded) {
    throw new StepBudgetExceeded(
      `This turn needs about ${estimatedInputTokens} input tokens, above the ${applicationInputBudgetTokens}-token application input budget. Mico stopped before sending another request. Review completed actions and use /compact before continuing.`
    )
  }
}

export type { StepBudgetGateInput }
export { evaluatePreparedStepBudget }
