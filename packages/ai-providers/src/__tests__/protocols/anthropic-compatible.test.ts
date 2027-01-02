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

type ProviderConfiguration = Extract<
  ChatProviderConfiguration,
  { provider: 'anthropic-compatible' }
>

function providerConfig(overrides: Partial<ProviderConfiguration> = {}): ChatProviderConfiguration {
  return {
    provider: 'anthropic-compatible',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'key',
    modelId: 'claude',
    ...overrides
  }
}

describe('Anthropic-compatible provider', () => {
  it('user sees a streamed tool use when tool blocks are emitted, then input streams', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'event: content_block_start\ndata: {"index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read","input":{}}}\n\nevent: content_block_delta\ndata: {"index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n\nevent: content_block_delta\ndata: {"index":1,"delta":{"type":"input_json_delta","partial_json":"\\"a.ts\\"}"}}\n\nevent: content_block_stop\ndata: {"index":1}\n\nevent: message_stop\ndata: {}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    const chunks = await collect(await provider.stream(streamInput('Read.', { tools: [readTool] })))

    expect(await fetchCallRequestBody(fetch)).toMatchObject({
      tools: [{ name: 'read', input_schema: { type: 'object' } }]
    })
    expect(chunks).toEqual([
      { type: 'tool-input-start', toolCallId: 'toolu_1', toolName: 'read' },
      { type: 'tool-input-delta', toolCallId: 'toolu_1', inputTextDelta: '{"path":' },
      { type: 'tool-input-delta', toolCallId: 'toolu_1', inputTextDelta: '"a.ts"}' },
      {
        type: 'tool-input-available',
        toolCallId: 'toolu_1',
        toolName: 'read',
        input: { path: 'a.ts' }
      }
    ])
  })

  it('user gets tool history replayed when a chat resumes, then IDs sanitize and results carry is_error', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response('event: message_stop\ndata: {}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(
      await provider.stream(
        streamInput('Hi', {
          messages: [
            {
              role: 'assistant',
              parts: [
                {
                  type: 'tool-call',
                  toolCallId: 'call:1',
                  toolName: 'read',
                  argumentsJson: '{"path":"a.ts"}'
                },
                { type: 'text', text: 'Reading now.' }
              ]
            },
            {
              role: 'tool',
              parts: [
                {
                  type: 'tool-result',
                  toolCallId: 'call:1',
                  toolName: 'read',
                  output: 'not found',
                  isError: true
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
          content: [
            {
              type: 'tool_use',
              id: 'call_1',
              name: 'read',
              input: { path: 'a.ts' }
            },
            { type: 'text', text: 'Reading now.' }
          ]
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_1', content: 'not found', is_error: true }
          ]
        }
      ]
    })
  })

  it('user gets a rejected stream when a tool block is empty, then the error says why', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'event: content_block_start\ndata: {"index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"read"}}\n\nevent: content_block_stop\ndata: {"index":0}\n\nevent: message_stop\ndata: {}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(collect(await provider.stream(streamInput('Read.')))).rejects.toMatchObject({
      kind: 'incomplete_stream'
    })
  })

  it('user receives message_stop when a tool block is still open, then the stream fails without releasing input', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'event: content_block_start\ndata: {"index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"read","input":{}}}\n\nevent: message_stop\ndata: {}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))
    const stream = await provider.stream(streamInput('Read.'))
    const events: string[] = []

    await expect(Array.fromAsync(stream, (part) => events.push(part.type))).rejects.toMatchObject({
      kind: 'incomplete_stream'
    })
    expect(events).toEqual(['tool-input-start'])
  })

  it('user gets a retried stream when x-api-key is rejected, then bearer auth is used', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401, statusText: 'Unauthorized' }))
      .mockImplementation(async () => new Response('event: message_stop\ndata: {}\n\n'))
    const provider = createChatProvider(
      providerConfig({ baseUrl: 'https://example.com', apiKey: 'provider-key', modelId: 'model' }),
      streamDependencies(fetch)
    )

    await collect(await provider.stream(streamInput()))

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetchCallHeaders(fetch, 0).get('x-api-key')).toBe('provider-key')
    expect(fetchCallHeaders(fetch, 1).get('authorization')).toBe('Bearer provider-key')
  })

  it('user sees only text output when metadata events follow, then they are ignored', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'event: content_block_delta\ndata: {"index":0,"delta":{"type":"text_delta","text":"Done."}}\n\nevent: message_delta\ndata: {"delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await expect(
      collect(await provider.stream(streamInput('Hi', { thinkingEffort: 'auto' })))
    ).resolves.toEqual([
      { type: 'text-start', id: 'part' },
      { type: 'text-delta', id: 'part', delta: 'Done.' },
      { type: 'text-end', id: 'part' }
    ])
  })

  it('user sees a thinking control when capabilities load, then efforts are selectable', async () => {
    const provider = createChatProvider(providerConfig())

    await expect(provider.getModelCapabilities()).resolves.toEqual({
      availability: 'unknown',
      selectableEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium'
    })
  })

  it.each(['default', 'auto'] as const)(
    'user leaves thinking to provider default when thinkingEffort is %s, then request omits thinking',
    async (thinkingEffort) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementation(async () => new Response('event: message_stop\ndata: {}\n\n'))
      const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

      await collect(await provider.stream(streamInput('Hi', { thinkingEffort })))

      expect(await fetchCallRequestBody(fetch)).not.toHaveProperty('thinking')
    }
  )

  it('user sees a length finish when tokens run out, then xhigh reserves capacity', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"type":"adaptive"')) return new Response('', { status: 400 })
      return new Response(
        'event: message_delta\ndata: {"delta":{"stop_reason":"max_tokens"}}\n\nevent: message_stop\ndata: {}\n\n'
      )
    })
    const provider = createChatProvider(
      providerConfig({ maxTokens: 8192 }),
      streamDependencies(fetch)
    )

    expect(provider.getProtocolCapabilities?.().thinkingMode).toBe('adaptive')
    const chunks = await collectProtocol(
      await provider.stream(streamInput('Hi', { thinkingEffort: 'xhigh' }))
    )

    expect(chunks).toContainEqual({ type: 'provider-finish', reason: 'length' })
    expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'max' }
    })
    expect(await fetchCallRequestBody(fetch, 1)).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' }
    })
    expect(await fetchCallRequestBody(fetch, 2)).toMatchObject({
      thinking: { type: 'enabled', budget_tokens: 7168 }
    })
    expect(provider.getProtocolCapabilities?.().thinkingMode).toBe('budget')
  })

  it.each([400, 422])(
    'user gets budget thinking when adaptive returns %s, then the capped fallback is cached',
    async (status) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(new Response('', { status }))
        .mockImplementation(async () => new Response('event: message_stop\ndata: {}\n\n'))
      const provider = createChatProvider(
        providerConfig({
          baseUrl: 'https://gateway.example',
          modelId: 'third-party-reasoner',
          maxTokens: 8192
        }),
        streamDependencies(fetch)
      )

      await collect(await provider.stream(streamInput('Hi', { thinkingEffort: 'high' })))

      const first = await fetchCallRequestBody(fetch, 0)
      const second = await fetchCallRequestBody(fetch, 1)
      expect(first).toMatchObject({ thinking: { type: 'adaptive' } })
      expect(second).toMatchObject({
        max_tokens: 8192,
        thinking: { type: 'enabled', budget_tokens: 6144 }
      })

      await collect(await provider.stream(streamInput('Again', { thinkingEffort: 'high' })))
      expect(await fetchCallRequestBody(fetch, 2)).toMatchObject({
        max_tokens: 8192,
        thinking: { type: 'enabled', budget_tokens: 6144 }
      })
      expect(fetch).toHaveBeenCalledTimes(3)
    }
  )

  it('user gets concatenated signatures, text, and continuation when signature deltas split, then full signature survives', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'event: content_block_start\ndata: {"index":0,"content_block":{"type":"thinking","thinking":"First."}}\n\nevent: content_block_delta\ndata: {"index":0,"delta":{"type":"thinking_delta","thinking":" Second."}}\n\nevent: content_block_delta\ndata: {"index":0,"delta":{"type":"signature_delta","signature":"sig_part1_"}}\n\nevent: content_block_delta\ndata: {"index":0,"delta":{"type":"signature_delta","signature":"sig_part2"}}\n\nevent: content_block_stop\ndata: {"index":0}\n\nevent: content_block_delta\ndata: {"index":1,"delta":{"type":"text_delta","text":"Done."}}\n\nevent: message_stop\ndata: {}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    const parts = await collectProtocol(
      await provider.stream(streamInput('Hi', { thinkingEffort: 'high' }))
    )

    expect(parts).toEqual([
      { type: 'reasoning-start', id: 'part' },
      { type: 'reasoning-delta', id: 'part', delta: 'First.' },
      { type: 'reasoning-delta', id: 'part', delta: ' Second.' },
      {
        type: 'reasoning-end',
        id: 'part',
        providerMetadata: { anthropic: { signature: 'sig_part1_sig_part2' } }
      },
      { type: 'text-start', id: 'part' },
      { type: 'text-delta', id: 'part', delta: 'Done.' },
      { type: 'text-end', id: 'part' },
      {
        type: 'provider-finish',
        reason: 'stop',
        continuation: {
          provider: 'anthropic-compatible',
          reasoningSignatures: { '0': 'sig_part1_sig_part2' }
        }
      }
    ])
  })

  it('user gets redacted thinking streamed and replayed when redacted blocks appear, then opaque data survives', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'event: content_block_start\ndata: {"index":0,"content_block":{"type":"redacted_thinking","data":"opaque_blob"}}\n\nevent: content_block_stop\ndata: {"index":0}\n\nevent: message_stop\ndata: {}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    const chunks = await collect(
      await provider.stream(
        streamInput('Continue', {
          messages: [
            {
              role: 'assistant',
              parts: [
                {
                  type: 'reasoning',
                  text: '',
                  redacted: true,
                  providerMetadata: { anthropic: { redactedData: 'prev_redacted' } }
                },
                {
                  type: 'reasoning',
                  text: '',
                  redacted: true,
                  signature: 'prev_redacted_2'
                },
                {
                  type: 'reasoning',
                  text: 'Visible step.',
                  signature: 'sig_visible'
                },
                { type: 'text', text: 'Done.' }
              ]
            },
            { role: 'user', parts: [{ type: 'text', text: 'Continue' }] }
          ]
        })
      )
    )

    expect(await fetchCallRequestBody(fetch)).toMatchObject({
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'redacted_thinking', data: 'prev_redacted' },
            { type: 'redacted_thinking', data: 'prev_redacted_2' },
            { type: 'thinking', thinking: 'Visible step.', signature: 'sig_visible' },
            { type: 'text', text: 'Done.' }
          ]
        },
        { role: 'user', content: [{ type: 'text', text: 'Continue' }] }
      ]
    })
    expect(chunks).toEqual([
      {
        type: 'reasoning-start',
        id: 'part',
        providerMetadata: { anthropic: { redactedData: 'opaque_blob', redacted: true } }
      },
      {
        type: 'reasoning-end',
        id: 'part',
        providerMetadata: { anthropic: { redactedData: 'opaque_blob', redacted: true } }
      }
    ])
  })

  it.each([
    { thinkingEffort: 'minimal' as const, effort: 'low' },
    { thinkingEffort: 'low' as const, effort: 'low' },
    { thinkingEffort: 'medium' as const, effort: 'medium' },
    { thinkingEffort: 'high' as const, effort: 'high' },
    { thinkingEffort: 'xhigh' as const, effort: 'max' },
    { thinkingEffort: 'max' as const, effort: 'max' }
  ])(
    'user gets adaptive output_config effort $effort when thinking is $thinkingEffort, then temperature is omitted',
    async ({ thinkingEffort, effort }) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response('event: message_stop\ndata: {}\n\n'))
      const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

      await collect(
        await provider.stream(
          streamInput('Hi', { thinkingEffort, maxTokens: 4096, temperature: 0.7 })
        )
      )

      const body = await fetchCallRequestBody(fetch)
      expect(body).toMatchObject({
        max_tokens: 4096,
        thinking: { type: 'adaptive' },
        output_config: { effort }
      })
      expect(body).not.toHaveProperty('temperature')
    }
  )

  it('user disables thinking with maxTokens and temperature when thinkingEffort is none, then all reach the request', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('event: message_stop\ndata: {}\n\n'))
    const provider = createChatProvider(
      providerConfig({ maxTokens: 8192 }),
      streamDependencies(fetch)
    )

    await collect(
      await provider.stream(
        streamInput('Hi', { thinkingEffort: 'none', maxTokens: 2048, temperature: 0.3 })
      )
    )

    const body = await fetchCallRequestBody(fetch)
    expect(body).toMatchObject({
      max_tokens: 2048,
      temperature: 0.3,
      thinking: { type: 'disabled' }
    })
    expect(body).not.toHaveProperty('output_config')
  })

  it.each([400, 422])(
    'user strips disabled thinking when gateway returns %s, then caching survives and rejection is remembered',
    async (status) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
        const bodyText = await requestInitText(init)
        if (bodyText.includes('"thinking":{"type":"disabled"}')) {
          return new Response('{"error":"thinking disabled unsupported"}', { status })
        }
        return new Response('event: message_stop\ndata: {}\n\n')
      })
      const provider = createChatProvider(providerConfig(), streamDependencies(fetch))
      const input = streamInput('Hi', {
        thinkingEffort: 'none',
        cacheRetention: 'short',
        temperature: 0.4,
        tools: [readTool]
      })

      await collect(await provider.stream(input))
      await collect(await provider.stream(input))

      expect(fetch).toHaveBeenCalledTimes(3)
      expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
        thinking: { type: 'disabled' },
        temperature: 0.4,
        tools: [{ name: 'read', cache_control: { type: 'ephemeral' } }]
      })
      const recovered = await fetchCallRequestBody(fetch, 1)
      expect(recovered).not.toHaveProperty('thinking')
      expect(recovered).toMatchObject({
        temperature: 0.4,
        tools: [{ name: 'read', cache_control: { type: 'ephemeral' } }],
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } }]
          }
        ]
      })
      const subsequent = await fetchCallRequestBody(fetch, 2)
      expect(subsequent).not.toHaveProperty('thinking')
      expect(subsequent).toMatchObject({
        temperature: 0.4,
        tools: [{ name: 'read', cache_control: { type: 'ephemeral' } }]
      })
    }
  )

  it.each(['refusal', 'sensitive'])(
    'user sees content-filter finish when Anthropic stops with %s, then safety block is reported',
    async (stopReason) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(
          new Response(
            `event: message_delta\ndata: {"delta":{"stop_reason":"${stopReason}"}}\n\nevent: message_stop\ndata: {}\n\n`
          )
        )
      const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

      const parts = await collectProtocol(await provider.stream(streamInput('Hi')))

      expect(parts).toContainEqual({ type: 'provider-finish', reason: 'content-filter' })
    }
  )

  it('user sees complete usage on finish when message_start and message_delta report counts, then cache metrics combine', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(
          'event: message_start\ndata: {"message":{"usage":{"input_tokens":100,"cache_read_input_tokens":250,"cache_creation_input_tokens":50,"output_tokens":1}}}\n\nevent: message_delta\ndata: {"delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":40}}\n\nevent: message_stop\ndata: {}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    const parts = await collectProtocol(await provider.stream(streamInput('Hi')))

    expect(parts).toContainEqual({
      type: 'provider-finish',
      reason: 'tool-calls',
      usage: {
        inputTokens: 100,
        cachedInputTokens: 250,
        cacheWriteTokens: 50,
        outputTokens: 40,
        totalTokens: 440
      }
    })
  })

  it('user gets cache_control breakpoints when cacheRetention is enabled, then proxy rejection falls back cleanly', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"cache_control"')) return new Response('', { status: 400 })
      return new Response('event: message_stop\ndata: {}\n\n')
    })
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    const input = streamInput('Hi', {
      cacheRetention: 'long',
      tools: [readTool],
      messages: [
        { role: 'system', parts: [{ type: 'text', text: 'System rules.' }] },
        { role: 'user', parts: [{ type: 'text', text: 'Inspect.' }] }
      ]
    })

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(fetch).toHaveBeenCalledTimes(4)
    expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
      system: [
        {
          type: 'text',
          text: 'System rules.',
          cache_control: { type: 'ephemeral', ttl: '1h' }
        }
      ],
      tools: [
        {
          name: 'read',
          cache_control: { type: 'ephemeral', ttl: '1h' }
        }
      ],
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Inspect.',
              cache_control: { type: 'ephemeral', ttl: '1h' }
            }
          ]
        }
      ]
    })
    expect(await fetchCallRequestBody(fetch, 1)).toMatchObject({
      system: [{ type: 'text', text: 'System rules.', cache_control: { type: 'ephemeral' } }]
    })
    expect(await fetchCallRequestBody(fetch, 2)).toMatchObject({
      system: 'System rules.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Inspect.' }] }]
    })
    expect(await fetchCallRequestBody(fetch, 3)).toMatchObject({
      system: 'System rules.'
    })
  })

  it('user gets four cache breakpoints across tools, system, and two user turns when history grows, then limit holds', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('event: message_stop\ndata: {}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))
    const writeTool = {
      name: 'write',
      description: 'Write a file.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } }
    }

    await collect(
      await provider.stream(
        streamInput('Unused', {
          cacheRetention: 'short',
          tools: [readTool, writeTool],
          messages: [
            { role: 'system', parts: [{ type: 'text', text: 'System rules.' }] },
            { role: 'user', parts: [{ type: 'text', text: 'Workspace snapshot.' }] },
            { role: 'user', parts: [{ type: 'text', text: 'Inspect files.' }] },
            {
              role: 'assistant',
              parts: [
                {
                  type: 'tool-call',
                  toolCallId: 'toolu_1',
                  toolName: 'read',
                  argumentsJson: '{"path":"a.ts"}'
                },
                {
                  type: 'tool-call',
                  toolCallId: 'toolu_2',
                  toolName: 'read',
                  argumentsJson: '{"path":"b.ts"}'
                }
              ]
            },
            {
              role: 'tool',
              parts: [
                {
                  type: 'tool-result',
                  toolCallId: 'toolu_1',
                  toolName: 'read',
                  output: 'file a',
                  isError: false
                }
              ]
            },
            {
              role: 'tool',
              parts: [
                {
                  type: 'tool-result',
                  toolCallId: 'toolu_2',
                  toolName: 'read',
                  output: 'file b',
                  isError: false
                }
              ]
            },
            {
              role: 'assistant',
              parts: [
                {
                  type: 'tool-call',
                  toolCallId: 'toolu_3',
                  toolName: 'read',
                  argumentsJson: '{"path":"c.ts"}'
                }
              ]
            },
            {
              role: 'tool',
              parts: [
                {
                  type: 'tool-result',
                  toolCallId: 'toolu_3',
                  toolName: 'read',
                  output: 'file c',
                  isError: false
                }
              ]
            }
          ]
        })
      )
    )

    const body = await fetchCallRequestBody(fetch)
    expect(body).toEqual({
      model: 'claude',
      max_tokens: 8192,
      stream: true,
      thinking: { type: 'disabled' },
      system: [{ type: 'text', text: 'System rules.', cache_control: { type: 'ephemeral' } }],
      tools: [
        { name: 'read', description: 'Read a file.', input_schema: readTool.inputSchema },
        {
          name: 'write',
          description: 'Write a file.',
          input_schema: writeTool.inputSchema,
          cache_control: { type: 'ephemeral' }
        }
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Workspace snapshot.' },
            { type: 'text', text: 'Inspect files.' }
          ]
        },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_1', name: 'read', input: { path: 'a.ts' } },
            { type: 'tool_use', id: 'toolu_2', name: 'read', input: { path: 'b.ts' } }
          ]
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file a', is_error: false },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_2',
              content: 'file b',
              is_error: false,
              cache_control: { type: 'ephemeral' }
            }
          ]
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_3', name: 'read', input: { path: 'c.ts' } }]
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_3',
              content: 'file c',
              is_error: false,
              cache_control: { type: 'ephemeral' }
            }
          ]
        }
      ]
    })
    expect(JSON.stringify(body).match(/"cache_control":/g)?.length).toBe(4)
  })

  it('user gets adjacent user turns merged and non-cacheable turns skipped when breakpoints are placed, then two turns stay cached', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('event: message_stop\ndata: {}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(
      await provider.stream(
        streamInput('Unused', {
          cacheRetention: 'long',
          messages: [
            { role: 'user', parts: [{ type: 'text', text: 'Project guidance.' }] },
            {
              role: 'user',
              parts: [
                { type: 'text', text: 'First line.' },
                { type: 'text', text: 'Second line.' }
              ]
            },
            { role: 'assistant', parts: [{ type: 'text', text: 'Acknowledged.' }] },
            { role: 'user', parts: [{ type: 'text', text: 'Follow up.' }] },
            { role: 'assistant', parts: [{ type: 'text', text: 'Thinking.' }] },
            {
              role: 'user',
              parts: [{ type: 'reasoning', text: 'Opaque', signature: 'sig_only' }]
            }
          ]
        })
      )
    )

    const body = await fetchCallRequestBody(fetch)
    expect(body).toEqual({
      model: 'claude',
      max_tokens: 8192,
      stream: true,
      thinking: { type: 'disabled' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Project guidance.' },
            { type: 'text', text: 'First line.' },
            {
              type: 'text',
              text: 'Second line.',
              cache_control: { type: 'ephemeral', ttl: '1h' }
            }
          ]
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Acknowledged.' }] },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Follow up.',
              cache_control: { type: 'ephemeral', ttl: '1h' }
            }
          ]
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Thinking.' }] },
        {
          role: 'user',
          content: [{ type: 'thinking', thinking: 'Opaque', signature: 'sig_only' }]
        }
      ]
    })
    expect(JSON.stringify(body).match(/"cache_control":/g)?.length).toBe(2)
  })

  it('user sends clamped or custom x-session-id headers when sessionId is set, then cacheRetention none omits it', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response('event: message_stop\ndata: {}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))
    const customProvider = createChatProvider(
      providerConfig({ headers: { 'X-Session-Id': 'custom-affinity' } }),
      streamDependencies(fetch)
    )
    const longSessionId = 'a'.repeat(72)

    await collect(
      await provider.stream(
        streamInput('Hi', { sessionId: longSessionId, cacheRetention: 'short' })
      )
    )
    await collect(await provider.stream(streamInput('Hi', { sessionId: 'sess-default' })))
    await collect(
      await provider.stream(
        streamInput('Hi', { sessionId: 'sess-uncached', cacheRetention: 'none' })
      )
    )
    await collect(
      await customProvider.stream(
        streamInput('Hi', { sessionId: 'session-from-input', cacheRetention: 'short' })
      )
    )

    const clampedHeader = fetchCallHeaders(fetch, 0).get('x-session-id')
    expect(clampedHeader).toMatch(/^a{55}_[0-9a-f]{8}$/)
    expect(clampedHeader?.length).toBe(64)
    expect(fetchCallHeaders(fetch, 1).get('x-session-id')).toBe('sess-default')
    expect(fetchCallHeaders(fetch, 2).get('x-session-id')).toBeNull()
    expect(fetchCallHeaders(fetch, 3).get('x-session-id')).toBe('custom-affinity')
  })

  it('user sets toolChoice none when tools stay cached, then gateway rejection falls back and remembers', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response('{"error":"tool_choice none unsupported"}', { status: 400 })
      )
      .mockImplementation(async () => new Response('event: message_stop\ndata: {}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    const input = streamInput('Synthesize report.', {
      cacheRetention: 'short',
      tools: [readTool],
      toolChoice: 'none',
      thinkingEffort: 'none'
    })

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(fetch).toHaveBeenCalledTimes(3)
    const firstBody = await fetchCallRequestBody(fetch, 0)
    const secondBody = await fetchCallRequestBody(fetch, 1)
    const thirdBody = await fetchCallRequestBody(fetch, 2)

    expect(firstBody).toMatchObject({
      tool_choice: { type: 'none' },
      tools: [{ name: 'read', cache_control: { type: 'ephemeral' } }]
    })
    expect(secondBody).not.toHaveProperty('tool_choice')
    expect(secondBody).toMatchObject({
      tools: [{ name: 'read', cache_control: { type: 'ephemeral' } }]
    })
    expect(thirdBody).not.toHaveProperty('tool_choice')
    expect(thirdBody).toMatchObject({
      tools: [{ name: 'read', cache_control: { type: 'ephemeral' } }]
    })
  })

  it('user merges tool results with trailing steering text when sending Anthropic turns, then breakpoints anchor prior turns', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('event: message_stop\ndata: {}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(
      await provider.stream(
        streamInput('Unused', {
          cacheRetention: 'short',
          messages: [
            { role: 'user', parts: [{ type: 'text', text: 'Inspect files.' }] },
            {
              role: 'assistant',
              parts: [
                {
                  type: 'tool-call',
                  toolCallId: 'toolu_1',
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
                  toolCallId: 'toolu_1',
                  toolName: 'read',
                  output: 'file a',
                  isError: false
                }
              ]
            },
            {
              role: 'assistant',
              parts: [
                {
                  type: 'tool-call',
                  toolCallId: 'toolu_2',
                  toolName: 'read',
                  argumentsJson: '{"path":"b.ts"}'
                }
              ]
            },
            {
              role: 'tool',
              parts: [
                {
                  type: 'tool-result',
                  toolCallId: 'toolu_2',
                  toolName: 'read',
                  output: 'file b',
                  isError: false
                }
              ]
            },
            { role: 'user', parts: [{ type: 'text', text: 'Stay concise.' }] }
          ]
        })
      )
    )

    const body = await fetchCallRequestBody(fetch)
    expect(body).toEqual({
      model: 'claude',
      max_tokens: 8192,
      stream: true,
      thinking: { type: 'disabled' },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Inspect files.' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'read', input: { path: 'a.ts' } }]
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content: 'file a',
              is_error: false,
              cache_control: { type: 'ephemeral' }
            }
          ]
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_2', name: 'read', input: { path: 'b.ts' } }]
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_2', content: 'file b', is_error: false },
            { type: 'text', text: 'Stay concise.', cache_control: { type: 'ephemeral' } }
          ]
        }
      ]
    })
  })

  it('user degrades 1h cache ttl to ephemeral when a gateway rejects ttl, then four-breakpoint caching stays active', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"ttl":"1h"')) return new Response('', { status: 400 })
      return new Response('event: message_stop\ndata: {}\n\n')
    })
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))
    const input = streamInput('Hi', {
      cacheRetention: 'long',
      tools: [readTool],
      messages: [
        { role: 'system', parts: [{ type: 'text', text: 'System rules.' }] },
        { role: 'user', parts: [{ type: 'text', text: 'Turn 1.' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'Reply 1.' }] },
        { role: 'user', parts: [{ type: 'text', text: 'Turn 2.' }] }
      ]
    })

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(fetch).toHaveBeenCalledTimes(3)
    expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
      system: [
        { type: 'text', text: 'System rules.', cache_control: { type: 'ephemeral', ttl: '1h' } }
      ]
    })
    const secondBody = await fetchCallRequestBody(fetch, 1)
    const thirdBody = await fetchCallRequestBody(fetch, 2)
    expect(secondBody).toMatchObject({
      system: [{ type: 'text', text: 'System rules.', cache_control: { type: 'ephemeral' } }],
      tools: [{ name: 'read', cache_control: { type: 'ephemeral' } }]
    })
    expect(JSON.stringify(secondBody)).not.toContain('"ttl"')
    expect(JSON.stringify(secondBody).match(/"cache_control":/g)?.length).toBe(4)
    expect(thirdBody).toEqual(secondBody)
  })

  it('user downgrades xhigh effort to high under adaptive thinking when max is rejected, then provider stays adaptive', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"effort":"max"')) return new Response('', { status: 400 })
      return new Response('event: message_stop\ndata: {}\n\n')
    })
    const provider = createChatProvider(
      providerConfig({ modelId: 'claude-sonnet-4-6' }),
      streamDependencies(fetch)
    )
    const input = streamInput('Reason deeply.', {
      thinkingEffort: 'xhigh',
      cacheRetention: 'short'
    })

    expect(provider.provider).toBe('anthropic-compatible')
    expect(provider.modelId).toBe('claude-sonnet-4-6')
    expect(provider.getProtocolCapabilities?.().thinkingMode).toBe('adaptive')

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(provider.getProtocolCapabilities?.().thinkingMode).toBe('adaptive')
    expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'max' }
    })
    expect(await fetchCallRequestBody(fetch, 2)).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Reason deeply.', cache_control: { type: 'ephemeral' } }]
        }
      ]
    })
    expect(await fetchCallRequestBody(fetch, 3)).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' }
    })
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('user tunes Anthropic sampling stop sequences headers and extraBody when thinking is off, then temperature excludes top_p', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response('event: message_stop\ndata: {}\n\n'))
    const withTemp = createChatProvider(
      providerConfig({
        headers: { 'X-Origin': 'provider' },
        parameters: {
          temperature: 0.5,
          topP: 0.9,
          topK: 40,
          stopSequences: ['DONE'],
          customHeaders: { 'x-origin': 'model', 'X-Tag': 'v1' },
          extraBody: { metadata: { user_id: 'u1' }, model: 'wrong', stream: false }
        }
      }),
      streamDependencies(fetch)
    )
    const withTopPOnly = createChatProvider(
      providerConfig({ parameters: { topP: 0.85, topK: 32 } }),
      streamDependencies(fetch)
    )

    await collect(await withTemp.stream(streamInput('Hi', { thinkingEffort: 'none' })))
    await collect(await withTopPOnly.stream(streamInput('Hi', { thinkingEffort: 'none' })))

    const firstBody = await fetchCallRequestBody(fetch, 0)
    expect(firstBody).toMatchObject({
      model: 'claude',
      stream: true,
      temperature: 0.5,
      top_k: 40,
      stop_sequences: ['DONE'],
      metadata: { user_id: 'u1' }
    })
    expect(firstBody).not.toHaveProperty('top_p')
    expect(fetchCallHeaders(fetch, 0).get('x-origin')).toBe('model')
    expect(fetchCallHeaders(fetch, 0).get('x-tag')).toBe('v1')

    const secondBody = await fetchCallRequestBody(fetch, 1)
    expect(secondBody).toMatchObject({ top_p: 0.85, top_k: 32 })
    expect(secondBody).not.toHaveProperty('temperature')
  })

  it('user sets explicit thinkingBudget on Anthropic when maxTokens is omitted or capped, then budget stays below max_tokens', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response('event: message_stop\ndata: {}\n\n'))
    const autoMax = createChatProvider(
      providerConfig({ parameters: { thinkingBudget: 16_384 } }),
      streamDependencies(fetch)
    )
    const cappedMax = createChatProvider(
      providerConfig({ parameters: { maxTokens: 8_192, thinkingBudget: 32_768 } }),
      streamDependencies(fetch)
    )

    await collect(await autoMax.stream(streamInput('Think.', { thinkingEffort: 'high' })))
    await collect(await cappedMax.stream(streamInput('Think.', { thinkingEffort: 'high' })))

    expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
      max_tokens: 17_408,
      thinking: { type: 'enabled', budget_tokens: 16_384 }
    })
    expect(await fetchCallRequestBody(fetch, 1)).toMatchObject({
      max_tokens: 8_192,
      thinking: { type: 'enabled', budget_tokens: 7_168 }
    })
  })

  it('user downgrades none to adaptive low when mandatory-thinking gateway rejects disabled type, then suppresses sampling and caches downgrade', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"type":"disabled"')) {
        return new Response(
          JSON.stringify({
            error: { message: "thinking.type: 'disabled' is not supported for this model" }
          }),
          { status: 400 }
        )
      }
      return new Response('event: message_stop\ndata: {}\n\n')
    })
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))
    const input = streamInput('Hi', {
      thinkingEffort: 'none',
      cacheRetention: 'short',
      temperature: 0.4,
      topK: 32
    })

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(fetch).toHaveBeenCalledTimes(3)
    expect(provider.getProtocolCapabilities?.().thinkingMode).toBe('adaptive')
    expect(await fetchCallRequestBody(fetch, 0)).toMatchObject({
      thinking: { type: 'disabled' },
      temperature: 0.4,
      top_k: 32
    })
    const recovered = await fetchCallRequestBody(fetch, 1)
    expect(recovered).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } }]
        }
      ]
    })
    expect(recovered).not.toHaveProperty('temperature')
    expect(recovered).not.toHaveProperty('top_p')
    expect(recovered).not.toHaveProperty('top_k')
    expect(await fetchCallRequestBody(fetch, 2)).toEqual(recovered)
  })

  it('user falls back from adaptive low to 1024-token budget when mandatory-thinking gateway rejects disabled and adaptive, then remembers budget', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"type":"disabled"')) {
        return new Response(JSON.stringify({ error: { message: 'unsupported thinking.type' } }), {
          status: 400
        })
      }
      if (bodyText.includes('"type":"adaptive"')) {
        return new Response(
          JSON.stringify({ error: { message: "thinking.type: 'adaptive' is not supported" } }),
          { status: 400 }
        )
      }
      return new Response('event: message_stop\ndata: {}\n\n')
    })
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))
    const input = streamInput('Hi', {
      thinkingEffort: 'none',
      cacheRetention: 'short',
      temperature: 0.4
    })

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(fetch).toHaveBeenCalledTimes(4)
    expect(provider.getProtocolCapabilities?.().thinkingMode).toBe('budget')
    expect(await fetchCallRequestBody(fetch, 1)).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' }
    })
    const budgetBody = await fetchCallRequestBody(fetch, 2)
    expect(budgetBody).toMatchObject({
      thinking: { type: 'enabled', budget_tokens: 1024 },
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } }]
        }
      ]
    })
    expect(budgetBody).not.toHaveProperty('temperature')
    expect(budgetBody).not.toHaveProperty('output_config')
    expect(await fetchCallRequestBody(fetch, 3)).toEqual(budgetBody)
  })

  it('user strips thinking without probing low when non-reasoning gateway rejects disabled opaquely, then temperature survives', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"thinking"')) return new Response('', { status: 400 })
      return new Response('event: message_stop\ndata: {}\n\n')
    })
    const provider = createChatProvider(providerConfig(), streamDependencies(fetch))

    await collect(
      await provider.stream(streamInput('Hi', { thinkingEffort: 'none', temperature: 0.6 }))
    )

    expect(fetch).toHaveBeenCalledTimes(2)
    const retried = await fetchCallRequestBody(fetch, 1)
    expect(retried).not.toHaveProperty('thinking')
    expect(retried).toMatchObject({ temperature: 0.6 })
  })
})
