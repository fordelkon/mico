import type {
  ChatProvider,
  ChatProviderConfiguration,
  ChatProviderDependencies,
  DiscoverableProviderId
} from './contracts/provider'
import { createAnthropicCompatibleProvider } from './protocols/anthropic/adapter'
import { createOllamaProvider } from './protocols/ollama/adapter'
import { createOpenAICompatibleProvider } from './protocols/openai-compatible/adapter'
import { createOpenAIResponsesProvider } from './protocols/openai-responses/adapter'
import {
  normalizeAnthropicToolCallId,
  normalizeOpenAIResponsesToolCallId,
  normalizeOpenAIToolCallId
} from './replay/tool-call-ids'
import type { TransformMessagesOptions } from './replay/transform-messages'
import { getNativeApiUrl, getVersionedApiUrl } from './transport/url'

/** The protocol chat endpoint of each provider, appended beneath the configured base URL. */
const chatEndpoints = {
  'openai-responses': 'responses',
  'openai-compatible': 'chat/completions',
  'anthropic-compatible': 'messages',
  ollama: 'api/chat'
} satisfies Record<DiscoverableProviderId, string>

function getChatUrl(provider: DiscoverableProviderId, baseUrl: string): string {
  // Ollama serves its chat protocol on native /api paths and never receives
  // the conventional /v1 fallback the OpenAI-style roots get.
  return provider === 'ollama'
    ? getNativeApiUrl(baseUrl, chatEndpoints[provider])
    : getVersionedApiUrl(baseUrl, chatEndpoints[provider])
}

/**
 * One chat descriptor per provider: the single home for its protocol endpoint,
 * tool-call ID normalizer, and adapter factory.
 */
type ChatProviderDescriptor<C extends ChatProviderConfiguration = ChatProviderConfiguration> = {
  /** Protocol-specific ID restrictions. Ollama can replay the original IDs. */
  normalizeToolCallId: TransformMessagesOptions['normalizeToolCallId']
  createProvider: (configuration: C, dependencies: ChatProviderDependencies) => ChatProvider
}

type ProviderDescriptorTable = {
  [P in DiscoverableProviderId]: ChatProviderDescriptor<
    Extract<ChatProviderConfiguration, { provider: P }>
  >
}

const providerDescriptors = {
  'openai-responses': {
    normalizeToolCallId: normalizeOpenAIResponsesToolCallId,
    createProvider: (configuration, dependencies) =>
      createOpenAIResponsesProvider(
        configuration,
        dependencies,
        getChatUrl('openai-responses', configuration.baseUrl)
      )
  },
  'openai-compatible': {
    normalizeToolCallId: normalizeOpenAIToolCallId,
    createProvider: (configuration, dependencies) =>
      createOpenAICompatibleProvider(
        configuration,
        dependencies,
        getChatUrl('openai-compatible', configuration.baseUrl)
      )
  },
  'anthropic-compatible': {
    normalizeToolCallId: normalizeAnthropicToolCallId,
    createProvider: (configuration, dependencies) =>
      createAnthropicCompatibleProvider(
        configuration,
        dependencies,
        getChatUrl('anthropic-compatible', configuration.baseUrl)
      )
  },
  ollama: {
    normalizeToolCallId: undefined,
    createProvider: (configuration, dependencies) =>
      createOllamaProvider(configuration, dependencies, getChatUrl('ollama', configuration.baseUrl))
  }
} satisfies ProviderDescriptorTable

export type { ChatProviderDescriptor }
export { providerDescriptors }
