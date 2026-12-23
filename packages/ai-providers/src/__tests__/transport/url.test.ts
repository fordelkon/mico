import { describe, expect, it, vi } from 'vitest'

import { createChatProvider } from '../../index'
import { getNativeApiUrl, getVersionedApiUrl, getVersionedSiblingApiUrl } from '../../transport/url'
import { collect, streamDependencies, streamInput } from '../test-helpers'

describe('provider API URL resolution', () => {
  it.each([
    ['https://api.example.com', 'chat/completions', 'https://api.example.com/v1/chat/completions'],
    [
      'https://gateway.example.com/proxy/v2/',
      'chat/completions',
      'https://gateway.example.com/proxy/v2/chat/completions'
    ],
    [
      'https://gateway.example.com/proxy/v2/chat/completions',
      'chat/completions',
      'https://gateway.example.com/proxy/v2/chat/completions'
    ]
  ])(
    'user gets a versioned endpoint when the base URL is %s, then no version repeats',
    (baseUrl, endpoint, expectedUrl) => {
      expect(getVersionedApiUrl(baseUrl, endpoint)).toBe(expectedUrl)
    }
  )

  it('user gets a sibling endpoint when the URL is complete, then the query is kept', () => {
    expect(
      getVersionedSiblingApiUrl(
        'https://gateway.example.com/proxy/v3/responses?tenant=university',
        'responses',
        'models'
      )
    ).toBe('https://gateway.example.com/proxy/v3/models?tenant=university')
  })

  it('user gets native endpoints when no version applies, then gateway prefix holds idempotently', () => {
    expect(getNativeApiUrl('https://gateway.example.com/ollama/', 'api/tags')).toBe(
      'https://gateway.example.com/ollama/api/tags'
    )
    expect(getNativeApiUrl('https://gateway.example.com/ollama/api/tags', 'api/tags')).toBe(
      'https://gateway.example.com/ollama/api/tags'
    )
  })

  it.each([
    {
      provider: 'openai-compatible' as const,
      baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
      body: 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      expectedUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions'
    },
    {
      provider: 'openai-responses' as const,
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      body: 'event: response.completed\ndata: {}\n\n',
      expectedUrl: 'https://ark.cn-beijing.volces.com/api/v3/responses'
    },
    {
      provider: 'anthropic-compatible' as const,
      baseUrl: 'https://gateway.example.com/proxy/v2',
      body: 'event: message_stop\ndata: {}\n\n',
      expectedUrl: 'https://gateway.example.com/proxy/v2/messages'
    },
    {
      provider: 'ollama' as const,
      baseUrl: 'https://gateway.example.com/ollama',
      body: '{"done":true}\n',
      expectedUrl: 'https://gateway.example.com/ollama/api/chat'
    }
  ])(
    'user streams through $provider on a versioned or gateway root when configured, then endpoint wiring preserves root',
    async ({ provider, baseUrl, body, expectedUrl }) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body))
      const chatProvider = createChatProvider(
        { provider, baseUrl, modelId: 'model' },
        streamDependencies(fetch)
      )

      await collect(await chatProvider.stream(streamInput('Hello.')))

      expect(fetch.mock.calls[0]?.[0]).toBe(expectedUrl)
    }
  )
})
