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

type ProviderConfiguration = Extract<ChatProviderConfiguration, { provider: 'openai-responses' }>

function providerConfig(overrides: Partial<ProviderConfiguration> = {}): ChatProviderConfiguration {
  return {
    provider: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'gpt-5.2',
    ...overrides
  }
}

function streamInput(
  text = 'Continue.',
  overrides: Partial<ChatProviderStreamInput> = {}
): ChatProviderStreamInput {
  return {
    messages: [{ role: 'user', parts: [{ type: 'text', text }] }],
    thinkingEffort: 'none',
    signal: new AbortController().signal,
    ...overrides
  }
}

function sseResponse(events: string): Response {
  return new Response(events, { headers: { 'content-type': 'text/event-stream' } })
}

describe('OpenAI Responses provider', () => {
  it('user gets a continuation ID when streaming completes, then the finish carries it', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        sseResponse('event: response.completed\ndata: {"response":{"id":"resp_next"}}\n\n')
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    const parts = await collectProtocol(
      await provider.stream(streamInput('Continue.', { thinkingEffort: 'high' }))
    )

    expect(parts).toContainEqual({
      type: 'provider-finish',
      reason: 'stop',
      continuation: { provider: 'openai-responses', responseId: 'resp_next' }
    })
  })

  it('user gets a replayed response continued when its ID is present, then it resumes', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(sseResponse('event: response.completed\ndata: {}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    await collect(
      await provider.stream(
        streamInput('Continue.', {
          thinkingEffort: 'high',
          messages: [
            {
              role: 'assistant',
              parts: [{ type: 'text', text: 'Partial answer.' }],
              replay: { provider: 'openai-responses', responseId: 'resp_previous' }
            },
            { role: 'user', parts: [{ type: 'text', text: 'Continue.' }] }
          ]
        })
      )
    )

    expect(await fetchCallRequestBody(fetchMock)).toMatchObject({
      previous_response_id: 'resp_previous',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] }]
    })
  })

  it('user changes skills when continuing a response, then the latest instructions apply', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        sseResponse('event: response.completed\ndata: {"response":{"id":"resp_previous"}}\n\n')
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))
    const userMessage = {
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'Read the file.' }]
    }

    await collect(
      await provider.stream(
        streamInput('Read the file.', {
          messages: [
            {
              role: 'system',
              parts: [
                { type: 'text', text: 'Follow workspace rules.' },
                { type: 'text', text: 'Available skills: read.' }
              ]
            },
            userMessage
          ]
        })
      )
    )
    await collect(
      await provider.stream(
        streamInput('Continue.', {
          messages: [
            { role: 'system', parts: [{ type: 'text', text: 'Follow workspace rules.' }] },
            { role: 'system', parts: [{ type: 'text', text: 'Available skills: read, edit.' }] },
            userMessage,
            {
              role: 'assistant',
              replay: { provider: 'openai-responses', responseId: 'resp_previous' },
              parts: [
                { type: 'reasoning', text: 'Inspect the file first.' },
                { type: 'text', text: 'Reading.' },
                {
                  type: 'tool-call',
                  toolCallId: 'call_read',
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
                  toolCallId: 'call_read',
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

    expect(await fetchCallRequestBody(fetchMock, 0)).toEqual({
      model: 'gpt-5.2',
      stream: true,
      instructions: 'Follow workspace rules.\n\nAvailable skills: read.',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Read the file.' }] }],
      reasoning: { effort: 'none', summary: 'auto' }
    })
    expect(await fetchCallRequestBody(fetchMock, 1)).toEqual({
      model: 'gpt-5.2',
      stream: true,
      instructions: 'Follow workspace rules.\n\nAvailable skills: read, edit.',
      previous_response_id: 'resp_previous',
      input: [{ type: 'function_call_output', call_id: 'call_read', output: 'export {}' }],
      reasoning: { effort: 'none', summary: 'auto' }
    })
  })

  it.each([
    {
      variant: 'full response details',
      response: {
        id: 'resp_123',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        usage: {
          input_tokens: 12,
          output_tokens: 34,
          output_tokens_details: { reasoning_tokens: 21 },
          total_tokens: 46
        }
      },
      finish: {
        type: 'provider-finish',
        reason: 'length',
        continuation: { provider: 'openai-responses', responseId: 'resp_123' },
        usage: { inputTokens: 12, outputTokens: 34, reasoningTokens: 21, totalTokens: 46 }
      }
    },
    {
      variant: 'no response id, status, or usage',
      response: { incomplete_details: { reason: 'max_output_tokens' } },
      finish: { type: 'provider-finish', reason: 'length' }
    }
  ])(
    'user sees a length finish when tokens run out with $variant, then the native completion survives',
    async ({ response, finish }) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          sseResponse(`event: response.incomplete\ndata: ${JSON.stringify({ response })}\n\n`)
        )
      const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

      const parts = await collectProtocol(
        await provider.stream(streamInput('Continue.', { thinkingEffort: 'high' }))
      )

      expect(parts).toContainEqual(finish)
    }
  )

  it('user gets assistant text as output_text without leaking plain reasoning when replaying, then user text stays input_text', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(sseResponse('event: response.completed\ndata: {}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    await collect(
      await provider.stream(
        streamInput('Continue.', {
          messages: [
            {
              role: 'assistant',
              parts: [
                { type: 'reasoning', text: 'Inspect.' },
                { type: 'text', text: 'Done.' }
              ]
            },
            { role: 'user', parts: [{ type: 'text', text: 'Continue.' }] }
          ]
        })
      )
    )

    expect(await fetchCallRequestBody(fetchMock)).toMatchObject({
      input: [
        {
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Done.' }]
        },
        { role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] }
      ]
    })
  })

  it('user sees tool calls assembled by index when several stream, then each completes', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        sseResponse(
          'event: response.output_item.added\ndata: {"output_index":0,"item":{"type":"function_call","call_id":"call_1","name":"read","arguments":""}}\n\nevent: response.function_call_arguments.delta\ndata: {"output_index":0,"delta":"{\\"path\\":\\"a.ts\\"}"}\n\nevent: response.output_item.added\ndata: {"output_index":1,"item":{"type":"function_call","call_id":"call_2","name":"read","arguments":""}}\n\nevent: response.function_call_arguments.delta\ndata: {"output_index":1,"delta":"{\\"path\\":\\"b.ts\\"}"}\n\nevent: response.output_item.done\ndata: {"output_index":0,"item":{"type":"function_call","call_id":"call_1","name":"read","arguments":"{\\"path\\":\\"a.ts\\"}"}}\n\nevent: response.output_item.done\ndata: {"output_index":1,"item":{"type":"function_call","call_id":"call_2","name":"read","arguments":"{\\"path\\":\\"b.ts\\"}"}}\n\nevent: response.completed\ndata: {}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    const chunks = await collect(
      await provider.stream(streamInput('Read files.', { tools: [readTool] }))
    )

    expect(await fetchCallRequestBody(fetchMock)).toMatchObject({
      tools: [{ type: 'function', name: 'read' }]
    })
    expect(chunks).toEqual([
      { type: 'tool-input-start', toolCallId: 'call_1', toolName: 'read' },
      {
        type: 'tool-input-delta',
        toolCallId: 'call_1',
        inputTextDelta: '{"path":"a.ts"}'
      },
      { type: 'tool-input-start', toolCallId: 'call_2', toolName: 'read' },
      {
        type: 'tool-input-delta',
        toolCallId: 'call_2',
        inputTextDelta: '{"path":"b.ts"}'
      },
      {
        type: 'tool-input-available',
        toolCallId: 'call_1',
        toolName: 'read',
        input: { path: 'a.ts' }
      },
      {
        type: 'tool-input-available',
        toolCallId: 'call_2',
        toolName: 'read',
        input: { path: 'b.ts' }
      }
    ])
  })

  it('user gets calls and outputs replayed when history is resent, then IDs survive', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(sseResponse('event: response.completed\ndata: {}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    await collect(
      await provider.stream(
        streamInput('Continue.', {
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

    expect(await fetchCallRequestBody(fetchMock)).toMatchObject({
      input: [
        {
          role: 'assistant',
          content: [{ type: 'output_text', text: 'I will read it.' }]
        },
        {
          type: 'function_call',
          call_id: 'call_1',
          name: 'read',
          arguments: '{"path":"a.ts"}'
        },
        { type: 'function_call_output', call_id: 'call_1', output: 'export {}' }
      ]
    })
  })

  it('user sees a tool input error when arguments are malformed, then raw input stays', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        sseResponse(
          'event: response.output_item.added\ndata: {"output_index":0,"item":{"type":"function_call","call_id":"call_1","name":"read","arguments":""}}\n\nevent: response.function_call_arguments.delta\ndata: {"output_index":0,"delta":"{"}\n\nevent: response.output_item.done\ndata: {"output_index":0,"item":{"type":"function_call","call_id":"call_1","name":"read","arguments":"{"}}\n\nevent: response.completed\ndata: {}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    await expect(collect(await provider.stream(streamInput('Read.')))).resolves.toContainEqual({
      type: 'tool-input-error',
      toolCallId: 'call_1',
      toolName: 'read',
      input: '{',
      errorText: 'The OpenAI provider returned invalid tool arguments.'
    })
  })

  it('user sees an unknown finish when a response lacks details, then streaming ends', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(sseResponse('event: response.incomplete\ndata: {}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    await expect(
      collectProtocol(await provider.stream(streamInput('Continue.')))
    ).resolves.toContainEqual({ type: 'provider-finish', reason: 'unknown' })
  })

  it('user sees Responses on a versioned root when streaming starts, then it stays', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(sseResponse('event: response.completed\ndata: {}\n\n'))
    const provider = createChatProvider(
      providerConfig({ baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: 'key' }),
      streamDependencies(fetchMock, () => 'part-1')
    )

    await collect(await provider.stream(streamInput('Hi', { thinkingEffort: 'medium' })))

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://ark.cn-beijing.volces.com/api/v3/responses')
  })

  it('user sees reasoning summaries stream beside text when sent, then text follows', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        sseResponse(
          'event: response.reasoning_summary_text.delta\ndata: {"delta":"Inspect the request."}\n\nevent: response.output_text.delta\ndata: {"delta":"Done."}\n\nevent: response.completed\ndata: {}\n\n'
        )
      )
    const provider = createChatProvider(
      providerConfig({ apiKey: 'key' }),
      streamDependencies(fetchMock, () => 'part-1')
    )

    const chunks = await collect(
      await provider.stream(streamInput('Hello', { thinkingEffort: 'high' }))
    )

    expect(await fetchCallRequestBody(fetchMock)).toMatchObject({
      reasoning: { effort: 'high', summary: 'auto' }
    })
    expect(chunks).toEqual([
      { type: 'reasoning-start', id: 'part-1' },
      { type: 'reasoning-delta', id: 'part-1', delta: 'Inspect the request.' },
      { type: 'reasoning-end', id: 'part-1' },
      { type: 'text-start', id: 'part-1' },
      { type: 'text-delta', id: 'part-1', delta: 'Done.' },
      { type: 'text-end', id: 'part-1' }
    ])
  })

  it('user gets a documented request when the model is known, then the contract holds', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        sseResponse(
          'event: response.output_text.delta\ndata: {"delta":"Hello"}\n\nevent: response.completed\ndata: {}\n\n'
        )
      )
    const provider = createChatProvider(
      providerConfig({ apiKey: 'key' }),
      streamDependencies(fetchMock, () => 'part-1')
    )

    const chunks = await collect(
      await provider.stream(streamInput('Hello', { thinkingEffort: 'xhigh' }))
    )

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.openai.com/v1/responses',
      expect.objectContaining({ method: 'POST' })
    )
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
      'Bearer key'
    )
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('content-type')).toBe(
      'application/json'
    )
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({
        model: 'gpt-5.2',
        stream: true,
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }],
        include: ['reasoning.encrypted_content'],
        reasoning: { effort: 'xhigh', summary: 'auto' }
      })
    )
    expect(chunks).toEqual([
      { type: 'text-start', id: 'part-1' },
      { type: 'text-delta', id: 'part-1', delta: 'Hello' },
      { type: 'text-end', id: 'part-1' }
    ])
  })

  it('user gets an optimistic effort when the model is unknown, then it is sent', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(sseResponse('event: response.completed\ndata: {}\n\n'))
    const provider = createChatProvider(
      providerConfig({ baseUrl: 'https://api.openai.com', apiKey: 'key', modelId: 'gpt-5.1' }),
      streamDependencies(fetchMock, () => 'part-1')
    )

    await collect(await provider.stream(streamInput('Hello', { thinkingEffort: 'xhigh' })))

    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({
        model: 'gpt-5.1',
        stream: true,
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }],
        include: ['reasoning.encrypted_content'],
        reasoning: { effort: 'xhigh', summary: 'auto' }
      })
    )
  })

  it('user gets a retry without reasoning when rejected, then the fallback is kept', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"reasoning"')) return new Response('', { status: 400 })
      return new Response('event: response.completed\ndata: {}\n\n')
    })
    const provider = createChatProvider(
      providerConfig({ apiKey: 'key', modelId: 'model' }),
      streamDependencies(fetchMock, () => 'part-1')
    )
    const input = streamInput('Hello', { thinkingEffort: 'high' })

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(await fetchCallRequestBody(fetchMock, 0)).toMatchObject({
      reasoning: { effort: 'high' },
      include: ['reasoning.encrypted_content']
    })
    expect(await fetchCallRequestBody(fetchMock, 2)).not.toHaveProperty('reasoning')
    expect(await fetchCallRequestBody(fetchMock, 3)).not.toHaveProperty('reasoning')
  })

  it('user keeps streaming when response usage is null, then the finish carries the ID', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        sseResponse(
          'event: response.created\ndata: {"response":{"id":"resp_now","status":"in_progress","usage":null}}\n\nevent: response.completed\ndata: {"response":{"id":"resp_now"}}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    await expect(collectProtocol(await provider.stream(streamInput()))).resolves.toContainEqual({
      type: 'provider-finish',
      reason: 'stop',
      continuation: { provider: 'openai-responses', responseId: 'resp_now' }
    })
  })

  it('user receives an error string when reading, then gets a safe failure', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(sseResponse('event: error\ndata: {"error":"boom"}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    await expect(collect(await provider.stream(streamInput()))).rejects.toMatchObject({
      kind: 'provider'
    })
  })

  it('user gets the failing field in the error when an event is malformed, then it can be diagnosed', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(sseResponse('event: response.output_text.delta\ndata: {"delta":123}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    await expect(collect(await provider.stream(streamInput()))).rejects.toThrow('at delta')
  })

  it('user sees tool-calls finish and cached token split when function calls complete, then usage separates cache', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        sseResponse(
          'event: response.output_item.done\ndata: {"output_index":0,"item":{"type":"function_call","call_id":"call_1","name":"read","arguments":"{\\"path\\":\\"a.ts\\"}"}}\n\nevent: response.completed\ndata: {"response":{"id":"resp_tc","usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":40},"output_tokens":20,"output_tokens_details":{"reasoning_tokens":5},"total_tokens":120}}}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    const parts = await collectProtocol(
      await provider.stream(streamInput('Read a.ts', { tools: [readTool] }))
    )

    expect(parts.at(-1)).toEqual({
      type: 'provider-finish',
      reason: 'tool-calls',
      continuation: { provider: 'openai-responses', responseId: 'resp_tc' },
      usage: {
        inputTokens: 60,
        cachedInputTokens: 40,
        outputTokens: 20,
        reasoningTokens: 5,
        totalTokens: 120
      }
    })
  })

  it('user gets prompt cache key, retention, maxTokens, and temperature when configured, then gateway rejection drops cache fields', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (
        bodyText.includes('"prompt_cache_key"') ||
        bodyText.includes('"prompt_cache_retention"')
      ) {
        return new Response('', { status: 400 })
      }
      return sseResponse('event: response.completed\ndata: {}\n\n')
    })
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))
    const longSession = 's'.repeat(80)

    await collect(
      await provider.stream(
        streamInput('Hello', {
          sessionId: longSession,
          cacheRetention: 'long',
          maxTokens: 1024,
          temperature: 0.4
        })
      )
    )

    expect(fetchMock).toHaveBeenCalledTimes(4)
    const initialBody = await fetchCallRequestBody(fetchMock, 0)
    expect(initialBody).toMatchObject({
      max_output_tokens: 1024,
      temperature: 0.4,
      prompt_cache_key: expect.stringMatching(/^s{55}_[0-9a-f]{8}$/),
      prompt_cache_retention: '24h'
    })
    const retriedBody = await fetchCallRequestBody(fetchMock, 3)
    expect(retriedBody).toMatchObject({
      max_output_tokens: 1024,
      temperature: 0.4
    })
    expect(retriedBody).not.toHaveProperty('prompt_cache_key')
    expect(retriedBody).not.toHaveProperty('prompt_cache_retention')
    const firstHeader = new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('x-session-id')
    const lastHeader = new Headers(fetchMock.mock.calls[3]?.[1]?.headers).get('x-session-id')
    expect(firstHeader).toMatch(/^s{55}_[0-9a-f]{8}$/)
    expect(firstHeader?.length).toBe(64)
    expect(lastHeader).toBe(firstHeader)
  })

  it('user omits prompt cache key when cacheRetention is none, then request stays uncached', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(sseResponse('event: response.completed\ndata: {}\n\n'))
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    await collect(
      await provider.stream(
        streamInput('Hello', {
          sessionId: 'session-1',
          cacheRetention: 'none'
        })
      )
    )

    const body = await fetchCallRequestBody(fetchMock)
    expect(body).not.toHaveProperty('prompt_cache_key')
    expect(body).not.toHaveProperty('prompt_cache_retention')
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('x-session-id')).toBeNull()
  })

  it('user keeps custom X-Session-Id header on Responses requests when configured, then sessionId does not overwrite it', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(sseResponse('event: response.completed\ndata: {}\n\n'))
    const provider = createChatProvider(
      providerConfig({ headers: { 'X-Session-Id': 'pinned-session' } }),
      streamDependencies(fetchMock)
    )

    await collect(
      await provider.stream(
        streamInput('Hello', {
          sessionId: 'generated-session',
          cacheRetention: 'short'
        })
      )
    )

    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('x-session-id')).toBe(
      'pinned-session'
    )
    expect(await fetchCallRequestBody(fetchMock)).toMatchObject({
      prompt_cache_key: 'generated-session'
    })
  })

  it('user gets encrypted reasoning streamed and replayed statelessly when thinking is enabled, then disabled thinking omits it', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sseResponse(
          'event: response.reasoning_summary_text.delta\ndata: {"delta":"Check file."}\n\nevent: response.output_item.done\ndata: {"output_index":0,"item":{"type":"reasoning","id":"rs_1","encrypted_content":"enc_abc","summary":[{"type":"summary_text","text":"Check file."}]}}\n\nevent: response.output_text.delta\ndata: {"delta":"Ready."}\n\nevent: response.completed\ndata: {}\n\n'
        )
      )
      .mockResolvedValueOnce(
        sseResponse(
          'event: response.output_item.done\ndata: {"output_index":0,"item":{"type":"reasoning","id":"rs_2","encrypted_content":"enc_only"}}\n\nevent: response.completed\ndata: {}\n\n'
        )
      )
    const provider = createChatProvider(
      providerConfig(),
      streamDependencies(fetchMock, () => 'part-1')
    )
    const encryptedHistory = [
      {
        role: 'assistant' as const,
        parts: [
          {
            type: 'reasoning' as const,
            text: 'Check file.',
            providerMetadata: {
              openai: {
                itemId: 'rs_1',
                reasoningEncryptedContent: 'enc_abc',
                summary: [{ type: 'summary_text', text: 'Check file.' }]
              }
            }
          },
          { type: 'text' as const, text: 'Ready.' }
        ]
      },
      { role: 'user' as const, parts: [{ type: 'text' as const, text: 'Next.' }] }
    ]

    const firstChunks = await collect(
      await provider.stream(
        streamInput('Next.', { thinkingEffort: 'high', messages: encryptedHistory })
      )
    )
    const secondChunks = await collect(
      await provider.stream(
        streamInput('Next.', { thinkingEffort: 'none', messages: encryptedHistory })
      )
    )

    expect(await fetchCallRequestBody(fetchMock, 0)).toMatchObject({
      input: [
        {
          type: 'reasoning',
          id: 'rs_1',
          encrypted_content: 'enc_abc',
          summary: [{ type: 'summary_text', text: 'Check file.' }]
        },
        { role: 'assistant', content: [{ type: 'output_text', text: 'Ready.' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Next.' }] }
      ]
    })
    expect(await fetchCallRequestBody(fetchMock, 1)).toMatchObject({
      input: [
        { role: 'assistant', content: [{ type: 'output_text', text: 'Ready.' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Next.' }] }
      ]
    })
    expect(firstChunks).toContainEqual({
      type: 'reasoning-end',
      id: 'part-1',
      providerMetadata: {
        openai: {
          itemId: 'rs_1',
          reasoningEncryptedContent: 'enc_abc',
          summary: [{ type: 'summary_text', text: 'Check file.' }]
        }
      }
    })
    expect(secondChunks).toEqual([
      {
        type: 'reasoning-start',
        id: 'part-1',
        providerMetadata: { openai: { itemId: 'rs_2', reasoningEncryptedContent: 'enc_only' } }
      },
      {
        type: 'reasoning-end',
        id: 'part-1',
        providerMetadata: { openai: { itemId: 'rs_2', reasoningEncryptedContent: 'enc_only' } }
      }
    ])
  })

  it('user switches models when a tool call is open, then Responses replays a valid pair', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(sseResponse('event: response.completed\ndata: {}\n\n'))
    const provider = createChatProvider(
      providerConfig({ modelId: 'gpt-5.2' }),
      streamDependencies(fetchMock)
    )

    await collect(
      await provider.stream(
        streamInput('Retry', {
          messages: [
            {
              role: 'assistant',
              provider: 'openai-responses',
              modelId: 'gpt-4.1',
              replay: { provider: 'openai-responses', responseId: 'resp_old_model' },
              parts: [
                {
                  type: 'tool-call',
                  toolCallId: `call:${'r'.repeat(80)}`,
                  toolName: 'read',
                  argumentsJson: '{}'
                }
              ]
            },
            { role: 'user', parts: [{ type: 'text', text: 'Retry' }] }
          ]
        })
      )
    )

    const body = await fetchCallRequestBody(fetchMock)
    expect(body).not.toHaveProperty('previous_response_id')
    // Responses permits 64 characters and preserves punctuation in replayed IDs.
    const replayedId = JSON.stringify(body).match(/"call_id":"([^"]+)"/)?.[1]
    expect(replayedId).toHaveLength(64)
    expect(replayedId).toMatch(/^call:/)
    expect(body).toMatchObject({
      input: [
        { type: 'function_call', call_id: replayedId, name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: replayedId, output: 'No result provided.' },
        { role: 'user', content: [{ type: 'input_text', text: 'Retry' }] }
      ]
    })
  })

  it('user receives multiple encrypted reasoning items when text intervenes, then every item keeps its metadata', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        sseResponse(
          'event: response.reasoning_summary_text.delta\ndata: {"output_index":0,"delta":"First thought."}\n\nevent: response.output_item.done\ndata: {"output_index":0,"item":{"type":"reasoning","id":"rs_1","encrypted_content":"enc_1","summary":[{"type":"summary_text","text":"First thought."}]}}\n\nevent: response.output_text.delta\ndata: {"output_index":1,"delta":"Middle."}\n\nevent: response.output_item.done\ndata: {"output_index":2,"item":{"type":"reasoning","id":"rs_2","encrypted_content":"enc_2"}}\n\nevent: response.reasoning_summary_text.delta\ndata: {"output_index":3,"delta":"Third thought."}\n\nevent: response.output_item.done\ndata: {"output_index":3,"item":{"type":"reasoning","id":"rs_3","encrypted_content":"enc_3","summary":[{"type":"summary_text","text":"Third thought."}]}}\n\nevent: response.output_text.delta\ndata: {"output_index":4,"delta":"Done."}\n\nevent: response.completed\ndata: {}\n\n'
        )
      )
    let nextId = 0
    const provider = createChatProvider(
      providerConfig(),
      streamDependencies(fetchMock, () => `part-${++nextId}`)
    )

    const chunks = await collect(
      await provider.stream(streamInput('Think twice.', { thinkingEffort: 'high' }))
    )

    expect(chunks).toEqual([
      { type: 'reasoning-start', id: 'part-1' },
      { type: 'reasoning-delta', id: 'part-1', delta: 'First thought.' },
      {
        type: 'reasoning-end',
        id: 'part-1',
        providerMetadata: {
          openai: {
            itemId: 'rs_1',
            reasoningEncryptedContent: 'enc_1',
            summary: [{ type: 'summary_text', text: 'First thought.' }]
          }
        }
      },
      { type: 'text-start', id: 'part-2' },
      { type: 'text-delta', id: 'part-2', delta: 'Middle.' },
      { type: 'text-end', id: 'part-2' },
      {
        type: 'reasoning-start',
        id: 'part-3',
        providerMetadata: { openai: { itemId: 'rs_2', reasoningEncryptedContent: 'enc_2' } }
      },
      {
        type: 'reasoning-end',
        id: 'part-3',
        providerMetadata: { openai: { itemId: 'rs_2', reasoningEncryptedContent: 'enc_2' } }
      },
      { type: 'reasoning-start', id: 'part-4' },
      { type: 'reasoning-delta', id: 'part-4', delta: 'Third thought.' },
      {
        type: 'reasoning-end',
        id: 'part-4',
        providerMetadata: {
          openai: {
            itemId: 'rs_3',
            reasoningEncryptedContent: 'enc_3',
            summary: [{ type: 'summary_text', text: 'Third thought.' }]
          }
        }
      },
      { type: 'text-start', id: 'part-5' },
      { type: 'text-delta', id: 'part-5', delta: 'Done.' },
      { type: 'text-end', id: 'part-5' }
    ])
  })

  it.each(['default', 'auto'] as const)(
    'user replays encrypted reasoning statelessly when thinkingEffort is %s, then items stay in input',
    async (thinkingEffort) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(sseResponse('event: response.completed\ndata: {}\n\n'))
      const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

      await collect(
        await provider.stream(
          streamInput('Continue.', {
            thinkingEffort,
            messages: [
              {
                role: 'assistant',
                parts: [
                  {
                    type: 'reasoning',
                    text: 'Inspect state.',
                    providerMetadata: {
                      openai: {
                        itemId: 'rs_1',
                        reasoningEncryptedContent: 'enc_state',
                        summary: [{ type: 'summary_text', text: 'Inspect state.' }]
                      }
                    }
                  },
                  { type: 'text', text: 'Ready.' }
                ]
              },
              { role: 'user', parts: [{ type: 'text', text: 'Continue.' }] }
            ]
          })
        )
      )

      const body = await fetchCallRequestBody(fetchMock)
      expect(body).not.toHaveProperty('reasoning')
      expect(body).toMatchObject({
        include: ['reasoning.encrypted_content'],
        input: [
          {
            type: 'reasoning',
            id: 'rs_1',
            encrypted_content: 'enc_state',
            summary: [{ type: 'summary_text', text: 'Inspect state.' }]
          },
          { role: 'assistant', content: [{ type: 'output_text', text: 'Ready.' }] },
          { role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] }
        ]
      })
    }
  )

  it('user sets toolChoice none on Responses when tools stay cached, then gateway rejection strips only tool_choice', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"tool_choice":"none"')) return new Response('', { status: 400 })
      return sseResponse('event: response.completed\ndata: {}\n\n')
    })
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))
    const input = streamInput('Summarize.', {
      tools: [readTool],
      toolChoice: 'none',
      sessionId: 'sess-tools',
      cacheRetention: 'long'
    })

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(await fetchCallRequestBody(fetchMock, 0)).toMatchObject({
      tool_choice: 'none',
      prompt_cache_key: 'sess-tools',
      prompt_cache_retention: '24h'
    })
    const retried = await fetchCallRequestBody(fetchMock, 1)
    expect(retried).not.toHaveProperty('tool_choice')
    expect(retried).toMatchObject({
      tools: [{ type: 'function', name: 'read' }],
      prompt_cache_key: 'sess-tools',
      prompt_cache_retention: '24h'
    })
    expect(await fetchCallRequestBody(fetchMock, 2)).not.toHaveProperty('tool_choice')
  })

  it('user degrades prompt_cache_retention when a gateway rejects 24h retention, then prompt_cache_key survives', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"prompt_cache_retention"')) return new Response('', { status: 400 })
      return sseResponse('event: response.completed\ndata: {}\n\n')
    })
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))
    const input = streamInput('Hello.', {
      sessionId: 'sess-retain',
      cacheRetention: 'long'
    })

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(await fetchCallRequestBody(fetchMock, 0)).toMatchObject({
      prompt_cache_key: 'sess-retain',
      prompt_cache_retention: '24h'
    })
    const retried = await fetchCallRequestBody(fetchMock, 1)
    expect(retried).toMatchObject({ prompt_cache_key: 'sess-retain' })
    expect(retried).not.toHaveProperty('prompt_cache_retention')
    expect(await fetchCallRequestBody(fetchMock, 2)).toEqual(retried)
  })

  it('user negotiates encrypted reasoning include when stateless thinking is active, then rejection strips only include', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const bodyText = await requestInitText(init)
      if (bodyText.includes('"include"')) return new Response('', { status: 400 })
      return sseResponse('event: response.completed\ndata: {}\n\n')
    })
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))
    const input = streamInput('Think.', {
      thinkingEffort: 'high',
      sessionId: 'sess-enc',
      cacheRetention: 'short'
    })

    await collect(await provider.stream(input))
    await collect(await provider.stream(input))

    expect(await fetchCallRequestBody(fetchMock, 0)).toMatchObject({
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: 'sess-enc',
      reasoning: { effort: 'high', summary: 'auto' }
    })
    const succeeded = await fetchCallRequestBody(fetchMock, 2)
    expect(succeeded).not.toHaveProperty('include')
    expect(succeeded).toMatchObject({
      prompt_cache_key: 'sess-enc',
      reasoning: { effort: 'high', summary: 'auto' }
    })
    expect(await fetchCallRequestBody(fetchMock, 3)).toEqual(succeeded)
  })

  it('user omits temperature when Responses reasoning is enabled, then disabled reasoning keeps temperature', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => sseResponse('event: response.completed\ndata: {}\n\n'))
    const provider = createChatProvider(
      providerConfig({ modelId: 'gpt-5.2' }),
      streamDependencies(fetchMock)
    )

    expect(provider.provider).toBe('openai-responses')
    expect(provider.modelId).toBe('gpt-5.2')

    await collect(
      await provider.stream(streamInput('Think.', { thinkingEffort: 'high', temperature: 0.6 }))
    )
    await collect(
      await provider.stream(streamInput('Plain.', { thinkingEffort: 'none', temperature: 0.6 }))
    )

    expect(await fetchCallRequestBody(fetchMock, 0)).not.toHaveProperty('temperature')
    expect(await fetchCallRequestBody(fetchMock, 1)).toMatchObject({ temperature: 0.6 })
  })

  it('user drops continuation on response.incomplete when a tool call is abandoned, then next turn avoids dangling call chains', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        sseResponse(
          'event: response.output_item.done\ndata: {"output_index":0,"item":{"type":"function_call","call_id":"call_done","name":"read","arguments":"{\\"path\\":\\"a.ts\\"}"}}\n\nevent: response.output_item.added\ndata: {"output_index":1,"item":{"type":"function_call","call_id":"call_cut","name":"read","arguments":""}}\n\nevent: response.function_call_arguments.delta\ndata: {"output_index":1,"delta":"{\\"path\\":"}\n\nevent: response.incomplete\ndata: {"response":{"id":"resp_broken","incomplete_details":{"reason":"max_output_tokens"},"usage":{"output_tokens":80}}}\n\n'
        )
      )
    const provider = createChatProvider(providerConfig(), streamDependencies(fetchMock))

    const parts = await collectProtocol(
      await provider.stream(streamInput('Read files.', { tools: [readTool] }))
    )

    expect(parts.at(-1)).toEqual({
      type: 'provider-finish',
      reason: 'length',
      usage: { outputTokens: 80 }
    })
    expect(parts.at(-1)).not.toHaveProperty('continuation')
  })
})
