import type { TurnFailure } from '@mico/protocol'
import { OutputTokenLimitError, StepLimitError, ToolLoopError } from '@mico/agent-core'
import { ProviderError } from '@mico/ai-providers'
import { ModelSelectionError } from '../../models/model-selection'

class SkillInvocationError extends Error {}

class ContextAdmissionError extends Error {}

class ResponseValidationError extends Error {}

/** An application policy limit, independent of any provider's actual context capacity. */
class ContextBudgetExceeded extends ContextAdmissionError {
  constructor(
    readonly estimatedInputTokens: number,
    readonly applicationInputBudgetTokens: number
  ) {
    super(
      `The prepared request is estimated at ${estimatedInputTokens} input tokens, above the ${applicationInputBudgetTokens}-token application input budget. Use /compact to summarize completed turns, shorten the request or start a new conversation with the relevant details.`
    )
    this.name = 'ContextBudgetExceeded'
  }
}

/** Session preparation errors are mapped here; provider retry policy belongs to execution. */
function toTurnFailure(error: Error): TurnFailure {
  if (error instanceof StepLimitError) return { code: 'step_limit', message: error.message }
  if (error.name === 'AbortError')
    return { code: 'aborted', message: error.message || 'The request was aborted.' }
  if (
    error instanceof SkillInvocationError ||
    error instanceof ContextAdmissionError ||
    error instanceof ResponseValidationError ||
    error instanceof ToolLoopError
  )
    return { code: 'provider_error', message: error.message }
  if (error instanceof ModelSelectionError) return { code: 'no_model', message: error.message }
  if (error instanceof OutputTokenLimitError) return { code: 'token_limit', message: error.message }
  return { code: 'provider_error', message: providerFailureMessage(error) }
}

function providerFailureMessage(error: Error): string {
  const status = error instanceof ProviderError ? error.status : undefined
  if (status === 401 || status === 403)
    return 'Authentication failed for this provider. Check the API key and account permissions.'
  if (status === 404)
    return 'The selected model or API endpoint is unavailable. Check the provider settings.'
  if (status === 429 && error instanceof ProviderError && error.kind === 'http')
    return 'The provider is rate limiting requests. Please try again shortly.'
  if (status !== undefined && status >= 500)
    return 'The provider is temporarily unavailable. Please try again shortly.'
  if (error instanceof ProviderError) return error.message
  if (error instanceof TypeError)
    return "Couldn't connect to the API endpoint. Check the API URL, network, VPN, or proxy."
  return "Couldn't generate a response. Please try again."
}

export {
  ContextAdmissionError,
  ContextBudgetExceeded,
  ResponseValidationError,
  SkillInvocationError,
  toTurnFailure
}
