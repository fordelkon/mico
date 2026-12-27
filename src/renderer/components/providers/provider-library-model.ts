import type {
  CustomProvider,
  ModelEntry,
  ModelProvider,
  ProviderLibrary as PersistedProviderLibrary,
  ProviderSecretHeader
} from '@shared/data/schemas/provider'
import type { AddModelRequest, DiscoveredModel } from '@shared/ipc/schemas/providers'

type ProviderEndpointDraft = {
  apiKey: string
  apiKeySecretId?: string
  baseUrl: string
  enabled: boolean
  headers?: Record<string, string>
  secretHeaders?: ProviderSecretHeader[]
}

type CatalogModel = {
  parameters?: ModelEntry['parameters']
  capabilities?: ModelEntry['capabilities']
  pricing?: ModelEntry['pricing']
  enabled: boolean
  manual?: boolean
  id: string
  modelId: string
  name: string
  providerId: ModelProvider
}

type ProviderCatalog = {
  configurations: Record<ModelProvider, ProviderEndpointDraft>
  customProviders: CustomProvider[]
  enabledProviderIds: ModelProvider[]
  enabledModelIds: string[]
  models: CatalogModel[]
  selectedModelId: string | null
  selectedProviderId: ModelProvider | null
}

type ModelEntryUpdates = {
  displayName?: ModelEntry['displayName']
  parameters?: ModelEntry['parameters']
  capabilities?: ModelEntry['capabilities']
  pricing?: ModelEntry['pricing']
}

type ProviderLibraryActions = {
  addCustomProvider: (provider: Omit<CustomProvider, 'id'>) => Promise<CustomProvider>
  addModel: (model: AddModelRequest) => Promise<void>
  removeModel: (modelId: string) => Promise<void>
  updateModel: (id: string, updates: ModelEntryUpdates) => Promise<void>
  commitProviderDrafts: () => Promise<void>
  retryLoad: () => void
  flushLibrary: () => Promise<void>
  removeCustomProvider: (providerId: ModelProvider) => Promise<void>
  selectModel: (modelId: string) => Promise<void>
  selectProvider: (providerId: ModelProvider | null) => Promise<void>
  setModelsEnabled: (updates: ReadonlyArray<{ id: string; enabled: boolean }>) => Promise<void>
  syncModels: (
    providerId: ModelProvider,
    models: DiscoveredModel[],
    isCurrent?: () => boolean
  ) => Promise<void>
  toggleModel: (model: CatalogModel, enabled: boolean) => Promise<void>
  updateConfiguration: (providerId: ModelProvider, configuration: ProviderEndpointDraft) => void
  updateCustomProvider: (
    providerId: ModelProvider,
    updates: Partial<Omit<CustomProvider, 'id'>>
  ) => void
}

type ProviderLibraryState = {
  isLoaded: boolean
  /** Copy shown when the initial catalog load fails; null once loaded. */
  loadError: string | null
  saveError: string | null
  library: ProviderCatalog
}

const CONFIGURATION_SAVE_DELAY_MS = 150

const initialLibrary: PersistedProviderLibrary = {
  configurations: [{ provider: 'ollama', baseUrl: 'http://localhost:11434', enabled: false }],
  customProviders: [],
  enabledProviderIds: [],
  models: [],
  selectedModelId: null,
  selectedProviderId: null
}

const unavailable = async (): Promise<never> => {
  throw new Error('Provider library is unavailable.')
}

const defaultProviderLibraryActions: ProviderLibraryActions = {
  addCustomProvider: unavailable,
  addModel: async () => undefined,
  removeModel: unavailable,
  updateModel: unavailable,
  commitProviderDrafts: async () => undefined,
  retryLoad: () => undefined,
  flushLibrary: async () => undefined,
  removeCustomProvider: unavailable,
  selectModel: async () => undefined,
  selectProvider: async () => undefined,
  setModelsEnabled: unavailable,
  syncModels: unavailable,
  toggleModel: unavailable,
  updateConfiguration: () => undefined,
  updateCustomProvider: () => undefined
}

