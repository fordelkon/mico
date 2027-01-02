import { ProviderDatabase } from '@main/data/providers/database'
import type { SecretCodec, SecretResolver } from '@main/security/secret-vault'
import {
  type ChatProviderConfiguration,
  createChatProvider,
  type DiscoveredModel,
  discoverModels,
  type ModelReasoningCapabilities,
  type ProviderTestResult
} from '@mico/ai-providers'
import { type ModelSelection, ModelSelectionError } from '@mico/coding-agent'
import { applyReasoningCapabilityOverrides, type ExecutionProfileSnapshot } from '@mico/protocol'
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
import type { SecretConsumer } from '@shared/ipc/schemas/secrets'

import {
  isFastTierModelId,
  normalizeEndpointUrl,
  resolveConfigurationSecrets,
  scrubSecretsFromError,
  testModelWithMetrics,
  toChatProviderConfiguration,
  toProfile
} from './configuration'
import type { NetworkProviderDependencies } from './network'
import { ProviderCache } from './provider-cache'
import {
  addProviderModel,
  encryptStoredApiKeys,
  findEnabledModel,
  listEnabledFastModelCandidates,
  listProviderSecretConsumers,
  readLibrary,
  replaceLibrary,
  syncProviderModels
} from './provider-library'

type ResolvedEntry = {
  modelEntryId: string
  configuration: ChatProviderConfiguration
}

type ModelsDependencies = Partial<NetworkProviderDependencies> & {
  createId?: () => string
  database?: ProviderDatabase
  getUserDataPath?: () => string
  secretResolver?: SecretResolver
  secretCodec?: SecretCodec
}

const createModelSelectionError = (message: string): Error => new ModelSelectionError(message)

/** Resolves global and stored model selections without owning session state. */
class Models {
  readonly #createId: () => string
  readonly #database: ProviderDatabase
  readonly #discoverModels: (configuration: ProviderConfiguration) => Promise<DiscoveredModel[]>
  readonly #testModel: (configuration: ChatProviderConfiguration) => Promise<ProviderTestResult>
  readonly #providers: ProviderCache
  readonly #secretResolver?: SecretResolver
  readonly #secretCodec?: SecretCodec

  constructor(dependencies: ModelsDependencies = {}) {
    this.#createId = dependencies.createId ?? (() => crypto.randomUUID())
    this.#database =
      dependencies.database ??
      new ProviderDatabase(
        dependencies.getUserDataPath ? { getUserDataPath: dependencies.getUserDataPath } : undefined
      )
    this.#discoverModels = dependencies.discoverModels ?? discoverModels
    const createProvider = dependencies.createChatProvider ?? createChatProvider
    this.#providers = new ProviderCache(createProvider)
    this.#testModel = testModelWithMetrics(createProvider, this.#createId)
    this.#secretResolver = dependencies.secretResolver
    this.#secretCodec = dependencies.secretCodec
  }

