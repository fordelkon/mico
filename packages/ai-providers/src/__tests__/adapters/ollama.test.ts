import { describe, expect, it, vi } from 'vitest'

import { type ChatProviderConfiguration, createChatProvider } from '../../index'
import {
  collect,
  collectProtocol,
  fetchCallHeaders,
  fetchCallRequestBody,
  readTool,
  streamDependencies,
  streamInput
} from '../test-helpers'

type ProviderConfiguration = Extract<ChatProviderConfiguration, { provider: 'ollama' }>

function providerConfig(overrides: Partial<ProviderConfiguration> = {}): ChatProviderConfiguration {
  return {
    provider: 'ollama',
    baseUrl: 'http://localhost:11434',
    modelId: 'qwen3',
    ...overrides
  }
}

describe('Ollama provider', () => {
  it('user sees a length finish when Ollama reports a done reason, then it is mapped', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('{"done":true,"done_reason":"length"}\n'))
    const provider = createChatProvider(
      providerConfig({ modelId: 'llama3.2' }),
      streamDependencies(fetch)
    )

    const parts = await collectProtocol(await provider.stream(streamInput('Hello')))

    expect(parts).toContainEqual({ type: 'provider-finish', reason: 'length' })
  })

  it('user gets no thinking capabilities when models lack them, then the query is null', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ capabilities: ['completion', 'tools'] })))
    const provider = createChatProvider(
      providerConfig({ modelId: 'llama3.2' }),
      streamDependencies(fetch)
    )

    await expect(provider.getModelCapabilities()).resolves.toBeNull()

    expect(fetch.mock.calls[0]?.[0]).toBe('http://localhost:11434/api/show')
    expect(await fetchCallRequestBody(fetch)).toEqual({ model: 'llama3.2' })
  })

  it('user sees all efforts offered when a model has native thinking, then none pruned', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ capabilities: ['completion', 'thinking'] })))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(provider.getModelCapabilities()).resolves.toEqual({
      availability: 'unknown',
      selectableEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium'
    })
  })

  it('user gets tool history mapped natively when it is resent, then new calls stream', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          '{"message":{"tool_calls":[{"id":"call_1","function":{"name":"read","arguments":{"path":"a.ts"}}}]},"done":true}\n'
        )
      )
    const provider = createChatProvider(
      providerConfig(),
      streamDependencies(fetch, () => 'generated-call')
    )

    const chunks = await collect(
      await provider.stream(
        streamInput('Hi', {
          messages: [
            {
              role: 'assistant',
              parts: [
                {
                  type: 'tool-call',
                  toolCallId: 'call_1',
                  toolName: 'read',
                  argumentsJson: '{"path":"a.ts"}'
                }
              ]
            },
            {
              role: 'tool',
              parts: [
                {
                  type: 'tool-result',
                  toolCallId: 'call_1',
                  toolName: 'read',
                  output: 'export {}',
                  isError: false
                }
              ]
            }
          ],
          tools: [readTool]
        })
      )
    )

    expect(await fetchCallRequestBody(fetch)).toMatchObject({
      tools: [{ type: 'function', function: { name: 'read' } }],
      messages: [
        {
          role: 'assistant',
          tool_calls: [{ function: { name: 'read', arguments: { path: 'a.ts' } } }]
        },
        { role: 'tool', tool_name: 'read', content: 'export {}' }
      ]
    })
    expect(chunks).toEqual([
      { type: 'tool-input-start', toolCallId: 'call_1', toolName: 'read' },
      {
        type: 'tool-input-available',
        toolCallId: 'call_1',
        toolName: 'read',
        input: { path: 'a.ts' }
      }
    ])
  })

  it('user sees a tool input error when arguments are not objects, then input is kept', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          '{"message":{"tool_calls":[{"function":{"name":"read","arguments":"{"}}]},"done":true}\n'
        )
      )
    const provider = createChatProvider(
      providerConfig(),
      streamDependencies(fetch, () => 'generated-call')
    )

    await expect(collect(await provider.stream(streamInput('Read.')))).resolves.toEqual([
      { type: 'tool-input-start', toolCallId: 'generated-call', toolName: 'read' },
      {
        type: 'tool-input-error',
        toolCallId: 'generated-call',
        toolName: 'read',
        input: '{',
        errorText: 'The Ollama provider returned invalid tool arguments.'
      }
    ])
  })

  it('user sees thinking and text normalized when effort is auto, then think true is sent and both stream', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          '{"message":{"thinking":"Inspect."},"done":false}\n{"message":{"content":"Done."},"done":true}\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(
      collect(await provider.stream(streamInput('Hi', { thinkingEffort: 'auto' })))
    ).resolves.toEqual([
      { type: 'reasoning-start', id: 'part' },
      { type: 'reasoning-delta', id: 'part', delta: 'Inspect.' },
      { type: 'reasoning-end', id: 'part' },
      { type: 'text-start', id: 'part' },
      { type: 'text-delta', id: 'part', delta: 'Done.' },
      { type: 'text-end', id: 'part' }
    ])
    expect(await fetchCallRequestBody(fetch)).toMatchObject({ think: true })
  })

  it('user gets configured custom headers forwarded when calling show and chat, then both endpoints receive them', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ capabilities: ['completion'] })))
      .mockResolvedValueOnce(new Response('{"done":true}\n'))
    const provider = createChatProvider(
      providerConfig({
        headers: {
          authorization: 'Bearer ollama-token',
          'x-custom-proxy': 'enabled'
        }
      }),
      streamDependencies(fetch)
    )

    await provider.getModelCapabilities()
    await collect(await provider.stream(streamInput('Hello')))

    const showHeaders = fetchCallHeaders(fetch, 0)
    const chatHeaders = fetchCallHeaders(fetch, 1)
    expect(showHeaders.get('authorization')).toBe('Bearer ollama-token')
    expect(showHeaders.get('x-custom-proxy')).toBe('enabled')
    expect(showHeaders.get('content-type')).toBe('application/json')
    expect(chatHeaders.get('authorization')).toBe('Bearer ollama-token')
    expect(chatHeaders.get('x-custom-proxy')).toBe('enabled')
    expect(chatHeaders.get('content-type')).toBe('application/json')
  })

  it('user sees input, output, and total usage on finish when Ollama completes with eval counts, then finish carries usage', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          '{"message":{"content":"OK"},"done":false}\n{"done":true,"done_reason":"stop","prompt_eval_count":120,"eval_count":35}\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    const parts = await collectProtocol(await provider.stream(streamInput('Hi')))

    expect(parts.at(-1)).toEqual({
      type: 'provider-finish',
      reason: 'stop',
      usage: {
        inputTokens: 120,
        outputTokens: 35,
        totalTokens: 155
      }
    })
  })

  it('user sends chats with configured parameter defaults and call overrides when streaming, then Ollama options match', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response('{"done":true}\n'))
    const provider = createChatProvider(
      providerConfig({ parameters: { contextWindow: 8192, maxTokens: 1024, temperature: 0 } }),
      streamDependencies(fetch)
    )

    await collect(await provider.stream(streamInput('Hi')))
    await collect(await provider.stream(streamInput('Hi', { maxTokens: 512, temperature: 0.25 })))

    expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
      options: { num_ctx: 8192, num_predict: 1024, temperature: 0 }
    })
    expect(await fetchCallRequestBody(fetch, 1)).toMatchObject({
      options: { num_ctx: 8192, num_predict: 512, temperature: 0.25 }
    })
  })

  it('user omits Ollama tools when toolChoice is none, then auto toolChoice keeps tool declarations', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response('{"done":true}\n'))
    const provider = createChatProvider(
      providerConfig({ modelId: 'granite4.2:3b' }),
      streamDependencies(fetch)
    )

    expect(provider.provider).toBe('ollama')
    expect(provider.modelId).toBe('granite4.2:3b')

    await collect(
      await provider.stream(streamInput('Synthesize.', { tools: [readTool], toolChoice: 'none' }))
    )
    await collect(
      await provider.stream(streamInput('Inspect.', { tools: [readTool], toolChoice: 'auto' }))
    )

    expect(await fetchCallRequestBody(fetch, 0)).not.toHaveProperty('tools')
    expect(await fetchCallRequestBody(fetch, 1)).toMatchObject({
      tools: [{ type: 'function', function: { name: 'read' } }]
    })
  })

  it('user sets extended sampling options headers and extraBody on Ollama when streaming, then all fields map cleanly', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response('{"done":true}\n'))
    const provider = createChatProvider(
      providerConfig({
        headers: { 'X-Client': 'base' },
        parameters: {
          topP: 0.9,
          topK: 50,
          frequencyPenalty: 0.4,
          presencePenalty: 0.2,
          seed: 7,
          stopSequences: ['###'],
          reasoningEnabled: false,
          customHeaders: { 'x-client': 'override', 'X-Model': 'ollama' },
          extraBody: { keep_alive: '10m', model: 'hijack', stream: false }
        }
      }),
      streamDependencies(fetch)
    )

    await expect(provider.getModelCapabilities()).resolves.toBeNull()
    await collect(await provider.stream(streamInput('Hi', { thinkingEffort: 'high' })))

    const body = await fetchCallRequestBody(fetch, 0)
    expect(body).toMatchObject({
      model: 'qwen3',
      stream: true,
      keep_alive: '10m',
      options: {
        top_p: 0.9,
        top_k: 50,
        frequency_penalty: 0.4,
        presence_penalty: 0.2,
        seed: 7,
        stop: ['###']
      }
    })
    expect(body).not.toHaveProperty('think')
    expect(fetchCallHeaders(fetch, 0).get('x-client')).toBe('override')
    expect(fetchCallHeaders(fetch, 0).get('x-model')).toBe('ollama')
  })
})
