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
  requestInitText,
  streamDependencies
} from '../test-helpers'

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
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"stream_options"') || bodyText.includes('"prompt_cache_key"')) {
        return new Response('', { status: 400 })
      }
      return new Response(
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
      )
    })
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

    expect(fetch).toHaveBeenCalledTimes(4)
    expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
      stream_options: { include_usage: true },
      prompt_cache_key: expect.stringMatching(/^k{55}_[0-9a-f]{8}$/),
      max_tokens: 512,
      temperature: 0.2
    })
    expect(await fetchCallRequestBody(fetch, 1)).not.toHaveProperty('stream_options')
    expect(await fetchCallRequestBody(fetch, 1)).toMatchObject({
      prompt_cache_key: expect.stringMatching(/^k{55}_[0-9a-f]{8}$/)
    })
    expect(await fetchCallRequestBody(fetch, 2)).not.toHaveProperty('prompt_cache_key')
    expect(await fetchCallRequestBody(fetch, 2)).toMatchObject({
      stream_options: { include_usage: true }
    })
    expect(await fetchCallRequestBody(fetch, 3)).not.toHaveProperty('stream_options')
    expect(await fetchCallRequestBody(fetch, 3)).not.toHaveProperty('prompt_cache_key')
    expect(await fetchCallRequestBody(fetch, 3)).toMatchObject({
      max_tokens: 512,
      temperature: 0.2
    })
    const firstHeader = new Request('https://example.test', fetch.mock.calls[0]?.[1]).headers.get(
      'x-session-id'
    )
    const finalHeader = new Request('https://example.test', fetch.mock.calls[3]?.[1]).headers.get(
      'x-session-id'
    )
    expect(firstHeader).toMatch(/^k{55}_[0-9a-f]{8}$/)
    expect(firstHeader?.length).toBe(64)
    expect(finalHeader).toBe(firstHeader)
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

  it('user isolates promptCacheKey rejection when toolChoice none and streamOptions are active, then other features survive', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"prompt_cache_key"')) return new Response('', { status: 400 })
      return new Response(
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
      )
    })
    const provider = createChatProvider(
      providerConfig({ modelId: 'qwen-coder' }),
      streamDependencies(fetch)
    )
    const input = streamInput('Synthesize.', {
      tools: [readTool],
      toolChoice: 'none',
      collectPerformanceMetrics: true,
      sessionId: 'sess-iso',
      cacheRetention: 'short'
    })

    expect(provider.provider).toBe('openai-compatible')
    expect(provider.modelId).toBe('qwen-coder')

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(fetch).toHaveBeenCalledTimes(5)
    const succeeded = await fetchCallRequestBody(fetch, 3)
    expect(succeeded).not.toHaveProperty('prompt_cache_key')
    expect(succeeded).toMatchObject({
      tool_choice: 'none',
      stream_options: { include_usage: true },
      tools: [{ type: 'function', function: { name: 'read' } }]
    })
    expect(await fetchCallRequestBody(fetch, 4)).toEqual(succeeded)
  })

  it('user sets toolChoice none on OpenAI-compatible requests when tools stay cached, then rejection strips only tool_choice', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"tool_choice":"none"')) return new Response('', { status: 400 })
      return new Response(
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
      )
    })
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))
    const input = streamInput('Synthesize.', {
      tools: [readTool],
      toolChoice: 'none',
      sessionId: 'sess-tc',
      cacheRetention: 'short'
    })

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(fetch).toHaveBeenCalledTimes(3)
    expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
      tool_choice: 'none',
      prompt_cache_key: 'sess-tc'
    })
    const retried = await fetchCallRequestBody(fetch, 1)
    expect(retried).not.toHaveProperty('tool_choice')
    expect(retried).toMatchObject({
      prompt_cache_key: 'sess-tc',
      tools: [{ type: 'function', function: { name: 'read' } }]
    })
    expect(await fetchCallRequestBody(fetch, 2)).toEqual(retried)
  })

  it('user omits temperature when OpenAI-compatible reasoning is enabled, then disabled reasoning keeps temperature', async () => {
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
      await provider.stream(streamInput('Think.', { thinkingEffort: 'high', temperature: 0.5 }))
    )
    await collect(
      await provider.stream(streamInput('Plain.', { thinkingEffort: 'none', temperature: 0.5 }))
    )

    expect(await fetchCallRequestBody(fetch, 0)).not.toHaveProperty('temperature')
    expect(await fetchCallRequestBody(fetch, 1)).toMatchObject({ temperature: 0.5 })
  })

  it.each([
    {
      label: 'top-level cache_creation_input_tokens',
      usage: {
        prompt_tokens: 200,
        cache_creation_input_tokens: 60,
        prompt_tokens_details: { cached_tokens: 40 },
        completion_tokens: 25,
        total_tokens: 225
      },
      expected: {
        inputTokens: 100,
        cachedInputTokens: 40,
        cacheWriteTokens: 60,
        outputTokens: 25,
        totalTokens: 225
      }
    },
    {
      label: 'prompt_tokens_details cache_write_tokens',
      usage: {
        prompt_tokens: 150,
        prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 50 },
        completion_tokens: 20,
        total_tokens: 170
      },
      expected: {
        inputTokens: 70,
        cachedInputTokens: 30,
        cacheWriteTokens: 50,
        outputTokens: 20,
        totalTokens: 170
      }
    },
    {
      label: 'invalid negative cache_write_tokens ignored',
      usage: {
        prompt_tokens: 100,
        cache_write_tokens: -5,
        completion_tokens: 10,
        total_tokens: 110
      },
      expected: {
        inputTokens: 100,
        outputTokens: 10,
        totalTokens: 110
      }
    }
  ])(
    'user receives gateway usage with $label when streaming finishes, then cacheWriteTokens normalizes cleanly',
    async ({ usage, expected }) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(
          new Response(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage })}\n\ndata: [DONE]\n\n`
          )
        )
      const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

      const parts = await collectProtocol(await provider.stream(streamInput('Hi')))

      expect(parts.at(-1)).toEqual({
        type: 'provider-finish',
        reason: 'stop',
        usage: expected
      })
    }
  )

  it('user sees deduplicated reasoning when gateways mirror alias fields or leave earlier aliases empty, then each chunk emits once', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"reasoning_content":"First.","reasoning":"First.","reasoning_text":"First."}}]}\n\ndata: {"choices":[{"delta":{"reasoning_content":"","reasoning":" Second.","reasoning_text":" Second."}}]}\n\ndata: {"choices":[{"delta":{"reasoning_content":null,"reasoning":"","reasoning_text":" Third."}}]}\n\ndata: {"choices":[{"delta":{"content":"Answer."}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput('Hi')))).resolves.toEqual([
      { type: 'reasoning-start', id: 'part' },
      { type: 'reasoning-delta', id: 'part', delta: 'First.' },
      { type: 'reasoning-delta', id: 'part', delta: ' Second.' },
      { type: 'reasoning-delta', id: 'part', delta: ' Third.' },
      { type: 'reasoning-end', id: 'part' },
      { type: 'text-start', id: 'part' },
      { type: 'text-delta', id: 'part', delta: 'Answer.' },
      { type: 'text-end', id: 'part' }
    ])
  })
})
