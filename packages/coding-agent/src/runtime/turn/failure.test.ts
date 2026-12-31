import { OutputTokenLimitError, StepLimitError, ToolLoopError } from '@mico/agent-core'
import { ProviderError } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'

import { ModelSelectionError } from '../../models/model-selection'
import { toTurnFailure } from './failure'

describe('toTurnFailure', () => {
  it.each([
    {
      label: 'unavailable model selection',
      error: () => new ModelSelectionError('Restore the original model before retrying.'),
      expected: { code: 'no_model', message: 'Restore the original model before retrying.' }
    },
    {
      label: 'HTTP 401 authentication failure with secret cause',
      error: () =>
        new ProviderError('http', {
          status: 401,
          cause: new Error('Invalid bearer token sk-secret')
        }),
      expected: {
        code: 'provider_error',
        message:
          'Authentication failed for this provider. Check the API key and account permissions.'
      }
    },
    {
      label: 'HTTP 403 authorization failure',
      error: () => new ProviderError('http', { status: 403 }),
      expected: {
        code: 'provider_error',
        message:
          'Authentication failed for this provider. Check the API key and account permissions.'
      }
    },
    {
      label: 'fetch connection error',
      error: () => new TypeError('fetch failed'),
      expected: {
        code: 'provider_error',
        message: "Couldn't connect to the API endpoint. Check the API URL, network, VPN, or proxy."
      }
    },
    {
      label: 'HTTP 503 outage',
      error: () => new ProviderError('http', { status: 503 }),
      expected: {
        code: 'provider_error',
        message: 'The provider is temporarily unavailable. Please try again shortly.'
      }
    },
    {
      label: 'output token limit exhaustion',
      error: () => new OutputTokenLimitError('The model reached its output token limit twice.'),
      expected: {
        code: 'token_limit',
        message: 'The model reached its output token limit twice.'
      }
    },
    {
      label: 'step limit exhaustion',
      error: () => new StepLimitError('The agent reached its step limit (5 steps).'),
      expected: {
        code: 'step_limit',
        message: 'The agent reached its step limit (5 steps).'
      }
    },
    {
      label: 'time limit exhaustion',
      error: () =>
        new StepLimitError(
          'The turn reached its time limit. Review progress before continuing, or adjust the limit in Agents.',
          'time'
        ),
      expected: {
        code: 'step_limit',
        message:
          'The turn reached its time limit. Review progress before continuing, or adjust the limit in Agents.'
      }
    },
    {
      label: 'repeated tool loop failure',
      error: () =>
        new ToolLoopError('The model kept requesting tools after repeated tool failures.'),
      expected: {
        code: 'provider_error',
        message: 'The model kept requesting tools after repeated tool failures.'
      }
    },
    {
      label: 'wrap-up tool loop violation',
      error: () =>
        new ToolLoopError(
          'The model requested tools after tool access was withdrawn for wrap-up. No calls were executed.'
        ),
      expected: {
        code: 'provider_error',
        message:
          'The model requested tools after tool access was withdrawn for wrap-up. No calls were executed.'
      }
    },
    {
      label: 'AbortError cancellation',
      error: () => {
        const error = new Error('Cancelled by caller.')
        error.name = 'AbortError'
        return error
      },
      expected: { code: 'aborted', message: 'Cancelled by caller.' }
    },
    {
      label: 'HTTP 404 endpoint error',
      error: () => new ProviderError('http', { status: 404 }),
      expected: {
        code: 'provider_error',
        message: 'The selected model or API endpoint is unavailable. Check the provider settings.'
      }
    },
    {
      label: 'HTTP 429 rate limit',
      error: () => new ProviderError('http', { status: 429 }),
      expected: {
        code: 'provider_error',
        message: 'The provider is rate limiting requests. Please try again shortly.'
      }
    },
    {
      label: 'quota exhaustion with retryAt deadline',
      error: () =>
        new ProviderError('quota', {
          status: 429,
          retryAt: Date.UTC(2026, 11, 28, 9, 3, 55)
        }),
      expected: {
        code: 'provider_error',
        message:
          'The provider quota is exhausted. Check your account billing or limits before trying again. Resets at 2026-12-28 09:03:55 UTC.'
      }
    },
    {
      label: 'rate limit with retryAt deadline',
      error: () =>
        new ProviderError('rate_limit', {
          status: 429,
          retryAt: Date.UTC(2026, 11, 28, 9, 3, 55)
        }),
      expected: {
        code: 'provider_error',
        message:
          'The provider rate limit was reached. Wait before trying again. Resets at 2026-12-28 09:03:55 UTC.'
      }
    },
    {
      label: 'quota exhaustion without retryAt deadline',
      error: () => new ProviderError('quota', { status: 429 }),
      expected: {
        code: 'provider_error',
        message:
          'The provider quota is exhausted. Check your account billing or limits before trying again.'
      }
    },
    {
      label: 'HTTP 503 with retryAt keeps outage message',
      error: () =>
        new ProviderError('http', {
          status: 503,
          retryAt: Date.UTC(2026, 11, 28, 9, 3, 55)
        }),
      expected: {
        code: 'provider_error',
        message: 'The provider is temporarily unavailable. Please try again shortly.'
      }
    },
    {
      label: 'unknown internal Error',
      error: () => new Error('raw stack secret'),
      expected: {
        code: 'provider_error',
        message: "Couldn't generate a response. Please try again."
      }
    }
  ])(
    'user encounters $label when a turn fails, then mapped code and safe guidance match',
    ({ error, expected }) => {
      expect(toTurnFailure(error())).toEqual(expected)
    }
  )

  it('user constructs StepLimitError when omitting limit, then default remains steps', () => {
    expect(new StepLimitError('Step limit.').limit).toBe('steps')
  })
})
