import {
  isProviderFinish,
  type ChatProvider,
  type ChatProviderConfiguration,
  type ChatProviderDependencies
} from './contracts'
import { ProviderError, safeProviderFetch, throwNormalizedTransportError } from './provider-error'
import { providerDescriptors, type ChatProviderDescriptor } from './provider-registry'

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
  return withProviderFinish(
    descriptor.createProvider(configuration, {
      ...dependencies,
      fetch: safeProviderFetch(dependencies.fetch)
    }),
    configuration
  )
}

function withProviderFinish(
  provider: ChatProvider,
  configuration: ChatProviderConfiguration
): ChatProvider {
  return {
    ...provider,
    provider: provider.provider ?? configuration.provider,
    modelId: provider.modelId ?? configuration.modelId,
    async stream(input) {
      const stream = await provider.stream(input)
      return (async function* () {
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
      })()
    }
  }
}

export { createChatProvider }
