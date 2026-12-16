import { createHash } from 'node:crypto'

import type {
  ChatProvider,
  ChatProviderConfiguration,
  ChatProviderMessage,
  DiscoveredModel,
  ModelReasoningCapabilities
} from '@mico/ai-providers'
import { createChatProvider, discoverModels } from '@mico/ai-providers'
import { ModelSelectionError, type ModelSelection } from '@mico/coding-agent'
import type { ExecutionProfileSnapshot } from '@mico/coding-agent/contracts'
import type {
  CustomProvider,
  ModelEntry,
  ProviderConfiguration,
  ProviderLibrary
} from '@shared/data/schemas/provider'
import {
  CustomProviderSchema,
  ProviderHeadersSchema,
  toCustomProviderConfiguration
} from '@shared/data/schemas/provider'
import type {
  AddModelRequest,
  SyncModelsRequest,
  TestModelRequest
} from '@shared/ipc/schemas/providers'
import { and, eq } from 'drizzle-orm'
import * as z from 'zod'
import { ProviderDatabase } from '@main/data/provider-database'
import { providerLibraryState, providerModels, providers } from '@main/data/provider-schema'

const MAX_CACHED_PROVIDERS = 32

type ResolvedProvider = Pick<ChatProvider, 'getModelCapabilities' | 'stream'>
type ResolvedEntry = {
  modelEntryId: string
  configuration: ChatProviderConfiguration
}
type JsonValue = boolean | JsonObject | JsonValue[] | null | number | string
type JsonObject = { [key: string]: JsonValue }

type ModelsDependencies = {
  createId?: () => string
  database?: ProviderDatabase
  discoverModels?: (configuration: ProviderConfiguration) => Promise<DiscoveredModel[]>
  testModel?: (
    configuration: ChatProviderConfiguration,
    messages: ChatProviderMessage[]
  ) => Promise<void>
  createChatProvider?: (configuration: ChatProviderConfiguration) => ResolvedProvider
}

/**
 * Proves a model can respond by consuming one complete provider stream.
 */
