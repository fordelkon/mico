import { ProviderError } from '../../contracts/errors'
import type { ChatProvider, ChatProviderDependencies } from '../../contracts/provider'
import { assertProviderResponse } from '../../transport/http-errors'
import { applyExtraBody, mergeHeaderRecords } from '../../transport/request-context'
import {
  buildOllamaRequest,
  createOllamaHeaders,
  fetchOllamaModelCapabilities,
  type OllamaConfiguration
} from './request'
import { streamOllamaEvents } from './stream'

function createOllamaProvider(
  configuration: OllamaConfiguration,
  dependencies: ChatProviderDependencies,
  chatUrl: string
): ChatProvider {
  return {
    provider: 'ollama',
    modelId: configuration.modelId,
    getProtocolCapabilities: () => ({
      thinkingMode: 'none',
      supportsStatefulContinuation: false,
      continuationRequiresOriginalToolCallIds: false
    }),
    getModelCapabilities: (signal?: AbortSignal) =>
      fetchOllamaModelCapabilities(configuration, dependencies, signal),
    stream: async (input) => {
      const signal = input.signal ?? new AbortController().signal
      const body = buildOllamaRequest(configuration, input)
      const response = await dependencies.fetch(chatUrl, {
        method: 'POST',
        headers: createOllamaHeaders(
          mergeHeaderRecords(configuration.headers, input.customHeaders)
        ),
        body: JSON.stringify(applyExtraBody(body, input.extraBody)),
        signal
      })
      await assertProviderResponse(response, signal)
      if (!response.body) throw new ProviderError('incomplete_stream')
      return streamOllamaEvents({
        stream: response.body,
        createId: dependencies.createId,
        onPerformanceMetrics: input.onPerformanceMetrics
      })
    }
  }
}

export { createOllamaProvider }
