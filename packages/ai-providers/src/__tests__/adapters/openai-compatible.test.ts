import { describe, expect, it, vi } from 'vitest'

import { type ChatProviderConfiguration, createChatProvider } from '../../index'
import {
  collect,
  collectProtocol,
  fetchCallHeaders,
  fetchCallRequestBody,
  readTool,
  requestInitText,
  streamDependencies,
  streamInput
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

  it.each([
    {
      label: 'a call has no ID',
      emitted: [],
      body: 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
    },
    {
      label: 'stop leaves a call pending before EOF',
      emitted: ['tool-input-start', 'tool-input-delta'],
      body: 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{"}}]},"finish_reason":"stop"}]}\n\n'
    },
    {
      label: 'stop leaves a call pending before DONE',
      emitted: ['tool-input-start', 'tool-input-delta'],
      body: 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\\"path\\":"}}]},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
    }
  ])(
    'user gets an incomplete stream error when $label, then partial tool calls never run',
    async ({ body, emitted }) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body))
      const provider = createChatProvider(providerConfig(), streamDependencies(fetch))
      const stream = await provider.stream(streamInput('Read.'))
      const events: string[] = []

      await expect(Array.fromAsync(stream, (part) => events.push(part.type))).rejects.toMatchObject(
        { kind: 'incomplete_stream' }
      )
      expect(events).toEqual(emitted)
    }
  )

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

  it('user keeps streaming when containers, reasoning, and usage fields are null, then text emits without metrics', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":null}]}\n\ndata: {"choices":null}\n\ndata: {"usage":{"completion_tokens":null}}\n\ndata: {"choices":[{"delta":{"content":"Done.","reasoning_content":null}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        )
      )
    let receivedPerformanceMetrics = false
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(
      collect(
        await provider.stream(
          streamInput('Hi', {
            collectPerformanceMetrics: true,
            onPerformanceMetrics: () => {
              receivedPerformanceMetrics = true
            }
          })
        )
      )
    ).resolves.toEqual([
      { type: 'text-start', id: 'part' },
      { type: 'text-delta', id: 'part', delta: 'Done.' },
      { type: 'text-end', id: 'part' }
    ])
    expect(receivedPerformanceMetrics).toBe(false)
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
    const firstHeader = fetchCallHeaders(fetch, 0).get('x-session-id')
    const finalHeader = fetchCallHeaders(fetch, 3).get('x-session-id')
    expect(firstHeader).toMatch(/^k{55}_[0-9a-f]{8}$/)
    expect(firstHeader?.length).toBe(64)
    expect(finalHeader).toBe(firstHeader)
  })

  it('user omits x-session-id and prompt_cache_key when cacheRetention is none, then request stays uncached', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(
      await provider.stream(streamInput('Hi', { sessionId: 'sess-none', cacheRetention: 'none' }))
    )

    expect(fetchCallHeaders(fetch).get('x-session-id')).toBeNull()
    expect(await fetchCallRequestBody(fetch)).not.toHaveProperty('prompt_cache_key')
  })

  it('user sets toolChoice none on OpenAI-compatible requests when tools stay cached, then rejection strips only tool_choice', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"tool_choice":"none"')) return new Response('', { status: 400 })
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
      sessionId: 'sess-tc',
      cacheRetention: 'short'
    })

    expect(provider.provider).toBe('openai-compatible')
    expect(provider.modelId).toBe('qwen-coder')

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
      label: 'cached and reasoning token details',
      usage: {
        prompt_tokens: 150,
        prompt_tokens_details: { cached_tokens: 50 },
        completion_tokens: 30,
        completion_tokens_details: { reasoning_tokens: 12 },
        total_tokens: 180
      },
      expected: {
        inputTokens: 100,
        cachedInputTokens: 50,
        outputTokens: 30,
        reasoningTokens: 12,
        totalTokens: 180
      }
    },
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

  it('user tunes sampling penalties stop sequences and overrides when streaming, then Chat Completions sends them safely', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(
        async () =>
          new Response(
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
          )
      )
    const provider = createChatProvider(
      providerConfig({
        headers: { 'X-Shared': 'provider', 'X-Provider': '1' },
        parameters: {
          maxTokens: 2048,
          useMaxCompletionTokens: true,
          temperature: 0.4,
          topP: 0.9,
          frequencyPenalty: 0.5,
          presencePenalty: -0.2,
          stopSequences: ['END', 'STOP'],
          seed: 42,
          customHeaders: { 'x-shared': 'model', 'X-Model': '2' },
          extraBody: {
            chat_template_kwargs: { enable_thinking: false },
            model: 'hijack',
            stream: false
          }
        }
      }),
      streamDependencies(fetch)
    )

    await collect(await provider.stream(streamInput('Hi', { thinkingEffort: 'none' })))
    await collect(await provider.stream(streamInput('Think', { thinkingEffort: 'high' })))

    const plainBody = await fetchCallRequestBody(fetch, 0)
    expect(plainBody).toMatchObject({
      model: 'model',
      stream: true,
      max_completion_tokens: 2048,
      temperature: 0.4,
      top_p: 0.9,
      frequency_penalty: 0.5,
      presence_penalty: -0.2,
      stop: ['END', 'STOP'],
      seed: 42,
      chat_template_kwargs: { enable_thinking: false }
    })
    expect(plainBody).not.toHaveProperty('max_tokens')

    const headers = fetchCallHeaders(fetch, 0)
    expect(headers.get('x-shared')).toBe('model')
    expect(headers.get('x-provider')).toBe('1')
    expect(headers.get('x-model')).toBe('2')

    const reasoningBody = await fetchCallRequestBody(fetch, 1)
    expect(reasoningBody).not.toHaveProperty('temperature')
    expect(reasoningBody).not.toHaveProperty('top_p')
    expect(reasoningBody).toMatchObject({
      frequency_penalty: 0.5,
      presence_penalty: -0.2,
      stop: ['END', 'STOP'],
      seed: 42,
      reasoning_effort: 'high'
    })
  })

  it('user disables reasoning or restricts levels on Chat Completions when streaming, then reasoning params match', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(
        async () =>
          new Response(
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
          )
      )
    const disabledProvider = createChatProvider(
      providerConfig({ parameters: { reasoningEnabled: false, temperature: 0.5, topP: 0.8 } }),
      streamDependencies(fetch)
    )
    await expect(disabledProvider.getModelCapabilities()).resolves.toBeNull()
    await collect(await disabledProvider.stream(streamInput('Hi', { thinkingEffort: 'high' })))
    const disabledBody = await fetchCallRequestBody(fetch, 0)
    expect(disabledBody).not.toHaveProperty('reasoning_effort')
    expect(disabledBody).toMatchObject({ temperature: 0.5, top_p: 0.8 })

    const subsetProvider = createChatProvider(
      providerConfig({ parameters: { reasoningLevels: ['low', 'high'] } }),
      streamDependencies(fetch)
    )
    await expect(subsetProvider.getModelCapabilities()).resolves.toEqual({
      availability: 'unknown',
      selectableEfforts: ['none', 'low', 'high'],
      defaultEffort: 'high'
    })
    await collect(await subsetProvider.stream(streamInput('Hi', { thinkingEffort: 'xhigh' })))
    expect(await fetchCallRequestBody(fetch, 1)).toMatchObject({ reasoning_effort: 'high' })
  })

  it('user downgrades none to low when Chat Completions rejects reasoning_effort none, then omits sampling controls and remembers', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"reasoning_effort":"none"')) {
        return new Response(
          JSON.stringify({
            error: {
              param: 'reasoning_effort',
              message: "Invalid value: 'none'. Supported values are: 'low', 'medium', 'high'."
            }
          }),
          { status: 400 }
        )
      }
      return new Response(
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
      )
    })
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))
    const input = streamInput('Hi', {
      thinkingEffort: 'none',
      temperature: 0.4,
      topP: 0.9,
      collectPerformanceMetrics: true,
      sessionId: 'sess-low',
      cacheRetention: 'short'
    })

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(fetch).toHaveBeenCalledTimes(3)
    expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
      reasoning_effort: 'none',
      temperature: 0.4,
      top_p: 0.9,
      stream_options: { include_usage: true },
      prompt_cache_key: 'sess-low'
    })
    const downgraded = await fetchCallRequestBody(fetch, 1)
    expect(downgraded).toMatchObject({
      reasoning_effort: 'low',
      stream_options: { include_usage: true },
      prompt_cache_key: 'sess-low'
    })
    expect(downgraded).not.toHaveProperty('temperature')
    expect(downgraded).not.toHaveProperty('top_p')
    expect(await fetchCallRequestBody(fetch, 2)).toEqual(downgraded)
  })

  it('user drops reasoning_effort directly when non-reasoning Chat Completions rejects none opaquely, then sampling survives without probing low', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"reasoning_effort"')) return new Response('', { status: 400 })
      return new Response(
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
      )
    })
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(
      await provider.stream(
        streamInput('Hi', { thinkingEffort: 'none', temperature: 0.5, topP: 0.8 })
      )
    )

    expect(fetch).toHaveBeenCalledTimes(2)
    const stripped = await fetchCallRequestBody(fetch, 1)
    expect(stripped).not.toHaveProperty('reasoning_effort')
    expect(stripped).toMatchObject({ temperature: 0.5, top_p: 0.8 })
  })
})
