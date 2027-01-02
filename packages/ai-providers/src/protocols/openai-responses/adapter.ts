import { ProviderError } from '../../contracts/errors'
import {
  type ChatProvider,
  type ChatProviderDependencies,
  getOptimisticThinkingCapabilities
} from '../../contracts/provider'
import type { OptionalRequestFeature } from '../../negotiation/rejection-hints'
import { createRequestNegotiator } from '../../negotiation/request-negotiator'
import { assertProviderResponse } from '../../transport/http-errors'
import { applyExtraBody } from '../../transport/request-context'
import { createOpenAIRequestHeaders, resolveSessionAffinityKey } from '../shared'
import { getPreviousResponse } from './continuation'
import {
  buildOpenAIResponsesRequest,
  type OpenAIResponsesConfiguration,
  shouldIncludeEncryptedReasoning
} from './request'
import { streamOpenAIResponsesEvents } from './stream'

export function createOpenAIResponsesProvider(
  configuration: OpenAIResponsesConfiguration,
  dependencies: ChatProviderDependencies,
  chatUrl: string
): ChatProvider {
  const negotiate = createRequestNegotiator({
    supportsFallbackAuth: false,
    supportsFallbackThinking: false
  })
  return {
    provider: 'openai-responses',
    modelId: configuration.modelId,
    getProtocolCapabilities: () => ({
      thinkingMode: 'none',
      supportsStatefulContinuation: true,
      continuationRequiresOriginalToolCallIds: true
    }),
    getModelCapabilities: async () => getOptimisticThinkingCapabilities(),
    stream: async ({
      cacheRetention,
      customHeaders,
      extraBody,
      maxTokens,
      messages,
      sessionId,
      temperature,
      toolChoice,
      tools,
      topP,
      thinkingEffort = 'none',
      signal = new AbortController().signal,
      onPerformanceMetrics
    }) => {
      const previousResponse = getPreviousResponse(messages, configuration.modelId)
      const promptCacheKey = resolveSessionAffinityKey(sessionId, cacheRetention)
      const promptCacheRetention = cacheRetention === 'long' ? ('24h' as const) : undefined
      const includeEncryptedReasoning = shouldIncludeEncryptedReasoning(
        configuration,
        thinkingEffort,
        Boolean(previousResponse)
      )
      const headers = createOpenAIRequestHeaders({
        apiKey: configuration.apiKey,
        headers: configuration.headers,
        customHeaders,
        sessionId: promptCacheKey
      })
      const features: OptionalRequestFeature[] = []
      if (tools?.length && toolChoice === 'none') features.push('toolChoiceNone')
      if (promptCacheRetention) features.push('promptCacheRetention')
      if (promptCacheKey) features.push('promptCacheKey')
      if (includeEncryptedReasoning) features.push('reasoningEncryptedContent')

      const response = await negotiate({
        signal,
        thinkingEffort,
        features,
        attempt: (variant) => {
          const body = buildOpenAIResponsesRequest(
            {
              configuration,
              messages,
              previousResponse,
              tools,
              toolChoice,
              maxTokens,
              temperature,
              topP,
              promptCacheKey,
              promptCacheRetention,
              thinkingEffort
            },
            variant
          )
          return dependencies.fetch(chatUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(applyExtraBody(body, extraBody)),
            signal
          })
        }
      })
      await assertProviderResponse(response, signal)
      if (!response.body) throw new ProviderError('incomplete_stream')
      return streamOpenAIResponsesEvents(response.body, {
        createId: dependencies.createId,
        onPerformanceMetrics
      })
    }
  }
}
