import { describe, expect, it, vi } from 'vitest'

import {
  type ChatProviderConfiguration,
  type ChatProviderStreamInput,
  createChatProvider
} from '../../index'
import {
  collect,
  collectProtocol,
  fetchCallRequestBody,
  readTool,
  streamDependencies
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

function streamInput(
  text = 'Hi',
  overrides: Partial<ChatProviderStreamInput> = {}
): ChatProviderStreamInput {
  return {
    messages: [{ role: 'user', parts: [{ type: 'text', text }] }],
    thinkingEffort: 'none',
    signal: new AbortController().signal,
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

  it('user keeps a gateway prefix when the endpoint is added, then requests go under', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('{"done":true}\n'))
    const provider = createChatProvider(
      providerConfig({ baseUrl: 'https://gateway.example.com/ollama' }),
      streamDependencies(fetch)
    )

    await collect(await provider.stream(streamInput('Hello.')))

    expect(fetch.mock.calls[0]?.[0]).toBe('https://gateway.example.com/ollama/api/chat')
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

  it('user sees thinking and text normalized when NDJSON has both, then each streams', async () => {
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
  })

  it('user gets thinking enabled when effort is automatic, then think true is sent', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('{"done":true}\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(await provider.stream(streamInput('Hi', { thinkingEffort: 'auto' })))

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

    const showHeaders = new Headers(fetch.mock.calls[0]?.[1]?.headers)
    const chatHeaders = new Headers(fetch.mock.calls[1]?.[1]?.headers)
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

  it('user sends a chat when a local model has defaults, then Ollama gets its window, output limit and zero temperature', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('{"done":true}\n'))
    const provider = createChatProvider(
      providerConfig({ parameters: { contextWindow: 8192, maxTokens: 1024, temperature: 0 } }),
      streamDependencies(fetch)
    )
    await collect(await provider.stream(streamInput('Hi')))
    expect(await fetchCallRequestBody(fetch)).toMatchObject({
      options: { num_ctx: 8192, num_predict: 1024, temperature: 0 }
    })
  })

  it('user gets maxTokens and temperature mapped to Ollama options when provided, then num_predict and temperature are sent', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('{"done":true}\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(await provider.stream(streamInput('Hi', { maxTokens: 512, temperature: 0.25 })))

    expect(await fetchCallRequestBody(fetch)).toMatchObject({
      options: {
        num_predict: 512,
        temperature: 0.25
      }
    })
  })

  it('user gets foreign reasoning stripped, orphan calls closed, and malformed tool JSON guarded when replaying, then request succeeds', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('{"done":true}\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(
      await provider.stream(
        streamInput('Next', {
          messages: [
            {
              role: 'assistant',
              provider: 'anthropic-compatible',
              modelId: 'claude',
              parts: [
                { type: 'reasoning', text: 'Foreign thought.' },
                {
                  type: 'tool-call',
                  toolCallId: 'call_bad',
                  toolName: 'read',
                  argumentsJson: '{broken'
                }
              ]
            },
            { role: 'user', parts: [{ type: 'text', text: 'Next' }] }
          ]
        })
      )
    )

    const body = await fetchCallRequestBody(fetch)
    expect(body).toMatchObject({
      messages: [
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'call_bad', type: 'function', function: { name: 'read', arguments: {} } }
          ]
        },
        { role: 'tool', tool_name: 'read', content: 'No result provided.' },
        { role: 'user', content: 'Next' }
      ]
    })
    expect(JSON.stringify(body)).not.toContain('Foreign thought.')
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
})
