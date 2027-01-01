import type { AfterStepContext, AfterStepDecision, AgentStep } from '@mico/agent-core'
import type { AfterModelStepHookResult } from '../../extensions/types'
import { ResponseValidationError } from '../turn/failure'

interface ResponseFormatValidator {
  isRepairing(): boolean
  evaluate(
    step: AgentStep,
    afterContext: Pick<AfterStepContext, 'pendingContinuations' | 'remainingSteps'>,
    afterDecision: AfterModelStepHookResult | undefined
  ): AfterStepDecision | undefined
}

function createResponseFormatValidator(
  validateResponse: ((text: string) => string | null) | undefined
): ResponseFormatValidator {
  let repairingResponse = false

  return {
    isRepairing(): boolean {
      return repairingResponse
    },
    evaluate(
      step: AgentStep,
      afterContext: Pick<AfterStepContext, 'pendingContinuations' | 'remainingSteps'>,
      afterDecision: AfterModelStepHookResult | undefined
    ): AfterStepDecision | undefined {
      if (!validateResponse || step.toolResults.length > 0) {
        return afterDecision
      }
      if (afterContext.pendingContinuations.length > 0 || afterDecision?.action === 'continue') {
        if (repairingResponse) {
          throw new ResponseValidationError(
            'The response format repair did not finish in one step.'
          )
        }
        return afterDecision
      }
      const assistantText = step.assistant.parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('')
      const validationError = validateResponse(assistantText)
      if (validationError === null) {
        return afterDecision
      }
      if (
        repairingResponse ||
        // wrap_up defaults to no step overrun; failing here ensures ResponseValidationError instead of StepLimitError.
        afterContext.remainingSteps === 0 ||
        afterDecision?.action === 'stop'
      ) {
        const detail = validationError.trim()
        throw new ResponseValidationError(
          detail
            ? `The reply failed the response format check: ${detail}`
            : 'The reply failed the response format check. Review the requested format and step budget.'
        )
      }
      repairingResponse = true
      const detail = validationError.trim()
      const repairPrompt = detail
        ? `Reformat the previous reply to match the requested response format exactly. Issue: ${detail}. Preserve the observed outcome. Do not call tools or add commentary.`
        : 'Reformat the previous reply to match the requested response format exactly. Preserve the observed outcome. Do not call tools or add commentary.'
      return {
        action: 'wrap_up',
        continuationPrompt: repairPrompt
      }
    }
  }
}

export { createResponseFormatValidator }
export type { ResponseFormatValidator }
