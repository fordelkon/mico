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
import { buildOpenAICompatibleRequest, type OpenAICompatibleConfiguration } from './request'
import { streamOpenAICompatibleEvents } from './stream'

export function createOpenAICompatibleProvider(
  configuration: OpenAICompatibleConfiguration,
  dependencies: ChatProviderDependencies,
  chatUrl: string
): ChatProvider {
  const negotiate = createRequestNegotiator({
    supportsFallbackAuth: false,
    supportsFallbackThinking: false
  })
  return {
    provider: 'openai-compatible',
    modelId: configuration.modelId,
    getProtocolCapabilities: () => ({
      thinkingMode: 'none',
      supportsStatefulContinuation: false,
      continuationRequiresOriginalToolCallIds: false
    }),
    getModelCapabilities: async () => getOptimisticThinkingCapabilities(),
    stream: async ({
      cacheRetention,
      collectPerformanceMetrics,
      customHeaders,
      extraBody,
      frequencyPenalty,
      maxTokens,
      messages,
      presencePenalty,
      seed,
      sessionId,
      stopSequences,
      temperature,
      toolChoice,
      tools,
      topP,
      thinkingEffort = 'none',
      useMaxCompletionTokens,
      signal = new AbortController().signal,
      onPerformanceMetrics
    }) => {
      const promptCacheKey = resolveSessionAffinityKey(sessionId, cacheRetention)
      const includeUsage = collectPerformanceMetrics === true
      const headers = createOpenAIRequestHeaders({
        apiKey: configuration.apiKey,
        headers: configuration.headers,
        customHeaders,
        sessionId: promptCacheKey
      })
      const features: OptionalRequestFeature[] = []
      if (tools?.length && toolChoice === 'none') features.push('toolChoiceNone')
      if (includeUsage) features.push('streamOptions')
      if (promptCacheKey) features.push('promptCacheKey')

      const response = await negotiate({
        signal,
        thinkingEffort,
        features,
        attempt: (variant) => {
          const body = buildOpenAICompatibleRequest(
            {
              modelId: configuration.modelId,
              messages,
              tools,
              toolChoice,
              includeUsage,
              maxTokens,
              useMaxCompletionTokens,
              temperature,
              topP,
              frequencyPenalty,
              presencePenalty,
              stopSequences,
              seed,
              promptCacheKey,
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
      return streamOpenAICompatibleEvents(response.body, {
        createId: dependencies.createId,
        onPerformanceMetrics
      })
    }
  }
}