function testModelByStreaming(
  resolveChatProvider: (configuration: ChatProviderConfiguration) => ResolvedProvider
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

/**
 * The models module's public surface: SQLite provider library CRUD, pointed
 * model-entry lookup, bounded LRU provider caching, and pure selection —
 * turning a stored execution profile or the global selection into the provider,
 * configuration, and model entry backing a request. It depends on no session or
 * conversation state, so callers bring their own stored profiles and decide
 * what happens with the resulting selection.
 */
class Models {
  readonly #createId: () => string
  readonly #database: ProviderDatabase
  readonly #discoverModels: (configuration: ProviderConfiguration) => Promise<DiscoveredModel[]>
  readonly #createChatProvider: (configuration: ChatProviderConfiguration) => ResolvedProvider
  readonly #testModel: NonNullable<ModelsDependencies['testModel']>
  readonly #cachedProviders = new Map<string, ResolvedProvider>()

  constructor(dependencies: ModelsDependencies = {}) {
    this.#createId = dependencies.createId ?? (() => crypto.randomUUID())
    this.#database = dependencies.database ?? new ProviderDatabase()
    this.#discoverModels = dependencies.discoverModels ?? discoverModels
    this.#createChatProvider = dependencies.createChatProvider ?? createChatProvider
    this.#testModel = dependencies.testModel ?? testModelByStreaming(this.#createChatProvider)
  }

  async initialize(): Promise<void> {
    await this.#database.initialize()
  }

  close(): void {
    this.#cachedProviders.clear()
    this.#database.close()
  }

  getLibrary(): ProviderLibrary {
    const database = this.#database.db
    const state = database
      .select()
      .from(providerLibraryState)
      .where(eq(providerLibraryState.id, 1))
      .get()
    const providerRows = database.select().from(providers).all()
    return {
      configurations: providerRows.filter(({ kind }) => kind === 'builtin').map(toConfiguration),
      customProviders: providerRows.filter(({ kind }) => kind === 'custom').map(toCustomProvider),
      enabledProviderIds: sortProviders(providerRows)
        .filter(({ enabled }) => enabled)
        .map(({ id }) => id),
      models: sortModels(database.select().from(providerModels).all()).map(toModelEntry),
      selectedModelId: state?.selectedModelId ?? null,
      selectedProviderId: state?.selectedProviderId ?? null
    }
  }

  async saveLibrary(library: ProviderLibrary): Promise<ProviderLibrary> {
    const database = this.#database
    // Selections are sanitized here, at the single write path: a snapshot may
    // arrive with a selection that its own removal already invalidated.
    const selectedProviderId = sanitizeSelection(library.selectedProviderId, [
      ...library.configurations.map(({ provider }) => provider),
      ...library.customProviders.map(({ id }) => id)
    ])
    const selectedModelId = sanitizeSelection(
      library.selectedModelId,
      library.models.map(({ id }) => id)
    )
    const enabledProviderOrders = new Map(
      library.enabledProviderIds.map((providerId, index) => [providerId, index])
    )
    const modelOrders = new Map<string, number>()
    const enabledModelOrders = new Map<string, number>()
    for (const [index, model] of library.models.entries()) {
      modelOrders.set(model.id, index)
      if (model.enabled) enabledModelOrders.set(model.id, enabledModelOrders.size)
    }

    database.connection.transaction(() => {
      database.db.delete(providerModels).run()
      database.db.delete(providers).run()

      const providerRows = [
        ...library.configurations.map((configuration) => ({
          ...toProviderValues(configuration),
          id: configuration.provider,
          kind: 'builtin' as const,
          enabledOrder: enabledProviderOrders.get(configuration.provider) ?? null
        })),
        ...library.customProviders.map((provider) => ({
          ...toCustomProviderValues(provider),
          enabledOrder: enabledProviderOrders.get(provider.id) ?? null
        }))
      ]
      if (providerRows.length) database.db.insert(providers).values(providerRows).run()

      if (library.models.length)
        database.db
          .insert(providerModels)
          .values(
            library.models.map((model) => ({
              id: model.id,
              providerId: model.provider,
              modelId: model.modelId,
              displayName: model.displayName,
              enabled: model.enabled,
              discoveryOrder: modelOrders.get(model.id) ?? 0,
              enabledOrder: enabledModelOrders.get(model.id) ?? null
            }))
          )
          .run()

      database.db
        .update(providerLibraryState)
        .set({ selectedModelId, selectedProviderId })
        .where(eq(providerLibraryState.id, 1))
        .run()
    })()

    return this.getLibrary()
  }

  async discoverModels(configuration: ProviderConfiguration): Promise<DiscoveredModel[]> {
    return this.#discoverModels(configuration)
  }

  async syncModels({ models, provider }: SyncModelsRequest): Promise<void> {
    const database = this.#database
    database.connection.transaction(() => {
      const existingModels = database.db
        .select()
        .from(providerModels)
        .where(eq(providerModels.providerId, provider))
        .all()
      const existingByModelId = new Map(existingModels.map((model) => [model.modelId, model]))
      const fetchedModelIds = new Set(models.map(({ modelId }) => modelId))

      for (const model of existingModels) {
        if (!fetchedModelIds.has(model.modelId))
          database.db.delete(providerModels).where(eq(providerModels.id, model.id)).run()
      }
      for (const [discoveryOrder, model] of models.entries()) {
        const existing = existingByModelId.get(model.modelId)
        if (existing)
          database.db
            .update(providerModels)
            .set({ displayName: model.displayName, discoveryOrder })
            .where(eq(providerModels.id, existing.id))
            .run()
        else
          database.db
            .insert(providerModels)
            .values({
              id: this.#createId(),
              providerId: provider,
              modelId: model.modelId,
              displayName: model.displayName,
              enabled: false,
              discoveryOrder,
              enabledOrder: null
            })
            .run()
      }
      const state = database.db
        .select()
        .from(providerLibraryState)
        .where(eq(providerLibraryState.id, 1))
        .get()
      if (
        state?.selectedModelId &&
        existingModels.some(({ id }) => id === state.selectedModelId) &&
        !existingModels.some(
          ({ id, modelId }) => id === state.selectedModelId && fetchedModelIds.has(modelId)
        )
      )
        database.db
          .update(providerLibraryState)
          .set({ selectedModelId: null })
          .where(eq(providerLibraryState.id, 1))
          .run()
    })()
  }

  async addModel(model: AddModelRequest): Promise<ModelEntry> {
    const database = this.#database.db
    const existing = database
      .select()
      .from(providerModels)
      .where(
        and(
          eq(providerModels.providerId, model.provider),
          eq(providerModels.modelId, model.modelId)
        )
      )
      .get()
    if (existing) return toModelEntry(existing)

    database
      .insert(providerModels)
      .values({
        id: this.#createId(),
        providerId: model.provider,
        modelId: model.modelId,
        displayName: model.displayName ?? model.modelId,
        enabled: false,
        // New manual entries lead the inactive list, making the next activation easy to find.
        discoveryOrder: getFirstDiscoveryOrder(database, model.provider),
        enabledOrder: null
      })
      .run()
    const saved = database
      .select()
      .from(providerModels)
      .where(
        and(
          eq(providerModels.providerId, model.provider),
          eq(providerModels.modelId, model.modelId)
        )
      )
      .get()
    if (!saved) throw new Error('Provider model was not saved.')
    return toModelEntry(saved)
  }

  async testModel({ configuration, modelId }: TestModelRequest): Promise<void> {
    await this.#testModel(toChatProviderConfiguration(configuration, { modelId }), [
      { role: 'user', parts: [{ type: 'text', text: 'Reply with OK.' }] }
    ])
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
    const resolved = storedProfile
      ? this.#lookupModelEntry(storedProfile.modelEntryId)
      : this.#lookupSelectedModel()
    if (!resolved) throw new ModelSelectionError()
    return {
      provider: this.#getOrCreateProvider(resolved.configuration),
      configuration: resolved.configuration,
      modelEntryId: resolved.modelEntryId
    }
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
    return {
      provider: this.#getOrCreateProvider(resolved.configuration),
      configuration: resolved.configuration,
      modelEntryId: profile.modelEntryId
    }
  }

  getCapabilities(modelEntryId?: string | null): Promise<ModelReasoningCapabilities | null> {
    const resolved =
      modelEntryId != null
        ? modelEntryId
          ? this.#lookupModelEntry(modelEntryId)
          : null
        : this.#lookupSelectedModel()
    if (!resolved) return Promise.resolve(null)
    return this.#getOrCreateProvider(resolved.configuration).getModelCapabilities()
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

  #lookupModelEntry(modelEntryId: string): ResolvedEntry | null {
    const row = this.#database.db
      .select({
        modelEntryId: providerModels.id,
        modelId: providerModels.modelId,
        provider: providers
      })
      .from(providerModels)
      .innerJoin(providers, eq(providerModels.providerId, providers.id))
      .where(
        and(
          eq(providerModels.id, modelEntryId),
          eq(providerModels.enabled, true),
          eq(providers.enabled, true)
        )
      )
      .get()
    if (!row) return null
    return {
      modelEntryId: row.modelEntryId,
      configuration: rowToChatConfiguration(row.provider, row.modelId)
    }
  }

  #lookupSelectedModel(): ResolvedEntry | null {
    const row = this.#database.db
      .select({
        modelEntryId: providerModels.id,
        modelId: providerModels.modelId,
        provider: providers
      })
      .from(providerLibraryState)
      .innerJoin(providerModels, eq(providerLibraryState.selectedModelId, providerModels.id))
      .innerJoin(providers, eq(providerModels.providerId, providers.id))
      .where(
        and(
          eq(providerLibraryState.id, 1),
          eq(providerModels.enabled, true),
          eq(providers.enabled, true)
        )
      )
      .get()
    if (!row) return null
    return {
      modelEntryId: row.modelEntryId,
      configuration: rowToChatConfiguration(row.provider, row.modelId)
    }
  }

  #getOrCreateProvider(configuration: ChatProviderConfiguration): ResolvedProvider {
    const key = hashConfiguration(configuration)
    const cached = this.#cachedProviders.get(key)
    if (cached) {
      this.#cachedProviders.delete(key)
      this.#cachedProviders.set(key, cached)
      return cached
    }
    const provider = this.#createChatProvider(configuration)
    if (this.#cachedProviders.size >= MAX_CACHED_PROVIDERS) {
      const oldestKey = this.#cachedProviders.keys().next().value
      if (oldestKey !== undefined) this.#cachedProviders.delete(oldestKey)
    }
    this.#cachedProviders.set(key, provider)
    return provider
  }
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (Object.prototype.toString.call(value) === '[object Object]') {
    // SAFETY: JsonValue permits objects only through JsonObject.
    const object = value as JsonObject
    return `{${Object.entries(object)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function hashConfiguration(configuration: ChatProviderConfiguration): string {
  const json = z.json().parse(JSON.parse(JSON.stringify(configuration)))
  return createHash('sha256').update(canonicalJson(json)).digest('hex')
}

function rowToChatConfiguration(
  providerRow: typeof providers.$inferSelect,
  modelId: string
): ChatProviderConfiguration {
  const providerConfig =
    providerRow.kind === 'builtin'
      ? toConfiguration(providerRow)
      : toCustomProviderConfiguration(toCustomProvider(providerRow))
  return toChatProviderConfiguration(providerConfig, { modelId })
}

function toConfiguration(row: typeof providers.$inferSelect): ProviderConfiguration {
  const headers = parseHeaders(row.headers)
  switch (row.id) {
    case 'ollama': {
      const configuration: Extract<ProviderConfiguration, { provider: 'ollama' }> = {
        provider: 'ollama' as const,
        baseUrl: row.baseUrl,
        enabled: row.enabled
      }
      if (Object.keys(headers).length) configuration.headers = headers
      return configuration
    }
    case 'openai-responses': {
      const configuration: Extract<ProviderConfiguration, { provider: 'openai-responses' }> = {
        provider: 'openai-responses' as const,
        baseUrl: row.baseUrl,
        enabled: row.enabled
      }
      if (row.apiKey) configuration.apiKey = row.apiKey
      if (Object.keys(headers).length) configuration.headers = headers
      return configuration
    }
    case 'openai-compatible': {
      const configuration: Extract<ProviderConfiguration, { provider: 'openai-compatible' }> = {
        provider: 'openai-compatible' as const,
        baseUrl: row.baseUrl,
        enabled: row.enabled
      }
      if (row.apiKey) configuration.apiKey = row.apiKey
      if (Object.keys(headers).length) configuration.headers = headers
      return configuration
    }
    case 'anthropic-compatible': {
      const configuration: Extract<ProviderConfiguration, { provider: 'anthropic-compatible' }> = {
        provider: 'anthropic-compatible' as const,
        baseUrl: row.baseUrl,
        enabled: row.enabled
      }
      if (row.apiKey) configuration.apiKey = row.apiKey
      if (Object.keys(headers).length) configuration.headers = headers
      if (row.maxTokens !== null) configuration.maxTokens = row.maxTokens
      return configuration
    }
    default:
      throw new Error(`Unknown built-in provider '${row.id}'.`)
  }
}

/** Returns the selection when it still exists among the given ids, else null. */
function sanitizeSelection(selection: string | null, existingIds: string[]): string | null {
  return selection !== null && existingIds.includes(selection) ? selection : null
}

function toProviderValues(configuration: ProviderConfiguration) {
  return {
    apiFormat: null,
    apiKey: 'apiKey' in configuration ? (configuration.apiKey ?? null) : null,
    baseUrl: configuration.baseUrl,
    enabled: configuration.enabled ?? false,
    headers: JSON.stringify(configuration.headers ?? {}),
    icon: null,
    maxTokens:
      configuration.provider === 'anthropic-compatible' ? (configuration.maxTokens ?? null) : null,
    name: null
  }
}

function toCustomProvider(row: typeof providers.$inferSelect): CustomProvider {
  if (!row.apiFormat || !row.icon || !row.name)
    throw new Error(`Custom provider '${row.id}' is incomplete.`)
  return CustomProviderSchema.parse({
    apiFormat: row.apiFormat,
    apiKey: row.apiKey ?? undefined,
    baseUrl: row.baseUrl,
    enabled: row.enabled,
    headers: parseHeaders(row.headers),
    icon: row.icon,
    id: row.id,
    name: row.name
  })
}

function toCustomProviderValues(provider: CustomProvider) {
  return {
    id: provider.id,
    kind: 'custom' as const,
    apiFormat: provider.apiFormat,
    apiKey: provider.apiKey ?? null,
    baseUrl: provider.baseUrl,
    enabled: provider.enabled ?? false,
    headers: JSON.stringify(provider.headers),
    icon: provider.icon,
    maxTokens: null,
    name: provider.name
  }
}

function toModelEntry(model: typeof providerModels.$inferSelect): ModelEntry {
  return {
    id: model.id,
    provider: model.providerId,
    modelId: model.modelId,
    displayName: model.displayName,
    enabled: model.enabled
  }
}

function getFirstDiscoveryOrder(database: ProviderDatabase['db'], providerId: string): number {
  const discoveryOrders = database
    .select({ discoveryOrder: providerModels.discoveryOrder })
    .from(providerModels)
    .where(eq(providerModels.providerId, providerId))
    .all()
  return Math.min(0, ...discoveryOrders.map(({ discoveryOrder }) => discoveryOrder)) - 1
}

function sortProviders(providerRows: Array<typeof providers.$inferSelect>) {
  return [...providerRows].sort((left, right) => {
    if (left.enabled && right.enabled)
      return (
        (left.enabledOrder ?? Number.MAX_SAFE_INTEGER) -
        (right.enabledOrder ?? Number.MAX_SAFE_INTEGER)
      )
    if (left.enabled) return -1
    if (right.enabled) return 1
    return 0
  })
}

function sortModels(models: Array<typeof providerModels.$inferSelect>) {
  return [...models].sort((left, right) => {
    if (left.providerId !== right.providerId) return left.providerId.localeCompare(right.providerId)
    if (left.enabled && right.enabled) return (left.enabledOrder ?? 0) - (right.enabledOrder ?? 0)
    if (left.enabled) return -1
    if (right.enabled) return 1
    return left.discoveryOrder - right.discoveryOrder
  })
}

function parseHeaders(value: string): Record<string, string> {
  try {
    return ProviderHeadersSchema.safeParse(JSON.parse(value)).data ?? {}
  } catch {
    return {}
  }
}

function toChatProviderConfiguration(
  configuration: ProviderConfiguration,
  model: Pick<ModelEntry, 'modelId'>
): ChatProviderConfiguration {
  const { enabled: _enabled, ...connection } = configuration
  return { ...connection, modelId: model.modelId }
}

export type { ModelsDependencies }
export { Models }
