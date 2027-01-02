import { createHash } from 'node:crypto'

import { canonicalJsonFromUnknown } from '@main/data/canonical-json'
import type { ChatProvider, ChatProviderConfiguration } from '@mico/ai-providers'

const MAX_CACHED_PROVIDERS = 32

type ResolvedProvider = ChatProvider
type CreateProvider = (configuration: ChatProviderConfiguration) => ResolvedProvider

/** Live instances must change with credentials, even when a retry profile remains valid. */
class ProviderCache {
  readonly #createProvider: CreateProvider
  readonly #providers = new Map<string, ResolvedProvider>()

  constructor(createProvider: CreateProvider) {
    this.#createProvider = createProvider
  }

  clear(): void {
    this.#providers.clear()
  }

  get(configuration: ChatProviderConfiguration): ResolvedProvider {
    const key = createHash('sha256').update(canonicalJsonFromUnknown(configuration)).digest('hex')
    const cached = this.#providers.get(key)
    if (cached) {
      this.#providers.delete(key)
      this.#providers.set(key, cached)
      return cached
    }
    const provider = this.#createProvider(configuration)
    if (this.#providers.size >= MAX_CACHED_PROVIDERS) {
      const oldestKey = this.#providers.keys().next().value
      if (oldestKey !== undefined) this.#providers.delete(oldestKey)
    }
    this.#providers.set(key, provider)
    return provider
  }
}

export { ProviderCache }