type DerivedModelsCacheEntry = {
  readonly models: CatalogModel[]
  readonly enabledModelIds: string[]
}

const derivedModelsCache = new WeakMap<
  PersistedProviderLibrary['models'],
  DerivedModelsCacheEntry
>()

function deriveCatalogModels(models: PersistedProviderLibrary['models']): DerivedModelsCacheEntry {
  const cached = derivedModelsCache.get(models)
  if (cached) return cached

  const catalogModels: CatalogModel[] = []
  const enabledModelIds: string[] = []
  for (const {
    displayName,
    enabled,
    manual,
    id,
    modelId,
    provider,
    parameters,
    capabilities,
    pricing
  } of models) {
    const entry: CatalogModel = {
      enabled,
      manual,
      id,
      modelId,
      parameters,
      name: displayName || modelId,
      providerId: provider
    }
    if (capabilities !== undefined) entry.capabilities = capabilities
    if (pricing !== undefined) entry.pricing = pricing
    catalogModels.push(entry)
    if (enabled) enabledModelIds.push(id)
  }

  const derived: DerivedModelsCacheEntry = {
    models: catalogModels,
    enabledModelIds
  }
  derivedModelsCache.set(models, derived)
  return derived
}

function updateEnabledProviderIds(
  current: ModelProvider[],
  providerId: ModelProvider,
  enabled: boolean | undefined
): ModelProvider[] {
  const present = current.includes(providerId)
  if (enabled) {
    return present ? current : [...current, providerId]
  }
  return present ? current.filter((id) => id !== providerId) : current
}

/**
 * The one derivation from the persisted shape to the catalog view the UI
 * consumes. Mutations happen on the persisted state, so the catalog can never
 * drift into a shape that saveLibrary would not accept back.
 */
function toProviderCatalog(next: PersistedProviderLibrary): ProviderCatalog {
  const builtinOllama = next.configurations.find(({ provider }) => provider === 'ollama')
  const configurations: ProviderCatalog['configurations'] = {
    ollama: {
      apiKey: '',
      baseUrl: builtinOllama?.baseUrl ?? 'http://localhost:11434',
      enabled: builtinOllama?.enabled ?? false,
      headers: builtinOllama?.headers,
      secretHeaders: builtinOllama?.secretHeaders
    }
  }
  for (const provider of next.customProviders) {
    configurations[provider.id] = {
      apiKey: provider.apiKey ?? '',
      apiKeySecretId: provider.apiKeySecretId,
      baseUrl: provider.baseUrl,
      enabled: provider.enabled ?? false,
      headers: provider.headers,
      secretHeaders: provider.secretHeaders
    }
  }
  const derivedModels = deriveCatalogModels(next.models)
  return {
    configurations,
    customProviders: next.customProviders,
    enabledProviderIds: next.enabledProviderIds ?? [
      ...next.configurations.filter(({ enabled }) => enabled).map(({ provider }) => provider),
      ...next.customProviders.filter(({ enabled }) => enabled).map(({ id }) => id)
    ],
    models: derivedModels.models,
    enabledModelIds: derivedModels.enabledModelIds,
    selectedModelId: next.selectedModelId ?? null,
    selectedProviderId: next.selectedProviderId ?? null
  }
}

function applyConfigurationUpdate(
  current: PersistedProviderLibrary,
  providerId: ModelProvider,
  configuration: ProviderEndpointDraft
): PersistedProviderLibrary {
  return {
    ...current,
    configurations: current.configurations.map((entry) => {
      if (entry.provider !== providerId) return entry
      const nextEntry = {
        ...entry,
        baseUrl: configuration.baseUrl,
        enabled: configuration.enabled
      }
      if (configuration.headers !== undefined) {
        if (Object.keys(configuration.headers).length > 0) {
          nextEntry.headers = configuration.headers
        } else {
          delete nextEntry.headers
        }
      }
      if (configuration.secretHeaders !== undefined) {
        if (configuration.secretHeaders.length > 0) {
          nextEntry.secretHeaders = configuration.secretHeaders
        } else {
          delete nextEntry.secretHeaders
        }
      }
      return nextEntry
    }),
    customProviders: current.customProviders.map((provider) =>
      provider.id === providerId
        ? { ...provider, baseUrl: configuration.baseUrl, enabled: configuration.enabled }
        : provider
    ),
    enabledProviderIds: updateEnabledProviderIds(
      current.enabledProviderIds,
      providerId,
      configuration.enabled
    )
  }
}

