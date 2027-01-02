import {
  type ChatProvider,
  ProviderError,
  type ProviderStreamPart,
  providerFinish
} from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { providerOf } from '../__tests__/test-helpers'
import { ModelStepRetry } from '../retry/model-step-retry'
import { createTelemetryCollector } from '../telemetry/collector'
import { readAssistantStream } from './assistant-stream'

describe('readAssistantStream', () => {
  it('user aborts while a ProviderError is thrown when reading an assistant stream, then the model_step span reports aborted errorKind', async () => {
    const controller = new AbortController()
    const collector = createTelemetryCollector({ traceId: 'trace-abort-provider-error' })
    const abortError = new ProviderError('transport')
    const provider = providerOf(async () => ({
      async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
        yield { type: 'text-delta', id: 't1', delta: 'partial' }
        controller.abort(abortError)
        throw abortError
      }
    }))

    await expect(
      readAssistantStream({
        provider,
        request: {
          messages: [{ role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
          thinkingEffort: 'none',
          signal: controller.signal
        },
        retry: new ModelStepRetry({ maxAttempts: 1, retryDelayMs: 0 }),
        stepNumber: 1,
        telemetry: collector.context
      })
    ).rejects.toBe(abortError)

    const stepSpan = collector.snapshot().spans.find((span) => span.kind === 'model_step')
    expect(stepSpan).toMatchObject({
      status: 'aborted',
      errorKind: 'aborted'
    })
  })

  it('user streams from a provider with provider and modelId when telemetry is active, then model_step span records exact provenance', async () => {
    const collector = createTelemetryCollector({ traceId: 'trace-provenance' })
    const base = providerOf(async () => ({
      async *[Symbol.asyncIterator](): AsyncIterator<ProviderStreamPart> {
        yield { type: 'text-delta', id: 't1', delta: 'ok' }
        yield providerFinish({ reason: 'stop' })
      }
    }))
    const provider: ChatProvider = {
      ...base,
      provider: 'anthropic-compatible',
      modelId: 'claude-sonnet-4'
    }

    await readAssistantStream({
      provider,
      request: {
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
        thinkingEffort: 'none',
        signal: new AbortController().signal
      },
      retry: new ModelStepRetry({ maxAttempts: 1, retryDelayMs: 0 }),
      stepNumber: 1,
      telemetry: collector.context
    })

    const stepSpan = collector.snapshot().spans.find((span) => span.kind === 'model_step')
    expect(stepSpan).toMatchObject({
      status: 'ok',
      providerId: 'anthropic-compatible',
      modelId: 'claude-sonnet-4'
    })
  })
})
