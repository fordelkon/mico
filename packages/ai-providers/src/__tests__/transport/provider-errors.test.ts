import { describe, expect, it, vi } from 'vitest'

import { type ChatProviderConfiguration, createChatProvider, type JsonValue } from '../../index'
import { inspectParameterRejection } from '../../negotiation/rejection-hints'
import { providerApiError } from '../../transport/http-errors'
import { collectProtocol, streamDependencies } from '../test-helpers'

const providers = [
  'openai-compatible',
  'openai-responses',
  'anthropic-compatible',
  'ollama'
] as const

function providerWithResponse(provider: ChatProviderConfiguration['provider'], response: Response) {
  return createChatProvider(
    { provider, baseUrl: 'https://provider.test', modelId: 'model' },
    streamDependencies(vi.fn<typeof fetch>().mockResolvedValue(response))
  )
}

async function consume(provider: ReturnType<typeof createChatProvider>) {
  return collectProtocol(
    await provider.stream({
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
  )
}

function sse(event: string, data: JsonValue) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

const partialStreams = {
  'openai-compatible': sse('message', { choices: [{ delta: { content: 'partial' } }] }),
  'openai-responses': sse('response.output_text.delta', { delta: 'partial' }),
  'anthropic-compatible': sse('content_block_delta', {
    delta: { type: 'text_delta', text: 'partial' }
  }),
  ollama: `${JSON.stringify({ message: { content: 'partial' }, done: false })}\n`
}

const nativeEndings = {
  'openai-compatible': sse('message', { choices: [{ delta: {}, finish_reason: 'stop' }] }),
  'openai-responses': sse('response.completed', { response: { status: 'completed' } }),
  'anthropic-compatible': sse('message_stop', {}),
  ollama: `${JSON.stringify({ done: true })}\n`
}

describe('public provider failures', () => {
  it.each(providers)(
    'user hits %s rate limits when sending, then receives retry timing safely',
    async (provider) => {
      const response = new Response(
        JSON.stringify({ error: { message: 'secret prompt', code: 'rate_limit_exceeded' } }),
        {
          status: 429,
          headers: { 'retry-after': '3' }
        }
      )
      const result = consume(providerWithResponse(provider, response))
      await expect(result).rejects.toMatchObject({
        name: 'ProviderError',
        kind: 'rate_limit',
        status: 429,
        retryAfterMs: 3000
      })
      await expect(result).rejects.not.toThrow('secret prompt')
    }
  )

  it.each(providers)(
    'user loses %s stream before completion when reading, then receives an incomplete error',
    async (provider) => {
      await expect(
        consume(providerWithResponse(provider, new Response(partialStreams[provider])))
      ).rejects.toMatchObject({ name: 'ProviderError', kind: 'incomplete_stream' })
    }
  )

  it.each(providers)(
    'user reaches %s native completion when reading, then receives a successful finish',
    async (provider) => {
      const parts = await consume(
        providerWithResponse(
          provider,
          new Response(partialStreams[provider] + nativeEndings[provider])
        )
      )
      expect(parts.at(-1)).toEqual({ type: 'provider-finish', reason: 'stop' })
    }
  )

  it.each([
    {
      status: 400,
      error: { code: 'context_length_exceeded', message: 'private prompt' },
      kind: 'context_overflow'
    },
    { status: 413, error: { message: 'Payload too large' }, kind: 'http' },
    { status: 400, error: { message: 'Invalid model' }, kind: 'http' },
    {
      status: 400,
      error: {
        type: 'invalid_request_error',
        message: 'prompt is too long: 123 tokens > 100 maximum'
      },
      kind: 'context_overflow'
    },
    {
      status: 413,
      error: { type: 'request_too_large', message: 'Request exceeds the maximum size' },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: {
        message:
          "This model's maximum context length is 128000 tokens. However, your messages resulted in 150000 tokens."
      },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: { message: 'Your input exceeds the context window of this model.' },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: {
        code: 400,
        message: 'The input token count (1196265) exceeds the maximum number of tokens allowed.'
      },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: { message: 'ValidationException: Input is too long for requested model.' },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: { message: 'Please reduce the length of the messages or completion.' },
      kind: 'context_overflow'
    },
    {
      status: 413,
      error: { message: 'Request too large for model llama-3.3-70b' },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: { message: 'Prompt contains too many tokens for this model.' },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: { message: 'request (50000 tokens) exceeds the available context size (8192 tokens)' },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: { message: 'Prompt exceeds n_ctx (4096)' },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: { message: 'Context size has been exceeded for this session.' },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: { message: 'Context length exceeded.' },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: { message: 'Prompt token count (150000) exceeds model limit.' },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: { message: 'input length and max_tokens exceed context limit: 205000 > 200000' },
      kind: 'context_overflow'
    },
    {
      status: 400,
      error: 'request exceeds the available context size',
      kind: 'context_overflow'
    },
    { status: 500, error: { message: 'maximum context length exceeded' }, kind: 'http' }
  ])(
    'user receives $status when sending rejected input, then gets $kind classification',
    async ({ status, error, kind }) => {
      await expect(
        consume(
          providerWithResponse(
            'openai-compatible',
            new Response(JSON.stringify({ error }), { status })
          )
        )
      ).rejects.toMatchObject({ kind, status })
    }
  )

  it.each([
    {
      label: 'Bedrock throttling',
      body: { message: 'ThrottlingException: Too many tokens' }
    },
    {
      label: 'tokens per minute limit',
      body: {
        error: {
          message: 'Request too large for gpt-4o on tokens per minute (TPM): limit 30000'
        }
      }
    },
    {
      label: 'rate limit with token wording',
      body: {
        error: {
          code: 'too_many_tokens',
          message: 'Rate limit exceeded: too many tokens, please wait before trying again.'
        }
      }
    }
  ])(
    'user hits $label on HTTP 400 when sending, then it is not misclassified as context overflow',
    async ({ body }) => {
      await expect(
        consume(
          providerWithResponse(
            'openai-compatible',
            new Response(JSON.stringify(body), { status: 400 })
          )
        )
      ).rejects.toMatchObject({ kind: 'http', status: 400 })
    }
  )

  it('user receives plain-text overflow when sending, then gets context overflow without leaking raw text', async () => {
    const response = new Response(
      'request exceeds the available context size: secret prompt text',
      { status: 400, headers: { 'content-type': 'text/plain' } }
    )
    const error = await consume(providerWithResponse('ollama', response)).catch(
      (cause: unknown) => cause
    )

    expect(error).toMatchObject({
      name: 'ProviderError',
      kind: 'context_overflow',
      status: 400
    })
    expect(String(error)).not.toContain('secret prompt text')
  })

  it.each([
    { status: 400, body: '' },
    { status: 413, body: '' },
    { status: 413, body: '413 Request Entity Too Large' },
    { status: 400, body: 'Bad Request' },
    {
      status: 400,
      body: `${'x'.repeat(17_000)} prompt is too long`
    }
  ])(
    'user receives bare or oversize plain-text HTTP $status when sending, then stays http',
    async ({ status, body }) => {
      await expect(
        consume(providerWithResponse('ollama', new Response(body, { status })))
      ).rejects.toMatchObject({ kind: 'http', status })
    }
  )

  it('user receives a throttling stream error when reading, then it is not classified as context overflow', async () => {
    await expect(
      consume(
        providerWithResponse(
          'openai-responses',
          new Response(
            sse('response.failed', {
              response: {
                error: {
                  type: 'ThrottlingException',
                  message: 'Too many tokens, please wait before trying again.'
                }
              }
            })
          )
        )
      )
    ).rejects.toMatchObject({ kind: 'provider' })
  })

  it.each([
    {
      label: 'insufficient_quota code',
      body: { error: { code: 'insufficient_quota' } }
    },
    {
      label: 'quota_exceeded code',
      body: { error: { code: 'quota_exceeded', message: 'Account quota exceeded.' } }
    },
    {
      label: 'billing message',
      body: {
        error: {
          message: 'You exceeded your current quota, please check your plan and billing details.'
        }
      }
    },
    {
      label: 'billing error type',
      body: { error: { type: 'billing_error', message: 'Billing disabled.' } }
    },
    {
      label: 'GoUsageLimitError type',
      body: { error: { type: 'GoUsageLimitError', message: 'Plan limit reached.' } }
    },
    {
      label: 'GoUsageLimitError in message',
      body: { error: { message: 'GoUsageLimitError: account quota exhausted' } }
    },
    {
      label: 'Zhipu numeric code 1308',
      body: { error: { code: 1308, message: 'Usage limit reached.' } }
    },
    {
      label: 'Zhipu string code 1308',
      body: { error: { code: '1308', message: 'Usage limit reached.' } }
    },
    {
      label: 'top-level Zhipu code 1308',
      body: { code: 1308, msg: 'Usage limit reached.' }
    },
    {
      label: 'monthly usage limit exhausted',
      body: { error: { message: 'Your monthly usage limit has been exhausted.' } }
    },
    {
      label: 'daily usage limit exhausted',
      body: { error: { message: 'Daily usage limit exhausted for this API key.' } }
    }
  ])(
    'user hits HTTP 429 with $label when sending, then it is classified as quota instead of rate limit',
    async ({ body }) => {
      await expect(
        consume(
          providerWithResponse(
            'openai-compatible',
            new Response(JSON.stringify(body), { status: 429 })
          )
        )
      ).rejects.toMatchObject({ kind: 'quota', status: 429 })
    }
  )

  it.each([
    {
      label: 'rate_limit_exceeded code',
      body: { error: { code: 'rate_limit_exceeded', message: 'Too many requests.' } }
    },
    {
      label: 'tokens per minute limit',
      body: {
        error: {
          type: 'rate_limit_error',
          message: 'Rate limit reached on tokens per min (TPM). Please try again in 2s.'
        }
      }
    },
    {
      label: 'overloaded_error type',
      body: { error: { type: 'overloaded_error', message: 'Overloaded.' } }
    },
    {
      label: 'requests per second throttling',
      body: { error: { message: 'Requests per second limit exceeded, slow down.' } }
    }
  ])(
    'user hits HTTP 429 with $label when sending, then it stays a retryable rate limit',
    async ({ body }) => {
      await expect(
        consume(
          providerWithResponse(
            'openai-compatible',
            new Response(JSON.stringify(body), { status: 429 })
          )
        )
      ).rejects.toMatchObject({ kind: 'rate_limit', status: 429 })
    }
  )

  it.each([
    {
      label: 'Anthropic overloaded_error',
      provider: 'anthropic-compatible' as const,
      body: sse('error', {
        type: 'error',
        error: { type: 'overloaded_error', message: 'Overloaded' }
      })
    },
    {
      label: 'Anthropic rate_limit_error',
      provider: 'anthropic-compatible' as const,
      body: sse('error', {
        type: 'error',
        error: { type: 'rate_limit_error', message: 'Per-minute token limit reached' }
      })
    },
    {
      label: 'OpenAI Responses overloaded_error',
      provider: 'openai-responses' as const,
      body: sse('error', {
        error: { type: 'overloaded_error', message: 'Server overloaded' }
      })
    },
    {
      label: 'OpenAI Responses response.failed rate_limit_error',
      provider: 'openai-responses' as const,
      body: sse('response.failed', {
        response: { error: { code: 'rate_limit_error', message: 'Rate limit reached' } }
      })
    },
    {
      label: 'OpenAI-compatible stream overloaded_error',
      provider: 'openai-compatible' as const,
      body: sse('message', {
        error: { type: 'overloaded_error', message: 'Backend overloaded' }
      })
    }
  ])(
    'user receives in-stream $label when reading, then it is classified as retryable rate limit',
    async ({ provider, body }) => {
      await expect(
        consume(providerWithResponse(provider, new Response(body)))
      ).rejects.toMatchObject({
        name: 'ProviderError',
        kind: 'rate_limit'
      })
    }
  )

  it('user exceeds context when using thinking, then no fallback hides the rejection', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { code: 'context_length_exceeded' } }), {
          status: 400
        })
    )
    const provider = createChatProvider(
      { provider: 'openai-compatible', baseUrl: 'https://provider.test', modelId: 'model' },
      streamDependencies(fetch)
    )
    await expect(
      provider.stream({
        messages: [],
        thinkingEffort: 'high',
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({ kind: 'context_overflow' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('user receives a dated retry when sending, then keeps its absolute deadline', async () => {
    const retryAt = Date.parse('2099-01-01T00:00:00Z')
    await expect(
      consume(
        providerWithResponse(
          'ollama',
          new Response('busy', {
            status: 503,
            headers: { 'retry-after': new Date(retryAt).toUTCString() }
          })
        )
      )
    ).rejects.toMatchObject({ kind: 'http', status: 503, retryAt })
  })

  it.each([
    new TypeError('fetch failed secret URL'),
    new DOMException('secret URL', 'TimeoutError')
  ])(
    'user loses transport when sending, then receives a safe structured failure',
    async (failure) => {
      const provider = createChatProvider(
        { provider: 'ollama', baseUrl: 'https://provider.test', modelId: 'model' },
        streamDependencies(vi.fn<typeof fetch>().mockRejectedValue(failure))
      )
      const result = consume(provider)
      await expect(result).rejects.toMatchObject({
        name: 'ProviderError',
        kind: 'transport'
      })
      await expect(result).rejects.not.toThrow('secret URL')
    }
  )

  it.each(providers)(
    'user receives malformed JSON from %s when reading, then diagnostics hide payload contents',
    async (provider) => {
      const body = provider === 'ollama' ? 'private prompt\n' : 'data: private prompt\n\n'
      const result = consume(providerWithResponse(provider, new Response(body)))
      const parseError = { message: expect.stringContaining('JSON parse failed') }
      const diagnostic = provider.startsWith('openai')
        ? parseError
        : { name: 'ProviderError', kind: 'provider' }
      await expect(result).rejects.toMatchObject(diagnostic)
      await expect(result).rejects.not.toThrow('private prompt')
    }
  )

  it('user receives malformed event data when reading, then diagnostics name the field without leaking payload', async () => {
    const result = consume(
      providerWithResponse(
        'openai-compatible',
        new Response(
          sse('message', {
            choices: [{ delta: { content: { secret: 'private prompt' } } }]
          })
        )
      )
    )
    await expect(result).rejects.toThrow('choices.0.delta.content')
    await expect(result).rejects.not.toThrow('private prompt')
  })

  it('user receives an explicit stream error when reading, then gets safe provider classification', async () => {
    await expect(
      consume(
        providerWithResponse(
          'openai-responses',
          new Response(
            sse('response.failed', {
              response: { error: { code: 'context_length_exceeded', message: 'secret prompt' } }
            })
          )
        )
      )
    ).rejects.toMatchObject({ kind: 'context_overflow' })
  })

  it.each(['', partialStreams['openai-compatible']])(
    'user receives DONE without a finish reason when reading, then the stream fails',
    async (prefix) => {
      await expect(
        consume(
          providerWithResponse('openai-compatible', new Response(prefix + 'data: [DONE]\n\n'))
        )
      ).rejects.toMatchObject({ kind: 'incomplete_stream' })
    }
  )

  it.each([429, 503])(
    'user receives held-open HTTP %s when sending, then classification is bounded',
    async (status) => {
      vi.useFakeTimers()
      try {
        const cancel = vi.fn<() => void>()
        const response = new Response(new ReadableStream<Uint8Array>({ cancel }), {
          status,
          headers: { 'retry-after': '3' }
        })
        const result = consume(providerWithResponse('ollama', response)).catch(
          (cause: unknown) => cause
        )
        await vi.advanceTimersByTimeAsync(1000)
        expect(await result).toMatchObject({
          status,
          kind: status === 429 ? 'rate_limit' : 'http',
          retryAfterMs: 3000
        })
        expect(cancel).toHaveBeenCalledTimes(1)
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('user receives held-open thinking rejection when sending, then fallback closes the old connection', async () => {
    vi.useFakeTimers()
    try {
      const cancel = vi.fn<() => void>()
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          new Response(new ReadableStream<Uint8Array>({ cancel }), { status: 422 })
        )
        .mockResolvedValueOnce(new Response(nativeEndings['openai-compatible']))
      const provider = createChatProvider(
        { provider: 'openai-compatible', baseUrl: 'https://provider.test', modelId: 'model' },
        streamDependencies(fetch)
      )
      const result = provider.stream({
        messages: [],
        thinkingEffort: 'high',
        signal: new AbortController().signal
      })
      await vi.advanceTimersByTimeAsync(1000)
      expect(await collectProtocol(await result)).toContainEqual({
        type: 'provider-finish',
        reason: 'stop'
      })
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('user cancels during thinking rejection inspection when sending, then no fallback request occurs', async () => {
    const controller = new AbortController()
    let started!: () => void
    const reading = new Promise<void>((resolve) => {
      started = resolve
    })
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            started()
          }
        }),
        { status: 400 }
      )
    )
    const provider = createChatProvider(
      { provider: 'openai-compatible', baseUrl: 'https://provider.test', modelId: 'model' },
      streamDependencies(fetch)
    )
    const result = provider
      .stream({
        messages: [],
        thinkingEffort: 'high',
        signal: controller.signal
      })
      .catch((cause: unknown) => cause)
    await reading
    controller.abort()
    expect(await result).toMatchObject({ name: 'AbortError' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each(['openai-responses', 'anthropic-compatible', 'ollama'] as const)(
    'user reaches %s completion before EOF when reading, then the unread connection closes',
    async (provider) => {
      const cancel = vi.fn<() => void>()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(nativeEndings[provider]))
        },
        cancel
      })
      await consume(providerWithResponse(provider, new Response(body)))
      expect(cancel).toHaveBeenCalledTimes(1)
    }
  )

  it('user retries rejected authentication when sending, then the old response connection closes', async () => {
    const cancel = vi.fn<() => void>()
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(new ReadableStream<Uint8Array>({ cancel }), { status: 401 })
      )
      .mockResolvedValueOnce(new Response(nativeEndings['anthropic-compatible']))
    const provider = createChatProvider(
      {
        provider: 'anthropic-compatible',
        baseUrl: 'https://provider.test',
        modelId: 'model',
        apiKey: 'key'
      },
      streamDependencies(fetch)
    )
    await consume(provider)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it.each([
    {
      label: 'context overflow takes precedence',
      status: 400,
      body: { error: { code: 'context_length_exceeded', message: 'thinking prompt is too long' } },
      expected: { kind: 'context_overflow' }
    },
    {
      label: 'thinking.type disabled error',
      status: 400,
      body: { error: { message: "thinking.type: 'disabled' is not supported for this model" } },
      expected: { kind: 'thinking_disabled_unsupported' }
    },
    {
      label: 'unsupported thinking.type error',
      status: 422,
      body: { error: { message: 'unsupported thinking.type' } },
      expected: { kind: 'thinking_disabled_unsupported' }
    },
    {
      label: 'unsupported thinking.type adaptive stays thinking_unsupported',
      status: 400,
      body: { error: { message: 'unsupported thinking.type: adaptive' } },
      expected: { kind: 'thinking_unsupported' }
    },
    {
      label: 'reasoning_effort none unsupported via param and message',
      status: 400,
      body: {
        error: {
          param: 'reasoning_effort',
          message: "Invalid value: 'none'. Supported values are: 'low', 'medium', 'high'."
        }
      },
      expected: { kind: 'thinking_disabled_unsupported' }
    },
    {
      label: 'reasoning_effort none must be message',
      status: 400,
      body: {
        error: { message: "reasoning_effort 'none' must be one of low, medium, high" }
      },
      expected: { kind: 'thinking_disabled_unsupported' }
    },
    {
      label: 'generic reasoning_effort error',
      status: 400,
      body: { error: { param: 'reasoning_effort', message: 'Unknown parameter' } },
      expected: { kind: 'thinking_unsupported' }
    },
    {
      label: 'budget_tokens error',
      status: 400,
      body: { error: { message: 'budget_tokens is not allowed' } },
      expected: { kind: 'thinking_unsupported' }
    },
    {
      label: 'output_config error',
      status: 400,
      body: { error: { message: 'output_config.effort max is unsupported' } },
      expected: { kind: 'thinking_unsupported' }
    },
    {
      label: 'stream_options feature hint',
      status: 400,
      body: { error: { param: 'stream_options', message: 'include_usage not supported' } },
      expected: { kind: 'feature', feature: 'streamOptions' }
    },
    {
      label: 'prompt_cache_key feature hint',
      status: 400,
      body: { error: { message: 'Unknown parameter: prompt_cache_key' } },
      expected: { kind: 'feature', feature: 'promptCacheKey' }
    },
    {
      label: 'prompt_cache_retention feature hint',
      status: 400,
      body: { error: { message: 'prompt_cache_retention 24h is invalid' } },
      expected: { kind: 'feature', feature: 'promptCacheRetention' }
    },
    {
      label: 'cache_control ttl feature hint',
      status: 400,
      body: { error: { message: 'cache_control.ttl 1h is not supported' } },
      expected: { kind: 'feature', feature: 'cacheControlTtl' }
    },
    {
      label: 'cache_control feature hint without ttl',
      status: 400,
      body: { error: { message: 'cache_control is not supported by this gateway' } },
      expected: { kind: 'feature', feature: 'cacheControl' }
    },
    {
      label: 'tool_choice feature hint',
      status: 400,
      body: { error: { param: 'tool_choice', message: 'tool_choice none is unsupported' } },
      expected: { kind: 'feature', feature: 'toolChoiceNone' }
    },
    {
      label: 'reasoning.encrypted_content feature hint',
      status: 400,
      body: { error: { message: 'include item reasoning.encrypted_content is unsupported' } },
      expected: { kind: 'feature', feature: 'reasoningEncryptedContent' }
    },
    {
      label: 'opaque unrelated 400',
      status: 400,
      body: { error: { message: 'secret bad payload' } },
      expected: { kind: 'unknown' }
    }
  ])(
    'user receives $label when inspecting parameter rejections, then gets privacy-safe hint',
    async ({ status, body, expected }) => {
      const hint = await inspectParameterRejection(new Response(JSON.stringify(body), { status }))
      expect(hint).toEqual(expected)
      expect(JSON.stringify(hint)).not.toContain('secret')
    }
  )

  it.each([
    { code: 'AccountQuotaExceeded' },
    { code: 'FreeUsageLimitError' },
    { code: 'credit_balance_exhausted' },
    { code: 'organization_usage_limit_exceeded' },
    { code: 'api_key_spend_limit_exceeded' },
    { code: 'project_spend_limit_exceeded' },
    { code: 'organization_spend_limit_exceeded' },
    { code: 'spend_limit_reached' },
    { code: 'usage_limit_reached' },
    { code: 'usage_not_included' },
    { code: 'subscription_sharing_usage_limit_exceeded' },
    { code: 'subscription_sharing_workplace_individual_usage_limit_exceeded' }
  ])(
    'user hits HTTP 429 with hardened quota code $code when sending, then gets quota classification',
    async ({ code }) => {
      await expect(
        consume(
          providerWithResponse(
            'openai-compatible',
            new Response(JSON.stringify({ error: { code, message: 'limit hit' } }), { status: 429 })
          )
        )
      ).rejects.toMatchObject({ kind: 'quota', status: 429 })
    }
  )

  it.each([
    'Your hourly usage limit has been reached.',
    'Your 5-hour quota has been reached.',
    'Rolling usage limit exceeded for this workspace.',
    '账户余额不足，请充值',
    '当前额度已用完',
    '账号用量已达上限'
  ])(
    'user hits HTTP 429 with extended quota wording %s when sending, then gets quota classification',
    async (message) => {
      await expect(
        consume(
          providerWithResponse(
            'openai-compatible',
            new Response(JSON.stringify({ error: { message } }), { status: 429 })
          )
        )
      ).rejects.toMatchObject({ kind: 'quota', status: 429 })
    }
  )

  it('user receives an in-stream quota error when reading SSE, then quota precedes rate limit and preserves retryAt', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(Date.UTC(2026, 11, 28, 7, 0, 0))
      const error = providerApiError({
        error: {
          type: 'rate_limit_error',
          code: 'usage_limit_reached',
          message: 'Your 5-hour quota resets in 2h 15m.'
        }
      })
      expect(error).toMatchObject({
        name: 'ProviderError',
        kind: 'quota',
        retryAfterMs: 8_100_000,
        retryAt: Date.UTC(2026, 11, 28, 9, 15, 0)
      })
      expect(error.message).not.toContain('5-hour')
    } finally {
      vi.useRealTimers()
    }
  })

  it('user receives multi-source retry timing headers and Ark reset message when sending, then picks max future deadline safely', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(Date.UTC(2026, 11, 28, 7, 0, 0))
      const arkResetUtc = Date.UTC(2026, 11, 28, 9, 3, 55)

      const arkResponse = new Response(
        JSON.stringify({
          error: {
            code: 'AccountQuotaExceeded',
            message:
              'Account quota exceeded for secret-org. It will reset at 2026-12-28 17:03:55 +0800 CST.'
          }
        }),
        {
          status: 429,
          headers: {
            'retry-after': '1.5',
            'retry-after-ms': '750',
            'anthropic-ratelimit-tokens-remaining': '0',
            'anthropic-ratelimit-tokens-reset': '2026-12-28T07:05:00Z',
            'anthropic-ratelimit-requests-remaining': '5',
            'anthropic-ratelimit-requests-reset': '2026-12-28T12:00:00Z',
            'x-ratelimit-reset-tokens': '6m0s'
          }
        }
      )
      const arkError = await consume(providerWithResponse('openai-compatible', arkResponse)).catch(
        (cause: unknown) => cause
      )
      expect(arkError).toMatchObject({
        name: 'ProviderError',
        kind: 'quota',
        status: 429,
        retryAt: arkResetUtc,
        retryAfterMs: arkResetUtc - Date.UTC(2026, 11, 28, 7, 0, 0)
      })
      expect(String(arkError)).not.toContain('secret-org')

      const headerOnlyResponse = new Response(
        JSON.stringify({ error: { message: 'Rate limited; try again in 2s.' } }),
        {
          status: 429,
          headers: {
            'retry-after': '1.5',
            'retry-after-ms': '2500',
            'x-ratelimit-remaining-requests': '4',
            'x-ratelimit-reset-requests': '60s',
            'x-ratelimit-remaining-tokens': '0',
            'x-ratelimit-reset-tokens': '12s'
          }
        }
      )
      await expect(
        consume(providerWithResponse('openai-compatible', headerOnlyResponse))
      ).rejects.toMatchObject({
        kind: 'rate_limit',
        status: 429,
        retryAfterMs: 12_000,
        retryAt: Date.UTC(2026, 11, 28, 7, 0, 12)
      })

      const fractionalResponse = new Response('', {
        status: 503,
        headers: { 'retry-after': '1.5' }
      })
      await expect(
        consume(providerWithResponse('ollama', fractionalResponse))
      ).rejects.toMatchObject({
        kind: 'http',
        status: 503,
        retryAfterMs: 1_500,
        retryAt: Date.UTC(2026, 11, 28, 7, 0, 1, 500)
      })

      const badRequestResponse = new Response(
        JSON.stringify({ error: { message: 'Invalid field; try again in 30s.' } }),
        { status: 400 }
      )
      const badRequestError = await consume(
        providerWithResponse('openai-compatible', badRequestResponse)
      ).catch((cause: unknown) => cause)
      expect(badRequestError).toMatchObject({ kind: 'http', status: 400, retryAt: undefined })
    } finally {
      vi.useRealTimers()
    }
  })
})
