import {
  type ChatProvider,
  type ChatProviderConfiguration,
  createChatProvider,
  type DiscoveredModel,
  discoverModels,
  ProviderError,
  type ProviderStreamPart
} from '@mico/ai-providers'
import type { ProviderConfiguration } from '@shared/data/schemas/provider'
import type { NetworkPreferences } from '@shared/ipc/schemas/system-settings'

type NetworkProviderDependencies = {
  createChatProvider: (configuration: ChatProviderConfiguration) => ChatProvider
  discoverModels: (configuration: ProviderConfiguration) => Promise<DiscoveredModel[]>
}

/** Snapshot timeouts once per stream/probe, including for providers cached across preference changes. */
function withTimeouts(provider: ChatProvider, read: () => NetworkPreferences): ChatProvider {
  return {
    ...provider,
    async getModelCapabilities(callerSignal) {
      const { discovery } = read()
      if (!discovery) return provider.getModelCapabilities(callerSignal)
      const timeout = AbortSignal.timeout(discovery * 1000)
      const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
      return provider.getModelCapabilities(signal)
    },
    async stream(input) {
      const { firstResponse, idle } = read()
      if (!firstResponse && !idle) return provider.stream(input)
      const deadline = new AbortController()
      const signal = input.signal
        ? AbortSignal.any([input.signal, deadline.signal])
        : deadline.signal
      let timer: ReturnType<typeof setTimeout> | undefined
      const reset = (seconds: number): void => {
        clearTimeout(timer)
        if (seconds)
          timer = setTimeout(() => deadline.abort(new ProviderError('transport')), seconds * 1000)
      }
      reset(firstResponse)
      let source: AsyncIterable<ProviderStreamPart>
      try {
        source = await provider.stream({ ...input, signal })
      } catch (error) {
        clearTimeout(timer)
        signal.throwIfAborted()
        throw error
      }
      return (async function* () {
        try {
          for await (const part of source) {
            signal.throwIfAborted()
            clearTimeout(timer)
            yield part
            reset(idle)
          }
          signal.throwIfAborted()
        } catch (error) {
          signal.throwIfAborted()
          throw error
        } finally {
          clearTimeout(timer)
        }
      })()
    }
  }
}

function networkProviders(read: () => NetworkPreferences): NetworkProviderDependencies {
  return {
    createChatProvider: (configuration) => withTimeouts(createChatProvider(configuration), read),
    discoverModels: (configuration) => {
      const { discovery } = read()
      return discoverModels(
        discovery
          ? { ...configuration, signal: AbortSignal.timeout(discovery * 1000) }
          : configuration
      )
    }
  }
}

export type { NetworkProviderDependencies }
export { networkProviders }