function applyAddCustomProvider(
  current: PersistedProviderLibrary,
  customProvider: CustomProvider
): PersistedProviderLibrary {
  return {
    ...current,
    customProviders: [...current.customProviders, customProvider],
    enabledProviderIds: customProvider.enabled
      ? updateEnabledProviderIds(current.enabledProviderIds, customProvider.id, true)
      : current.enabledProviderIds
  }
}

function applyRemoveModel(
  current: PersistedProviderLibrary,
  modelId: string
): PersistedProviderLibrary {
  return {
    ...current,
    models: current.models.filter((item) => item.id !== modelId),
    selectedModelId: current.selectedModelId === modelId ? null : current.selectedModelId
  }
}

function applyUpdateModel(
  current: PersistedProviderLibrary,
  id: string,
  updates: ModelEntryUpdates
): PersistedProviderLibrary {
  return {
    ...current,
    models: current.models.map((item) => {
      if (item.id !== id) return item
      const next: ModelEntry = { ...item }
      if (updates.displayName !== undefined) next.displayName = updates.displayName
      if ('parameters' in updates) {
        if (updates.parameters === undefined) delete next.parameters
        else next.parameters = updates.parameters
      }
      if ('capabilities' in updates) {
        if (updates.capabilities === undefined) delete next.capabilities
        else next.capabilities = updates.capabilities
      }
      if ('pricing' in updates) {
        if (updates.pricing === undefined) delete next.pricing
        else next.pricing = updates.pricing
      }
      return next
    })
  }
}

function applyUpdateCustomProvider(
  current: PersistedProviderLibrary,
  providerId: ModelProvider,
  updates: Partial<Omit<CustomProvider, 'id'>>
): PersistedProviderLibrary {
  const customProviders = current.customProviders.map((item) => {
    if (item.id !== providerId) return item
    const merged: CustomProvider = { ...item, ...updates }
    if (updates.apiKeySecretId) {
      delete merged.apiKey
    } else if (updates.apiKey) {
      delete merged.apiKeySecretId
    }
    return merged
  })
  const enabled = customProviders.find(({ id }) => id === providerId)?.enabled
  return {
    ...current,
    customProviders,
    enabledProviderIds: updateEnabledProviderIds(current.enabledProviderIds, providerId, enabled)
  }
}

function applySetModelsEnabled(
  current: PersistedProviderLibrary,
  updates: ReadonlyArray<{ id: string; enabled: boolean }>
): PersistedProviderLibrary {
  const byId = new Map(updates.map((entry) => [entry.id, entry.enabled]))
  return {
    ...current,
    models: current.models.map((item) => {
      const nextEnabled = byId.get(item.id)
      return nextEnabled === undefined ? item : { ...item, enabled: nextEnabled }
    })
  }
}

function applyRemoveCustomProvider(
  current: PersistedProviderLibrary,
  providerId: ModelProvider
): PersistedProviderLibrary {
  return {
    ...current,
    customProviders: current.customProviders.filter((provider) => provider.id !== providerId),
    models: current.models.filter((model) => model.provider !== providerId)
  }
}

export {
  applyAddCustomProvider,
  applyConfigurationUpdate,
  applyRemoveCustomProvider,
  applyRemoveModel,
  applySetModelsEnabled,
  applyUpdateCustomProvider,
  applyUpdateModel,
  type CatalogModel,
  CONFIGURATION_SAVE_DELAY_MS,
  defaultProviderLibraryActions,
  initialLibrary,
  type ModelEntryUpdates,
  type ProviderCatalog,
  type ProviderEndpointDraft,
  type ProviderLibraryActions,
  type ProviderLibraryState,
  toProviderCatalog
}
