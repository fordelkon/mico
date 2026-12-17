import { describe, expect, it, vi } from 'vitest'

import {
  type ChatProviderConfiguration,
  type ChatProviderStreamInput,
  createChatProvider
} from '../../index'
import { collect, collectProtocol, fetchCallRequestBody, streamDependencies } from '../test-helpers'

type ProviderConfiguration = Extract<ChatProviderConfiguration, { provider: 'openai-compatible' }>

function providerConfig(overrides: Partial<ProviderConfiguration> = {}): ChatProviderConfiguration {
  return {
    provider: 'openai-compatible',
    baseUrl: 'https://example.com/v1',
    modelId: 'model',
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

describe('OpenAI-compatible provider', () => {
  it('user sees a length finish when the endpoint sends one, then it is mapped', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    const parts = await collectProtocol(await provider.stream(streamInput('Hello')))

    expect(parts).toContainEqual({ type: 'provider-finish', reason: 'length' })
  })

  it('user gets the tool definition serialized when tools are sent, then it maps over', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(
        async () =>
          new Response(
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
          )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(
      await provider.stream(
        streamInput('Read a file.', {
          tools: [
            {
              name: 'read',
              description: 'Read a file.',
              inputSchema: {
                type: 'object',
                properties: { path: { type: 'string' } },
                required: ['path']
              }
            }
          ]
        })
      )
    )

    expect(await fetchCallRequestBody(fetch)).toMatchObject({
      tools: [{ type: 'function', function: { name: 'read' } }]
    })
  })

  it('user sees a completed tool input when arguments fragment, then deltas assemble', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\\"path\\":"}}]}}]}\n\ndata: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput('Read a file.')))).resolves.toEqual([
      { type: 'tool-input-start', toolCallId: 'call_1', toolName: 'read' },
      { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '{"path":' },
      { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '"a.ts"}' },
      {
        type: 'tool-input-available',
        toolCallId: 'call_1',
        toolName: 'read',
        input: { path: 'a.ts' }
      }
    ])
  })

  it('user gets calls and results replayed when history is resent, then the ID is kept', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(
        async () =>
          new Response(
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
          )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(
      await provider.stream(
        streamInput('Hi', {
          messages: [
            {
              role: 'assistant',
              parts: [
                { type: 'text', text: 'I will read it.' },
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
          ]
        })
      )
    )

    expect(await fetchCallRequestBody(fetch)).toMatchObject({
      messages: [
        {
          role: 'assistant',
          content: 'I will read it.',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'read', arguments: '{"path":"a.ts"}' }
            }
          ]
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'export {}' }
      ]
    })
  })

  it('user gets a rejected stream when a call has no ID, then the error says why', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput('Read.')))).rejects.toMatchObject({
      kind: 'incomplete_stream'
    })
  })

  it('user sees buffered deltas flushed when the call name arrives, then order holds', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"arguments":"{}"}}]}}]}\n\ndata: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput('Read.')))).resolves.toEqual([
      { type: 'tool-input-start', toolCallId: 'call_1', toolName: 'read' },
      { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '{}' },
      {
        type: 'tool-input-available',
        toolCallId: 'call_1',
        toolName: 'read',
        input: {}
      }
    ])
  })

  it('user sees a tool input error when arguments are malformed, then raw input stays', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput('Read.')))).resolves.toContainEqual({
      type: 'tool-input-error',
      toolCallId: 'call_1',
      toolName: 'read',
      input: '{',
      errorText: 'The OpenAI-compatible provider returned invalid tool arguments.'
    })
  })

  it('user gets a rejected stream when a call is truncated, then the error says why', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{"}}]}}]}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput('Read.')))).rejects.toMatchObject({
      kind: 'incomplete_stream'
    })
  })

  it('user gets a rejected stream when DONE ends pending calls without length, then the stream fails', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\\"path\\":"}}]}}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput('Read.')))).rejects.toMatchObject({
      kind: 'incomplete_stream'
    })
  })

  it('user sees a length finish when tokens run out mid-tool-call, then partial calls are not executed', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"write","arguments":"{\\"path\\":\\"a.ts\\""}}]}}]}\n\ndata: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":",\\"content\\":\\"cut"}}]},"finish_reason":"length"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":12,"total_tokens":52}}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    const parts = await collectProtocol(await provider.stream(streamInput('Write a file.')))

    expect(parts).toEqual([
      { type: 'tool-input-start', toolCallId: 'call_1', toolName: 'write' },
      { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '{"path":"a.ts"' },
      { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: ',"content":"cut' },
      {
        type: 'provider-finish',
        reason: 'length',
        usage: { inputTokens: 40, outputTokens: 12, totalTokens: 52 }
      }
    ])
  })

  it('user sees Chat Completions appended when the root is versioned, then it stays', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(
        async () =>
          new Response(
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
          )
      )
    const provider = createChatProvider(
      providerConfig({ baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3' }),
      streamDependencies(fetch)
    )

    await collect(await provider.stream(streamInput('Hi', { thinkingEffort: 'medium' })))

    expect(fetch.mock.calls[0]?.[0]).toBe(
      'https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions'
    )
  })

  it('user gets an optimistic effort when streaming starts, then rejections drop it', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('', { status: 422 }))
      .mockImplementation(
        async () =>
          new Response(
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
          )
      )
    const provider = createChatProvider(
      providerConfig({ baseUrl: 'http://localhost:8000/v1' }),
      streamDependencies(fetch)
    )
    const input = streamInput('Hi', { thinkingEffort: 'high' })

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(fetch).toHaveBeenCalledTimes(3)
    expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
      reasoning_effort: 'high'
    })
    expect(await fetchCallRequestBody(fetch, 1)).not.toHaveProperty('reasoning_effort')
    expect(await fetchCallRequestBody(fetch, 2)).not.toHaveProperty('reasoning_effort')
  })

  it('user sees reasoning_content split from text when both stream, then kinds differ', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"reasoning_content":"Inspect."}}]}\n\ndata: {"choices":[{"delta":{"content":"Done."}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(
      providerConfig({ baseUrl: 'http://localhost:8000/v1' }),
      streamDependencies(fetch)
    )

    await expect(
      collect(await provider.stream(streamInput('Hi', { thinkingEffort: 'default' })))
    ).resolves.toEqual([
      { type: 'reasoning-start', id: 'part' },
      { type: 'reasoning-delta', id: 'part', delta: 'Inspect.' },
      { type: 'reasoning-end', id: 'part' },
      { type: 'text-start', id: 'part' },
      { type: 'text-delta', id: 'part', delta: 'Done.' },
      { type: 'text-end', id: 'part' }
    ])
  })

  it('user sees reasoning stream when content is null, then text still follows', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"content":null,"reasoning_content":"Inspect."}}]}\n\ndata: {"choices":[{"delta":{"content":"Done."}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput()))).resolves.toEqual([
      { type: 'reasoning-start', id: 'part' },
      { type: 'reasoning-delta', id: 'part', delta: 'Inspect.' },
      { type: 'reasoning-end', id: 'part' },
      { type: 'text-start', id: 'part' },
      { type: 'text-delta', id: 'part', delta: 'Done.' },
      { type: 'text-end', id: 'part' }
    ])
  })

  it('user sees no chunks when stream containers are null, then streaming completes', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":null}]}\n\ndata: {"choices":null}\n\ndata: {"usage":{"completion_tokens":null}}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput()))).resolves.toEqual([])
  })

  it('user gets no metrics when completion usage is null, then no callback fires', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"usage":{"completion_tokens":null}}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        )
      )
    let receivedPerformanceMetrics = false
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(
      await provider.stream(
        streamInput('Hi', {
          collectPerformanceMetrics: true,
          onPerformanceMetrics: () => {
            receivedPerformanceMetrics = true
          }
        })
      )
    )

    expect(receivedPerformanceMetrics).toBe(false)
  })

  it('user keeps streaming when reasoning fields arrive as null, then text still follows', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"content":"Done.","reasoning_content":null}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput()))).resolves.toEqual([
      { type: 'text-start', id: 'part' },
      { type: 'text-delta', id: 'part', delta: 'Done.' },
      { type: 'text-end', id: 'part' }
    ])
  })

  it('user sees text joined when content streams as parts, then it completes', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"content":[{"type":"text","text":"He"},{"type":"text","text":"llo"}]}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput()))).resolves.toEqual([
      { type: 'text-start', id: 'part' },
      { type: 'text-delta', id: 'part', delta: 'Hello' },
      { type: 'text-end', id: 'part' }
    ])
  })

  it('user gets a rejected stream when the endpoint sends an error string, then the failure is safe', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('data: {"error":"rate limited"}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput()))).rejects.toMatchObject({
      kind: 'provider'
    })
  })

  it('user sees the tool call assembled when the index is omitted, then it completes', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_1","function":{"name":"read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput('Read.')))).resolves.toEqual([
      { type: 'tool-input-start', toolCallId: 'call_1', toolName: 'read' },
      { type: 'tool-input-delta', toolCallId: 'call_1', inputTextDelta: '{}' },
      {
        type: 'tool-input-available',
        toolCallId: 'call_1',
        toolName: 'read',
        input: {}
      }
    ])
  })

  it('user gets the failing field in the error when an event is malformed, then it can be diagnosed', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('data: {"choices":[{"delta":{"content":123}}]}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput()))).rejects.toThrow(
      'choices.0.delta.content'
    )
  })

  it('user sees complete usage on finish when stream chunks report token details, then cached tokens split cleanly', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"content":"Done."}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":150,"prompt_tokens_details":{"cached_tokens":50},"completion_tokens":30,"completion_tokens_details":{"reasoning_tokens":12},"total_tokens":180}}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    const parts = await collectProtocol(await provider.stream(streamInput('Hi')))

    expect(parts.at(-1)).toEqual({
      type: 'provider-finish',
      reason: 'stop',
      usage: {
        inputTokens: 100,
        cachedInputTokens: 50,
        outputTokens: 30,
        reasoningTokens: 12,
        totalTokens: 180
      }
    })
  })

  it('user gets oversized tool-call IDs clamped across calls and results when replaying, then every ID fits 40 chars', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))
    const oversizedId = `call_${'z'.repeat(60)}`

    await collect(
      await provider.stream(
        streamInput('Next', {
          messages: [
            {
              role: 'assistant',
              parts: [
                {
                  type: 'tool-call',
                  toolCallId: oversizedId,
                  toolName: 'read',
                  argumentsJson: '{}'
                }
              ]
            },
            {
              role: 'tool',
              parts: [
                {
                  type: 'tool-result',
                  toolCallId: oversizedId,
                  toolName: 'read',
                  output: 'ok',
                  isError: false
                }
              ]
            }
          ]
        })
      )
    )

    const body = await fetchCallRequestBody(fetch)
    expect(body).toMatchObject({
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: expect.any(String), type: 'function' }]
        },
        { role: 'tool', tool_call_id: expect.any(String), content: 'ok' }
      ]
    })
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain(oversizedId)
    const idMatch = serialized.match(/"id":"([^"]+)"/)
    const toolCallIdMatch = serialized.match(/"tool_call_id":"([^"]+)"/)
    expect(idMatch?.[1]?.length).toBe(40)
    expect(toolCallIdMatch?.[1]).toBe(idMatch?.[1])
  })

  it('user gets reasoning_content replayed for same-provider turns when tool calls or metadata exist, then foreign reasoning drops', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(
      await provider.stream(
        streamInput('Continue', {
          messages: [
            {
              role: 'assistant',
              provider: 'anthropic-compatible',
              modelId: 'claude',
              parts: [
                { type: 'reasoning', text: 'Foreign thought.' },
                { type: 'text', text: 'Foreign answer.' }
              ]
            },
            {
              role: 'assistant',
              provider: 'openai-compatible',
              modelId: 'model',
              parts: [
                {
                  type: 'reasoning',
                  text: 'Metadata thought.',
                  providerMetadata: { 'openai-compatible': { reasoning: true } }
                },
                { type: 'text', text: 'Answer with thought.' }
              ]
            },
            {
              role: 'assistant',
              parts: [
                { type: 'reasoning', text: 'Plan tool call.' },
                {
                  type: 'tool-call',
                  toolCallId: 'call_1',
                  toolName: 'read',
                  argumentsJson: '{}'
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
                  output: 'ok',
                  isError: false
                }
              ]
            }
          ]
        })
      )
    )

    expect(await fetchCallRequestBody(fetch)).toMatchObject({
      messages: [
        { role: 'assistant', content: 'Foreign answer.' },
        {
          role: 'assistant',
          content: 'Answer with thought.',
          reasoning_content: 'Metadata thought.'
        },
        {
          role: 'assistant',
          content: null,
          reasoning_content: 'Plan tool call.',
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }
          ]
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'ok' }
      ]
    })
  })

  it('user gets prompt_cache_key, max_tokens, and temperature sent when configured, then strict gateway fallback drops optional fields', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('', { status: 400 }))
      .mockResolvedValueOnce(new Response('', { status: 400 }))
      .mockImplementation(
        async () =>
          new Response(
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
          )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(
      await provider.stream(
        streamInput('Hi', {
          collectPerformanceMetrics: true,
          sessionId: 'k'.repeat(70),
          cacheRetention: 'short',
          maxTokens: 512,
          temperature: 0.2
        })
      )
    )

    expect(fetch).toHaveBeenCalledTimes(3)
    expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
      stream_options: { include_usage: true },
      prompt_cache_key: 'k'.repeat(64),
      max_tokens: 512,
      temperature: 0.2
    })
    expect(await fetchCallRequestBody(fetch, 1)).not.toHaveProperty('stream_options')
    expect(await fetchCallRequestBody(fetch, 1)).toMatchObject({
      prompt_cache_key: 'k'.repeat(64)
    })
    expect(await fetchCallRequestBody(fetch, 2)).not.toHaveProperty('prompt_cache_key')
    expect(await fetchCallRequestBody(fetch, 2)).toMatchObject({
      max_tokens: 512,
      temperature: 0.2
    })
    expect(
      new Request('https://example.test', fetch.mock.calls[0]?.[1]).headers.get('x-session-id')
    ).toBe('k'.repeat(64))
    expect(
      new Request('https://example.test', fetch.mock.calls[2]?.[1]).headers.get('x-session-id')
    ).toBe('k'.repeat(64))
  })

  it('user omits x-session-id when cacheRetention is none, then custom X-Session-Id is preserved when set', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(
        async () =>
          new Response(
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
          )
      )
    const defaultProvider = createChatProvider(providerConfig(), streamDependencies(fetch))
    const customProvider = createChatProvider(
      providerConfig({ headers: { 'X-Session-Id': 'custom-session' } }),
      streamDependencies(fetch)
    )

    await collect(
      await defaultProvider.stream(
        streamInput('Hi', { sessionId: 'sess-none', cacheRetention: 'none' })
      )
    )
    await collect(
      await customProvider.stream(
        streamInput('Hi', { sessionId: 'sess-override', cacheRetention: 'short' })
      )
    )

    expect(
      new Request('https://example.test', fetch.mock.calls[0]?.[1]).headers.get('x-session-id')
    ).toBeNull()
    expect(await fetchCallRequestBody(fetch, 0)).not.toHaveProperty('prompt_cache_key')
    expect(
      new Request('https://example.test', fetch.mock.calls[1]?.[1]).headers.get('x-session-id')
    ).toBe('custom-session')
    expect(await fetchCallRequestBody(fetch, 1)).toMatchObject({
      prompt_cache_key: 'sess-override'
    })
  })
})
