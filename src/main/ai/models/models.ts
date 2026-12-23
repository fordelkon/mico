import { createHash } from 'node:crypto'

import type {
  ChatProviderConfiguration,
  ChatProviderMessage,
  DiscoveredModel,
  ModelReasoningCapabilities
} from '@mico/ai-providers'
import { createChatProvider, discoverModels } from '@mico/ai-providers'
import { ModelSelectionError, type ModelSelection } from '@mico/coding-agent'
import type { ExecutionProfileSnapshot } from '@mico/coding-agent/contracts'
import type {
  ModelEntry,
  ProviderConfiguration,
  ProviderLibrary
} from '@shared/data/schemas/provider'
import type {
  AddModelRequest,
  SyncModelsRequest,
  TestModelRequest
} from '@shared/ipc/schemas/providers'
import { ProviderDatabase } from '@main/data/providers/database'
import {
  addProviderModel,
  findEnabledModel,
  readLibrary,
  replaceLibrary,
  syncProviderModels
} from './provider-library'
import { ProviderCache, type CreateProvider } from './provider-cache'

type ResolvedEntry = {
  modelEntryId: string
  configuration: ChatProviderConfiguration
}

type ModelsDependencies = {
  createId?: () => string
  database?: ProviderDatabase
  discoverModels?: (configuration: ProviderConfiguration) => Promise<DiscoveredModel[]>
  testModel?: (
    configuration: ChatProviderConfiguration,
    messages: ChatProviderMessage[]
  ) => Promise<void>
  createChatProvider?: CreateProvider
}

/**
 * Proves a model can respond by consuming one complete provider stream.
 */
function testModelByStreaming(
  resolveChatProvider: CreateProvider
): NonNullable<ModelsDependencies['testModel']> {
  return async (configuration, messages) => {
    const provider = resolveChatProvider(configuration)
    const stream = await provider.stream({
      messages,
      thinkingEffort: 'default',
      signal: new AbortController().signal
    })
    for await (const _chunk of stream) {
      // Consume the complete stream so a successful result proves the model can respond.
    }
  }
}

/** Resolves global and stored model selections without owning session state. */
class Models {
  readonly #createId: () => string
  readonly #database: ProviderDatabase
  readonly #discoverModels: (configuration: ProviderConfiguration) => Promise<DiscoveredModel[]>
  readonly #testModel: NonNullable<ModelsDependencies['testModel']>
  readonly #providers: ProviderCache

  constructor(dependencies: ModelsDependencies = {}) {
    this.#createId = dependencies.createId ?? (() => crypto.randomUUID())
    this.#database = dependencies.database ?? new ProviderDatabase()
    this.#discoverModels = dependencies.discoverModels ?? discoverModels
    const createProvider = dependencies.createChatProvider ?? createChatProvider
    this.#providers = new ProviderCache(createProvider)
    this.#testModel = dependencies.testModel ?? testModelByStreaming(createProvider)
  }

  async initialize(): Promise<void> {
    await this.#database.initialize()
  }

  close(): void {
    this.#providers.clear()
    this.#database.close()
  }