  async initialize(): Promise<void> {
    await this.#database.initialize()
    encryptStoredApiKeys(this.#database, this.#secretCodec)
  }

  close(): void {
    this.#providers.clear()
    this.#database.close()
  }

  invalidateCache(): void {
    this.#providers.clear()
  }

  getSecretConsumers(secretId: string): SecretConsumer[] {
    return listProviderSecretConsumers(this.#database.connection, secretId)
  }

  getLibrary(): ProviderLibrary {
    return readLibrary(this.#database.connection, this.#secretCodec)
  }

  async saveLibrary(library: ProviderLibrary): Promise<ProviderLibrary> {
    replaceLibrary(this.#database, library, this.#secretCodec)
    return this.getLibrary()
  }

  async discoverModels(configuration: ProviderConfiguration): Promise<DiscoveredModel[]> {
    const { resolved, secretValues } = resolveConfigurationSecrets(
      configuration,
      this.#secretResolver,
      { createError: createModelSelectionError }
    )
    try {
      return await this.#discoverModels(resolved)
    } catch (error) {
      throw scrubSecretsFromError(error, secretValues)
    }
  }

  async syncModels(request: SyncModelsRequest): Promise<void> {
    syncProviderModels(this.#database, request, this.#createId)
  }

  async addModel(model: AddModelRequest): Promise<ModelEntry> {
    return addProviderModel(this.#database.connection, model, this.#createId)
  }

  async testModel({
    configuration,
    modelId,
    parameters,
    capabilities
  }: TestModelRequest): Promise<ProviderTestResult> {
    const { resolved, secretValues } = resolveConfigurationSecrets(
      configuration,
      this.#secretResolver,
      { createError: createModelSelectionError }
    )
    const chatConfig = toChatProviderConfiguration(resolved, modelId, parameters, capabilities)
    try {
      return await this.#testModel(chatConfig)
    } catch (error) {
      throw scrubSecretsFromError(error, secretValues)
    }
  }

  resolveBackgroundModel(entryId: string): ModelSelection {
    const entry = this.#lookupModelEntry(entryId)
    if (!entry)
      throw new ModelSelectionError(
        'The background model is unavailable. Enable it in Providers or choose another model in Settings.'
      )
    return { ...entry, provider: this.#providers.get(entry.configuration) }
  }

  /**
   * Resolves a fast Stage-1 model for auto-classification without silently routing
   * prompts to a different third-party provider:
   * 1. Explicit `preferredEntryId` via `resolveBackgroundModel`.
   * 2. Enabled fast-tier model on the exact same provider entry as `activeConfiguration`.
   * 3. `undefined`, letting the caller fall back to the active turn provider.
   */
  resolveFastModel(
    preferredEntryId: string | undefined,
    activeConfiguration: ChatProviderConfiguration | undefined
  ): ModelSelection | undefined {
    const trimmedPreferred = preferredEntryId?.trim()
    if (trimmedPreferred) {
      try {
        return this.resolveBackgroundModel(trimmedPreferred)
      } catch {
        // Explicit preferred model is unavailable; fall through to same-provider fast heuristic.
      }
    }

    if (!activeConfiguration) return undefined

    const targetBaseUrl = normalizeEndpointUrl(activeConfiguration.baseUrl)
    const candidates = listEnabledFastModelCandidates(this.#database.connection)

    const endpointMatches = candidates.filter(
      (candidate) =>
        candidate.protocol === activeConfiguration.provider &&
        normalizeEndpointUrl(candidate.baseUrl) === targetBaseUrl
    )
    if (endpointMatches.length === 0) return undefined

    const exactActive = endpointMatches.find(
      (candidate) => candidate.modelId === activeConfiguration.modelId
    )
    const distinctProviderIds = new Set(endpointMatches.map((candidate) => candidate.providerId))
    let matchedProviderId: string | undefined
    if (exactActive) {
      matchedProviderId = exactActive.providerId
    } else if (distinctProviderIds.size === 1) {
      matchedProviderId = endpointMatches[0]?.providerId
    }
    if (!matchedProviderId) return undefined

    const sameProviderFast = endpointMatches.filter(
      (candidate) =>
        candidate.providerId === matchedProviderId && isFastTierModelId(candidate.modelId)
    )
    if (sameProviderFast.length === 0) return undefined

    // If the active model itself is already fast-tier, prefer it to preserve prompt cache sharing.
    const orderedCandidates = sameProviderFast.sort((left, right) => {
      const leftIsActive = left.modelId === activeConfiguration.modelId ? 0 : 1
      const rightIsActive = right.modelId === activeConfiguration.modelId ? 0 : 1
      return leftIsActive - rightIsActive
    })

    for (const candidate of orderedCandidates) {
      try {
        const entry = this.#lookupModelEntry(candidate.modelEntryId)
        if (entry) {
          return { ...entry, provider: this.#providers.get(entry.configuration) }
        }
      } catch {
        // Try the next enabled same-provider candidate if a secret cannot be resolved.
      }
    }
    return undefined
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

  async getCapabilities(modelEntryId?: string | null): Promise<ModelReasoningCapabilities | null> {
    if (modelEntryId === '') return null
    const resolved = this.#lookupModelEntry(modelEntryId ?? null)
    if (!resolved) return null
    const wireParams = resolved.configuration.parameters
    if (wireParams?.reasoningEnabled === false) return null
    const base = await this.#providers.get(resolved.configuration).getModelCapabilities()
    return applyReasoningCapabilityOverrides(base, wireParams)
  }

  toProfile(
    configuration: ChatProviderConfiguration,
    modelEntryId: string,
    thinkingEffort: ExecutionProfileSnapshot['thinkingEffort']
  ): ExecutionProfileSnapshot {
    return toProfile(configuration, modelEntryId, thinkingEffort)
  }

  #lookupModelEntry(modelEntryId: string | null): ResolvedEntry | null {
    const entry = findEnabledModel(this.#database.connection, modelEntryId, this.#secretCodec)
    if (!entry) return null
    const { resolved } = resolveConfigurationSecrets(entry.configuration, this.#secretResolver, {
      providerLabel: entry.providerDisplayName,
      createError: createModelSelectionError
    })
    return {
      modelEntryId: entry.modelEntryId,
      configuration: toChatProviderConfiguration(
        resolved,
        entry.modelId,
        entry.parameters,
        entry.capabilities
      )
    }
  }
}

export type { ModelsDependencies }
export { Models }
