import { ProviderError } from '../../contracts/errors'
import {
  type ChatProvider,
  type ChatProviderDependencies,
  getOptimisticThinkingCapabilities
} from '../../contracts/provider'
import { createRequestNegotiator } from '../../negotiation/request-negotiator'
import { assertProviderResponse } from '../../transport/http-errors'
import { applyExtraBody, mergeHeaderRecords } from '../../transport/request-context'
import { resolveSessionAffinityKey } from '../shared'
import { createAnthropicHeaders } from './headers'
import {
  type AnthropicConfiguration,
  buildAnthropicRequest,
  prepareAnthropicRequest
} from './request'
import { streamAnthropicEvents } from './stream'

function createAnthropicCompatibleProvider(
  configuration: AnthropicConfiguration,
  dependencies: ChatProviderDependencies,
  chatUrl: string
): ChatProvider {
  const negotiate = createRequestNegotiator({
    supportsFallbackAuth: Boolean(configuration.apiKey),
    // Anthropic-compatible gateways may front non-Claude models with adaptive
    // thinking. Probe once, then cache a 400/422 rejection as budget-only.
    supportsFallbackThinking: true
  })

  return {
    provider: 'anthropic-compatible',
    modelId: configuration.modelId,
    getProtocolCapabilities: () => ({
      thinkingMode: negotiate.usesFallbackThinking() ? 'budget' : 'adaptive',
      supportsStatefulContinuation: false,
      continuationRequiresOriginalToolCallIds: false
    }),
    getModelCapabilities: async () => getOptimisticThinkingCapabilities(),
    stream: async (input) => {
      const signal = input.signal ?? new AbortController().signal
      const prepared = prepareAnthropicRequest(
        configuration,
        input,
        negotiate.isFeatureRejected('cacheControl')
      )
      const sessionAffinityId = resolveSessionAffinityKey(input.sessionId, input.cacheRetention)
      const mergedHeaders = mergeHeaderRecords(configuration.headers, input.customHeaders)

      const response = await negotiate({
        signal,
        thinkingEffort: prepared.negotiatedThinkingEffort,
        fallbackAdaptiveEffort: prepared.fallbackAdaptiveEffort,
        features: prepared.features,
        attempt: (variant) => {
          const body = buildAnthropicRequest(prepared, variant)
          const headers = createAnthropicHeaders(
            configuration.apiKey,
            mergedHeaders,
            variant.useFallbackAuth ? 'bearer' : 'api-key'
          )
          headers.set('content-type', 'application/json')
          if (sessionAffinityId && !headers.has('x-session-id')) {
            headers.set('x-session-id', sessionAffinityId)
          }
          return dependencies.fetch(chatUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(applyExtraBody(body, input.extraBody)),
            signal
          })
        }
      })

      await assertProviderResponse(response, signal)
      if (!response.body) throw new ProviderError('incomplete_stream')
      return streamAnthropicEvents({
        stream: response.body,
        createId: dependencies.createId,
        onPerformanceMetrics: input.onPerformanceMetrics
      })
    }
  }
}

export { createAnthropicCompatibleProvider }