  getLibrary(): ProviderLibrary {
    return readLibrary(this.#database.db)
  }

  async saveLibrary(library: ProviderLibrary): Promise<ProviderLibrary> {
    replaceLibrary(this.#database, library)
    return this.getLibrary()
  }

  async discoverModels(configuration: ProviderConfiguration): Promise<DiscoveredModel[]> {
    return this.#discoverModels(configuration)
  }

  async syncModels(request: SyncModelsRequest): Promise<void> {
    syncProviderModels(this.#database, request, this.#createId)
  }

  async addModel(model: AddModelRequest): Promise<ModelEntry> {
    return addProviderModel(this.#database.db, model, this.#createId)
  }

  async testModel({ configuration, modelId, parameters }: TestModelRequest): Promise<void> {
    await this.#testModel(toChatProviderConfiguration(configuration, modelId, parameters), [
      { role: 'user', parts: [{ type: 'text', text: 'Reply with OK.' }] }
    ])
  }

  resolveBackgroundModel(entryId: string): ModelSelection {
    const entry = this.#lookupModelEntry(entryId)
    if (!entry)
      throw new ModelSelectionError(
        'The background model is unavailable. Enable it in Providers or choose another model in Settings.'
      )
    return { ...entry, provider: this.#providers.get(entry.configuration) }
  }

  getChatConfigurationForModelEntry(modelEntryId: string): ChatProviderConfiguration | null {
    return this.#lookupModelEntry(modelEntryId)?.configuration ?? null
  }

  /**
   * Resolves the provider backing a model step. Without a stored profile the
   * global selection answers; with one, a missing configuration is an error
   * rather than a silent fallback, so a stale profile never reroutes traffic.
   */
  resolveForSession(storedProfile: ExecutionProfileSnapshot | null): ModelSelection {
    const resolved = this.#lookupModelEntry(storedProfile ? storedProfile.modelEntryId : null)
    if (!resolved) throw new ModelSelectionError()
    return { ...resolved, provider: this.#providers.get(resolved.configuration) }
  }

  /**
   * Resolves the provider for a retry against the profile the original run
   * used. The provider id, model id, and sanitized configuration digest must
   * still match, so recovery cannot silently run on different settings.
   */
  resolveForProfile(profile: ExecutionProfileSnapshot): ModelSelection {
    const resolved = this.#lookupModelEntry(profile.modelEntryId)
    if (!resolved)
      throw new ModelSelectionError(
        'The original model is unavailable. Restore its provider settings before retrying this turn.'
      )
    const current = this.toProfile(
      resolved.configuration,
      profile.modelEntryId,
      profile.thinkingEffort
    )
    if (
      current.providerId !== profile.providerId ||
      current.modelId !== profile.modelId ||
      current.configurationDigest !== profile.configurationDigest
    )
      throw new ModelSelectionError(
        'The original provider configuration changed. Restore its endpoint and model settings before retrying this turn.'
      )
    return { ...resolved, provider: this.#providers.get(resolved.configuration) }
  }

  getCapabilities(modelEntryId?: string | null): Promise<ModelReasoningCapabilities | null> {
    if (modelEntryId === '') return Promise.resolve(null)
    const resolved = this.#lookupModelEntry(modelEntryId ?? null)
    if (!resolved) return Promise.resolve(null)
    return this.#providers.get(resolved.configuration).getModelCapabilities()
  }

  toProfile(
    configuration: ChatProviderConfiguration,
    modelEntryId: string,
    thinkingEffort: ExecutionProfileSnapshot['thinkingEffort']
  ): ExecutionProfileSnapshot {
    const safeConfiguration = { ...configuration }
    if ('apiKey' in safeConfiguration) delete safeConfiguration.apiKey
    return {
      modelEntryId,
      providerId: configuration.provider,
      modelId: configuration.modelId,
      thinkingEffort,
      configurationDigest: createHash('sha256')
        .update(JSON.stringify(safeConfiguration))
        .digest('hex')
    }
  }

  #lookupModelEntry(modelEntryId: string | null): ResolvedEntry | null {
    const entry = findEnabledModel(this.#database.db, modelEntryId)
    if (!entry) return null
    return {
      modelEntryId: entry.modelEntryId,
      configuration: toChatProviderConfiguration(
        entry.configuration,
        entry.modelId,
        entry.parameters
      )
    }
  }
}

function toChatProviderConfiguration(
  configuration: ProviderConfiguration,
  modelId: string,
  parameters: ModelEntry['parameters']
): ChatProviderConfiguration {
  const { enabled: _enabled, ...connection } = configuration
  return { ...connection, modelId, ...(parameters && { parameters }) }
}

export type { ModelsDependencies }
export { Models }
