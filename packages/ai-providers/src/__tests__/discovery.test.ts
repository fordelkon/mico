import { describe, expect, it, vi } from 'vitest'

import { discoverModels } from '../discovery/discover-models'
import { fetchCallHeaders } from './test-helpers'

type RecordingFetch = {
  fetch: typeof globalThis.fetch
  request: () => Request
}
type ModelListFixture = {
  data?: Array<{ id?: string; display_name?: string }>
  models?: Array<{ display_name?: string; key?: number | string; name?: string }>
}

function jsonResponse(value: ModelListFixture): Response {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
}

function createFetch(response: Response): RecordingFetch {
  let request: Request | undefined

  return {
    fetch: async (input, init) => {
      request = new Request(input, init)
      return response
    },
    request: () => {
      if (!request) throw new Error('Expected model discovery to make a request.')
      return request
    }
  }
}

describe('discoverModels', () => {
  it('user sees only unique valid Ollama models when rows are malformed or duplicated, then bad rows drop', async () => {
    const client = createFetch(
      jsonResponse({
        models: [{ name: 'llama3.2:latest' }, { name: 'llama3.2:latest' }, {}, { name: ' ' }]
      })
    )

    await expect(
      discoverModels(
        { provider: 'ollama', baseUrl: 'http://localhost:11434/' },
        { fetch: client.fetch }
      )
    ).resolves.toEqual([{ modelId: 'llama3.2:latest', displayName: 'llama3.2:latest' }])

    expect(client.request().url).toBe('http://localhost:11434/api/tags')
  })

  it.each(['openai-responses', 'openai-compatible'] as const)(
    'user sees %s models when listing from OpenAI, then the request is authorized',
    async (provider) => {
      const client = createFetch(jsonResponse({ data: [{ id: 'gpt-5.6' }] }))

      await expect(
        discoverModels(
          { provider, baseUrl: 'https://example.com', apiKey: 'secret-key' },
          { fetch: client.fetch }
        )
      ).resolves.toEqual([{ modelId: 'gpt-5.6', displayName: 'gpt-5.6' }])

      expect(client.request().url).toBe('https://example.com/v1/models')
      expect(client.request().headers.get('authorization')).toBe('Bearer secret-key')
    }
  )

  it('user sees Anthropic display names when listing models, then x-api-key is used', async () => {
    const client = createFetch(
      jsonResponse({ data: [{ id: 'claude-sonnet', display_name: 'Claude Sonnet' }] })
    )

    await expect(
      discoverModels(
        {
          provider: 'anthropic-compatible',
          baseUrl: 'https://example.com/v1/messages',
          apiKey: 'anthropic-key'
        },
        { fetch: client.fetch }
      )
    ).resolves.toEqual([{ modelId: 'claude-sonnet', displayName: 'Claude Sonnet' }])

    expect(client.request().url).toBe('https://example.com/v1/models')
    expect(client.request().headers.get('x-api-key')).toBe('anthropic-key')
    expect(client.request().headers.get('anthropic-version')).toBe('2023-06-01')
  })

  it('user gets models when x-api-key is rejected, then discovery retries bearer auth with the abort signal', async () => {
    const controller = new AbortController()
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401, statusText: 'Unauthorized' }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'ark-code-latest' }] }))

    await expect(
      discoverModels(
        {
          provider: 'anthropic-compatible',
          baseUrl: 'https://example.com/v1/messages',
          apiKey: 'provider-key',
          signal: controller.signal
        },
        { fetch }
      )
    ).resolves.toEqual([{ modelId: 'ark-code-latest', displayName: 'ark-code-latest' }])

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetchCallHeaders(fetch, 0).get('x-api-key')).toBe('provider-key')
    expect(fetchCallHeaders(fetch, 1).get('authorization')).toBe('Bearer provider-key')
    expect(fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal)
    expect(fetch.mock.calls[1]?.[1]?.signal).toBe(controller.signal)
  })

  it('user gets a discovery error when the list fails, then the status is reported', async () => {
    const client = createFetch(new Response(null, { status: 503, statusText: 'Unavailable' }))

    await expect(
      discoverModels(
        { provider: 'ollama', baseUrl: 'http://localhost:11434' },
        { fetch: client.fetch }
      )
    ).rejects.toMatchObject({ name: 'ProviderError', kind: 'http', status: 503 })
  })

  it('user aborts before model discovery starts when calling discoverModels, then no request is sent', async () => {
    const controller = new AbortController()
    controller.abort()
    const fetch = vi.fn<typeof globalThis.fetch>()

    await expect(
      discoverModels(
        { provider: 'ollama', baseUrl: 'http://localhost:11434', signal: controller.signal },
        { fetch }
      )
    ).rejects.toMatchObject({ name: 'AbortError' })

    expect(fetch).not.toHaveBeenCalled()
  })

  it('user aborts an in-flight discovery request when waiting, then the abort error is preserved', async () => {
    const controller = new AbortController()
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
      controller.abort()
      init?.signal?.throwIfAborted()
      return jsonResponse({ models: [] })
    })

    await expect(
      discoverModels(
        { provider: 'ollama', baseUrl: 'http://localhost:11434', signal: controller.signal },
        { fetch }
      )
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it.each([
    new TypeError('fetch failed https://secret.internal/api'),
    new DOMException('timed out https://secret.internal/api', 'TimeoutError')
  ])(
    'user hits a transport failure when discovering models, then gets a safe ProviderError',
    async (failure) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(failure)
      const error = await discoverModels(
        { provider: 'ollama', baseUrl: 'http://localhost:11434' },
        { fetch }
      ).catch((cause: unknown) => cause)

      expect(error).toMatchObject({ name: 'ProviderError', kind: 'transport' })
      expect(String(error)).not.toContain('secret.internal')
    }
  )

  it('user receives malformed JSON when discovering models, then gets a safe provider error', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('secret html error page', { status: 200 }))
    const error = await discoverModels(
      { provider: 'ollama', baseUrl: 'http://localhost:11434' },
      { fetch }
    ).catch((cause: unknown) => cause)

    expect(error).toMatchObject({ name: 'ProviderError', kind: 'provider' })
    expect(String(error)).not.toContain('secret html error page')
  })

  it('user discovers models from an OpenRouter-style gateway when metadata is returned, then limits capabilities and pricing parse', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'anthropic/claude-sonnet-4',
              name: 'Claude Sonnet 4',
              context_length: 200_000,
              top_provider: { max_completion_tokens: 16_384 },
              architecture: { input_modalities: ['text', 'image'] },
              supported_parameters: ['tools', 'reasoning', 'temperature'],
              pricing: {
                prompt: '0.000003',
                completion: '0.000015',
                input_cache_read: '0.0000003',
                input_cache_write: '0.00000375'
              }
            },
            {
              id: 'openrouter/auto',
              pricing: { prompt: '-1', completion: '-1' }
            }
          ]
        }),
        { headers: { 'content-type': 'application/json' } }
      )
    )

    await expect(
      discoverModels(
        { provider: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1' },
        { fetch }
      )
    ).resolves.toEqual([
      {
        modelId: 'anthropic/claude-sonnet-4',
        displayName: 'Claude Sonnet 4',
        contextWindow: 200_000,
        maxTokens: 16_384,
        capabilities: { vision: true, toolCalling: true, reasoning: true },
        pricing: {
          inputPerMTok: 3,
          outputPerMTok: 15,
          cacheReadPerMTok: 0.3,
          cacheWritePerMTok: 3.75
        }
      },
      {
        modelId: 'openrouter/auto',
        displayName: 'openrouter/auto'
      }
    ])
  })

  it('user discovers models when reasoning levels are advertised, then valid levels populate capabilities', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'reasoner-top',
              supported_reasoning_levels: ['high', 'low', 'none', 'max', 'LOW', 'bogus']
            },
            {
              id: 'reasoner-alias',
              reasoning_levels: ['xhigh', 'medium']
            },
            {
              id: 'reasoner-nested',
              capabilities: { reasoning_levels: ['low', 'high'] }
            },
            {
              id: 'non-reasoner',
              supported_reasoning_levels: ['none', 'unsupported']
            }
          ]
        }),
        { headers: { 'content-type': 'application/json' } }
      )
    )

    await expect(
      discoverModels(
        { provider: 'openai-compatible', baseUrl: 'https://gateway.example/v1' },
        { fetch }
      )
    ).resolves.toEqual([
      {
        modelId: 'reasoner-top',
        displayName: 'reasoner-top',
        capabilities: { reasoning: true, reasoningLevels: ['low', 'high'] }
      },
      {
        modelId: 'reasoner-alias',
        displayName: 'reasoner-alias',
        capabilities: { reasoning: true, reasoningLevels: ['medium', 'xhigh'] }
      },
      {
        modelId: 'reasoner-nested',
        displayName: 'reasoner-nested',
        capabilities: { reasoning: true, reasoningLevels: ['low', 'high'] }
      },
      {
        modelId: 'non-reasoner',
        displayName: 'non-reasoner'
      }
    ])
  })
})
