import { OutputTokenLimitError, StepLimitError, ToolLoopError } from '@mico/agent-core'
import { ProviderError } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'

import { ModelSelectionError } from '../../models/model-selection'
import { toTurnFailure } from './failure'

describe('toTurnFailure', () => {
  it('user starts with an unavailable model when selection fails, then model guidance is retained', () => {
    expect(
      toTurnFailure(new ModelSelectionError('Restore the original model before retrying.'))
    ).toEqual({
      code: 'no_model',
      message: 'Restore the original model before retrying.'
    })
  })
  it.each([401, 403])(
    'user receives structured authentication failure when status is %s, then credentials guidance is shown',
    (status) => {
      expect(toTurnFailure(new ProviderError('http', { status }))).toEqual({
        code: 'provider_error',
        message:
          'Authentication failed for this provider. Check the API key and account permissions.'
      })
    }
  )
  it('user sees a connection remedy when the fetch fails, then details stay generic', () => {
    expect(toTurnFailure(new TypeError('fetch failed'))).toEqual({
      code: 'provider_error',
      message: "Couldn't connect to the API endpoint. Check the API URL, network, VPN, or proxy."
    })
  })

  it('user sees an authentication error when credentials fail, then no secret is exposed', () => {
    expect(
      toTurnFailure(
        new ProviderError('http', {
          status: 401,
          cause: new Error('Invalid bearer token sk-secret')
        })
      )
    ).toEqual({
      code: 'provider_error',
      message: 'Authentication failed for this provider. Check the API key and account permissions.'
    })
  })

  it('user sees an unavailable message when the provider returns 503, then the failure explains the outage', () => {
    expect(toTurnFailure(new ProviderError('http', { status: 503 }))).toEqual({
      code: 'provider_error',
      message: 'The provider is temporarily unavailable. Please try again shortly.'
    })
  })

  it('user reaches the output limit when continuation is exhausted, then the failure records the limit', () => {
    const message = 'The model reached its output token limit twice.'
    expect(toTurnFailure(new OutputTokenLimitError(message))).toEqual({
      code: 'token_limit',
      message
    })
  })

  it('user hits the step limit when a turn exceeds maxSteps, then the failure uses step_limit code', () => {
    const message = 'The agent reached its step limit (5 steps).'
    expect(toTurnFailure(new StepLimitError(message))).toEqual({
      code: 'step_limit',
      message
    })
  })

  it('user sees a loop failure when repeated tool errors halt execution, then the message is preserved', () => {
    const message = 'The model kept requesting tools after repeated tool failures.'
    expect(toTurnFailure(new ToolLoopError(message))).toEqual({
      code: 'provider_error',
      message
    })
  })

  it('user cancels a request when an AbortError is mapped, then the failure uses aborted code', () => {
    const error = new Error('Cancelled by caller.')
    error.name = 'AbortError'
    expect(toTurnFailure(error)).toEqual({
      code: 'aborted',
      message: 'Cancelled by caller.'
    })
  })

  it('user sees endpoint guidance when the provider returns 404, then settings guidance is shown', () => {
    expect(toTurnFailure(new ProviderError('http', { status: 404 }))).toEqual({
      code: 'provider_error',
      message: 'The selected model or API endpoint is unavailable. Check the provider settings.'
    })
  })

  it('user sees rate limit guidance when an HTTP 429 occurs, then retry guidance is shown', () => {
    expect(toTurnFailure(new ProviderError('http', { status: 429 }))).toEqual({
      code: 'provider_error',
      message: 'The provider is rate limiting requests. Please try again shortly.'
    })
  })

  it('user sees generic failure text when an unknown Error occurs, then internal details stay hidden', () => {
    expect(toTurnFailure(new Error('raw stack secret'))).toEqual({
      code: 'provider_error',
      message: "Couldn't generate a response. Please try again."
    })
  })
})
