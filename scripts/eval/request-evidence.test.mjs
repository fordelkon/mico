import { createChatProvider } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { createObservedProvider, createTrialProviderFactory } from './request-evidence.mjs'

const config = {
  provider: 'openai-compatible',
  baseUrl: 'https://gateway.invalid/v1',
  modelId: 'model',
  apiKey: 'private-key'
}
const anthropic = { ...config, provider: 'anthropic-compatible' }
const disabledRejected = () =>
  new Response('{"error":{"message":"thinking.type disabled is not supported"}}', {
    status: 400
  })
const messageStop = () => new Response('event: message_stop\ndata: {}\n\n')
const omitted = {
  model: 'model',
  status: 200,
  effort: null,
  thinkingType: null,
  budgetTokens: null
}

async function generate(provider, thinkingEffort) {
  const stream = await provider.stream({
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'private-message' }] }],
    thinkingEffort,
    signal: new AbortController().signal
  })
  return Array.fromAsync(stream)
}

describe('eval request evidence', () => {
  it('user repeats a trial when disabled thinking is rejected, then the same target probes only once', async () => {
    const transport = (_, init) =>
      JSON.parse(init.body).thinking?.type === 'disabled' ? disabledRejected() : messageStop()
    const providerForTrial = createTrialProviderFactory(createChatProvider, anthropic, transport)
    const first = []
    const second = []
    await generate(providerForTrial(first), 'none')
    await generate(providerForTrial(second), 'none')

    const rejected = { ...omitted, status: 400, thinkingType: 'disabled' }
    const accepted = { ...omitted, effort: 'low', thinkingType: 'adaptive' }
    expect(first).toEqual([rejected, accepted])
    expect(second).toEqual([accepted])
    const independent = createTrialProviderFactory(createChatProvider, anthropic, messageStop)
    const nextRun = []
    await generate(independent(nextRun), 'none')
    expect(nextRun).toEqual([{ ...omitted, thinkingType: 'disabled' }])
  })

  it('user overlaps trials when a rejection arrives late, then the retry stays with the original trial', async () => {
    const sent = Promise.withResolvers()
    const delayed = Promise.withResolvers()
    const providerForTrial = createTrialProviderFactory(
      createChatProvider,
      anthropic,
      (_, init) => {
        if (JSON.parse(init.body).thinking?.type === 'disabled') {
          sent.resolve()
          return delayed.promise
        }
        return messageStop()
      }
    )
    const first = []
    const second = []
    const pending = generate(providerForTrial(first), 'none')
    await sent.promise
    await generate(providerForTrial(second), 'high')
    delayed.resolve(disabledRejected())
    await pending

    expect(first).toEqual([
      { ...omitted, status: 400, thinkingType: 'disabled' },
      { ...omitted, effort: 'low', thinkingType: 'adaptive' }
    ])
    expect(second).toEqual([{ ...omitted, effort: 'high', thinkingType: 'adaptive' }])
  })

  it('user requests high when rejected, then sees retries and later omissions', async () => {
    const attempts = []
    const provider = createObservedProvider(createChatProvider, config, attempts, (_, init) => {
      if (JSON.parse(init.body).reasoning_effort) {
        return new Response('unsupported', { status: 422 })
      }
      return new Response(
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
      )
    })

    await generate(provider, 'high')
    await generate(provider, 'high')
    expect(attempts).toEqual([{ ...omitted, status: 422, effort: 'high' }, omitted, omitted])
  })

  it('user disables thinking when unsupported, then sees the omitted retry', async () => {
    const attempts = []
    const provider = createObservedProvider(createChatProvider, anthropic, attempts, (_, init) =>
      JSON.parse(init.body).thinking
        ? new Response('unsupported', { status: 400 })
        : new Response('event: message_stop\ndata: {}\n\n')
    )

    await generate(provider, 'none')
    expect(attempts).toEqual([{ ...omitted, status: 400, thinkingType: 'disabled' }, omitted])
  })

  it('user selects xhigh when adaptive effort fails, then sees the accepted budget', async () => {
    const attempts = []
    const provider = createObservedProvider(createChatProvider, anthropic, attempts, (_, init) =>
      JSON.parse(init.body).thinking?.type === 'adaptive'
        ? new Response('unsupported', { status: 400 })
        : new Response('event: message_stop\ndata: {}\n\n')
    )

    await generate(provider, 'xhigh')
    expect(attempts).toEqual([
      { ...omitted, status: 400, thinkingType: 'adaptive', effort: 'max' },
      { ...omitted, status: 400, thinkingType: 'adaptive', effort: 'high' },
      { ...omitted, thinkingType: 'enabled', budgetTokens: expect.any(Number) }
    ])
  })

  it('user loses connectivity when generating, then sees only safe request fields', async () => {
    const attempts = []
    const provider = createObservedProvider(createChatProvider, config, attempts, () => {
      throw new TypeError('private-error')
    })

    await expect(generate(provider, 'none')).rejects.toMatchObject({ kind: 'transport' })
    expect(attempts).toEqual([{ ...omitted, status: null, effort: 'none' }])
  })

  it('user adds custom settings when generating, then private values stay out', async () => {
    const attempts = []
    const extraBody = {
      thinking: { type: 'private-mode', budget_tokens: 'private-budget' },
      output_config: { effort: 'private-effort' }
    }
    const provider = createObservedProvider(
      createChatProvider,
      { ...anthropic, parameters: { extraBody } },
      attempts,
      () => new Response('event: message_stop\ndata: {}\n\n')
    )

    await generate(provider, 'high')
    expect(attempts).toEqual([omitted])
  })

  it('user aborts a stalled HTTP 200 stream before completion, then attempt is marked aborted while completed attempts stay clean', async () => {
    const attempts = []
    const stalledController = new AbortController()
    const completedController = new AbortController()
    let call = 0
    const provider = createObservedProvider(createChatProvider, config, attempts, () => {
      call += 1
      if (call === 1) {
        return new Response(new ReadableStream({ start() {} }), { status: 200 })
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200 }
      )
    })

    const stalledStream = await provider.stream({
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'stall' }] }],
      thinkingEffort: 'high',
      signal: stalledController.signal
    })
    const iterator = stalledStream[Symbol.asyncIterator]()
    const pending = iterator.next().catch(() => undefined)
    stalledController.abort(new Error('stalled'))
    await iterator.return?.()
    await pending

    const completedStream = await provider.stream({
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'ok' }] }],
      thinkingEffort: 'high',
      signal: completedController.signal
    })
    await Array.fromAsync(completedStream)
    // Aborting after completion must not retroactively mark a finished attempt aborted.
    completedController.abort(new Error('late abort'))

    expect(attempts).toEqual([
      { ...omitted, status: 200, effort: 'high', aborted: true },
      { ...omitted, status: 200, effort: 'high' }
    ])
  })
})
