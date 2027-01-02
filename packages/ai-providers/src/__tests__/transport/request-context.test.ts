import { describe, expect, it } from 'vitest'

import { createOpenAIRequestHeaders } from '../../protocols/shared'
import { createBearerHeaders } from '../../transport/request-context'

describe('request context headers', () => {
  it('user gets JSON, bearer and session headers when OpenAI request context omits custom headers, then defaults are applied', () => {
    const headers = new Headers(
      createOpenAIRequestHeaders({
        apiKey: 'secret',
        sessionId: 'session-1'
      })
    )

    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('authorization')).toBe('Bearer secret')
    expect(headers.get('x-session-id')).toBe('session-1')
  })

  it('user keeps explicit auth and affinity headers when custom configuration supplies them, then custom values win', () => {
    const headers = new Headers(
      createOpenAIRequestHeaders({
        apiKey: 'ignored',
        sessionId: 'ignored',
        headers: {
          authorization: 'Bearer custom',
          'x-session-id': 'custom-session',
          'x-gateway': 'edge'
        }
      })
    )

    expect(headers.get('authorization')).toBe('Bearer custom')
    expect(headers.get('x-session-id')).toBe('custom-session')
    expect(headers.get('x-gateway')).toBe('edge')
  })

  it('user gets default bearer authorization when custom headers are absent, then explicit headers win', () => {
    const defaults = createBearerHeaders('token-1')
    expect(defaults.get('authorization')).toBe('Bearer token-1')

    const overridden = createBearerHeaders('ignored', {
      Authorization: 'Bearer custom',
      'x-gateway': 'edge'
    })
    expect(overridden.get('authorization')).toBe('Bearer custom')
    expect(overridden.get('x-gateway')).toBe('edge')
  })
})
