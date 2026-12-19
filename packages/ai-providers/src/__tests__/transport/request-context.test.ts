import { describe, expect, it } from 'vitest'

import { createOpenAIRequestHeaders } from '../../transport/request-context'

describe('OpenAI request context', () => {
  it('user gets JSON, bearer and session headers when request context omits custom headers, then defaults are applied', () => {
    const headers = createOpenAIRequestHeaders({
      apiKey: 'secret',
      sessionId: 'session-1'
    })

    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('authorization')).toBe('Bearer secret')
    expect(headers.get('x-session-id')).toBe('session-1')
  })

  it('user keeps explicit auth and affinity headers when custom configuration supplies them, then custom values win', () => {
    const headers = createOpenAIRequestHeaders({
      apiKey: 'ignored',
      sessionId: 'ignored',
      headers: {
        authorization: 'Bearer custom',
        'x-session-id': 'custom-session',
        'x-gateway': 'edge'
      }
    })

    expect(headers.get('authorization')).toBe('Bearer custom')
    expect(headers.get('x-session-id')).toBe('custom-session')
    expect(headers.get('x-gateway')).toBe('edge')
  })
})
