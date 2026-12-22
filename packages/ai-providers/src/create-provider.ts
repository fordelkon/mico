import {
  isProviderFinish,
  type ChatProvider,
  type ChatProviderConfiguration,
  type ChatProviderDependencies,
  type ProviderStreamPart
} from './contracts'
import {
  ProviderError,
  safeProviderFetch,
  throwNormalizedTransportError
} from './transport/provider-error'
import { providerDescriptors, type ChatProviderDescriptor } from './provider-registry'
import { transformMessages } from './replay/transform-messages'

const defaultDependencies: ChatProviderDependencies = {
  fetch,
  createId: () => crypto.randomUUID()
}

function createChatProvider(
  configuration: ChatProviderConfiguration,
  dependencies: ChatProviderDependencies = defaultDependencies
): ChatProvider {
  // SAFETY: the descriptor table is keyed by the same discriminator as the
  // configuration union, so the entry matches configuration's provider; the
  // wide descriptor type is the correlated-union access TS cannot infer.
  const descriptor = providerDescriptors[configuration.provider] as ChatProviderDescriptor
  const adapter = descriptor.createProvider(configuration, {
    ...dependencies,
    fetch: safeProviderFetch(dependencies.fetch)
  })
  const { provider } = configuration
  return {
    ...adapter,
    provider,
    modelId: configuration.modelId,
    async stream(input) {
      // Normalize once before the adapter selects a continuation or negotiates a request.
      const messages = transformMessages(input.messages, {
        targetProvider: provider,
        targetModelId: configuration.modelId,
        normalizeToolCallId: descriptor.normalizeToolCallId
      })
      const request = { ...input, messages }
      const defaults = configuration.parameters
      if (defaults?.maxTokens !== undefined) request.maxTokens ??= defaults.maxTokens
      if (defaults?.temperature !== undefined) request.temperature ??= defaults.temperature
      return withProviderFinish(await adapter.stream(request))
    }
  }
}

async function* withProviderFinish(
  stream: AsyncIterable<ProviderStreamPart>
): AsyncIterable<ProviderStreamPart> {
  let receivedFinish = false
  try {
    for await (const part of stream) {
      if (isProviderFinish(part)) receivedFinish = true
      yield part
    }
  } catch (error) {
    throwNormalizedTransportError(error)
  }
  if (!receivedFinish) throw new ProviderError('incomplete_stream')
}

export { createChatProvider }
