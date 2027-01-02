import { OutputTokenLimitError, StepLimitError, ToolLoopError } from '@mico/agent-core'
import { ProviderError } from '@mico/ai-providers'
import type { TurnFailure } from '@mico/protocol'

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

class StepBudgetExceeded extends ContextAdmissionError {}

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
  if (error.name === 'ModelSelectionError') return { code: 'no_model', message: error.message }
  if (error instanceof OutputTokenLimitError) return { code: 'token_limit', message: error.message }
  return { code: 'provider_error', message: providerFailureMessage(error) }
}

function formatUtcTimestamp(unixMs: number): string | undefined {
  if (!Number.isFinite(unixMs)) return undefined
  const date = new Date(unixMs)
  if (Number.isNaN(date.getTime())) return undefined
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0')
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(date.getUTCDate()).padStart(2, '0')
  const hh = String(date.getUTCHours()).padStart(2, '0')
  const min = String(date.getUTCMinutes()).padStart(2, '0')
  const ss = String(date.getUTCSeconds()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss} UTC`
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
  if (error instanceof ProviderError) {
    if ((error.kind === 'quota' || error.kind === 'rate_limit') && error.retryAt !== undefined) {
      const formatted = formatUtcTimestamp(error.retryAt)
      if (formatted) return `${error.message} Resets at ${formatted}.`
    }
    return error.message
  }
  if (error instanceof TypeError)
    return "Couldn't connect to the API endpoint. Check the API URL, network, VPN, or proxy."
  return "Couldn't generate a response. Please try again."
}

/** Stop waiting on setup that lacks cancellation support. Journal writes, tool
 * execution and compaction must instead run through settlement. */
async function waitForSetup<T>(signal: AbortSignal, pending: Promise<T>): Promise<T> {
  const cancelled = Promise.withResolvers<never>()
  const abort = (): void => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await Promise.race([pending, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function validateApplicationInputBudget(value: number | false): number | false {
  if (value !== false && (!Number.isSafeInteger(value) || value <= 0))
    throw new Error('The application input budget must be a positive safe integer or false.')
  return value
}

export {
  ContextAdmissionError,
  ContextBudgetExceeded,
  ResponseValidationError,
  SkillInvocationError,
  StepBudgetExceeded,
  toTurnFailure,
  validateApplicationInputBudget,
  waitForSetup
}
