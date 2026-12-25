import type { ProviderDatabase } from '@main/data/providers/database'
import { providerLibraryState, providerModels, providers } from '@main/data/providers/schema'
import type { SecretCodec } from '@main/security/secret-vault'
import type {
  CustomProvider,
  ModelCapabilities,
  ModelEntry,
  ModelParameters,
  ModelPricing,
  ProviderConfiguration,
  ProviderLibrary,
  ProviderSecretHeader
} from '@shared/data/schemas/provider'
import {
  CustomProviderSchema,
  ModelCapabilitiesSchema,
  ModelParametersSchema,
  ModelPricingSchema,
  ProviderHeadersSchema,
  ProviderSecretHeadersSchema,
  toCustomProviderConfiguration
} from '@shared/data/schemas/provider'
import type { AddModelRequest, SyncModelsRequest } from '@shared/ipc/schemas/providers'
import type { SecretConsumer } from '@shared/ipc/schemas/secrets'
import { and, eq } from 'drizzle-orm'

function readState(database: ProviderDatabase['db']) {
  return database.select().from(providerLibraryState).where(eq(providerLibraryState.id, 1)).get()
}

function decryptApiKey(stored: string | null, codec?: SecretCodec): string | null {
  if (!stored) return null
  if (!codec) return stored
  try {
    return codec.decrypt(stored)
  } catch {
    // A partial snapshot would replace the encrypted key on the next whole-library save.
    throw new Error('Could not decrypt a provider API key. Unlock your keychain and retry.')
  }
}

function encryptApiKey(value: string | null, codec?: SecretCodec): string | null {
  if (!value) return null
  if (!codec) return value
  return codec.encrypt(value)
}

function encryptStoredApiKeys(database: ProviderDatabase, codec?: SecretCodec): void {
  if (!codec?.isEncryptionAvailable()) return
  const rows = database.db.select().from(providers).all()
  const needsUpdate = rows.filter((row) => row.apiKey && !row.apiKey.startsWith('enc:v1:'))
  if (needsUpdate.length === 0) return
  database.connection.transaction(() => {
    for (const row of needsUpdate) {
      if (!row.apiKey) continue
      database.db
        .update(providers)
        .set({ apiKey: codec.encrypt(row.apiKey) })
        .where(eq(providers.id, row.id))
        .run()
    }
  })()
}

function readLibrary(database: ProviderDatabase['db'], codec?: SecretCodec): ProviderLibrary {
  const state = readState(database)
  const providerRows = database.select().from(providers).all()
  return {
    configurations: providerRows
      .filter(({ kind }) => kind === 'builtin')
      .map((row) => toConfiguration(row, codec)),
    customProviders: providerRows
      .filter(({ kind }) => kind === 'custom')
      .map((row) => toCustomProvider(row, codec)),
    enabledProviderIds: sortProviders(providerRows)
      .filter(({ enabled }) => enabled)
      .map(({ id }) => id),
    models: sortModels(database.select().from(providerModels).all()).map(toModelEntry),
    selectedModelId: state?.selectedModelId ?? null,
    selectedProviderId: state?.selectedProviderId ?? null
  }
}

function replaceLibrary(
  database: ProviderDatabase,
  library: ProviderLibrary,
  codec?: SecretCodec
): void {
  // A removal draft may still reference the provider or model it just removed.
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
  let nextEnabledOrder = 0

  database.connection.transaction(() => {
    database.db.delete(providerModels).run()
    database.db.delete(providers).run()

    const providerRows = [
      ...library.configurations.map((configuration) => ({
        ...toProviderValues(configuration, codec),
        id: configuration.provider,
        kind: 'builtin' as const,
        enabledOrder: enabledProviderOrders.get(configuration.provider) ?? null
      })),
      ...library.customProviders.map((provider) => ({
        ...toCustomProviderValues(provider, codec),
        enabledOrder: enabledProviderOrders.get(provider.id) ?? null
      }))
    ]
    if (providerRows.length) database.db.insert(providers).values(providerRows).run()

    if (library.models.length)
      database.db
        .insert(providerModels)
        .values(
          library.models.map((model, discoveryOrder) => ({
            id: model.id,
            providerId: model.provider,
            modelId: model.modelId,
            displayName: model.displayName,
            parameters: serializeOptionalJson(model.parameters),
            capabilities: serializeOptionalJson(model.capabilities),
            pricing: serializeOptionalJson(model.pricing),
            enabled: model.enabled,
            manual: model.manual ?? false,
            discoveryOrder,
            enabledOrder: model.enabled ? nextEnabledOrder++ : null
          }))
        )
        .run()

    database.db
      .update(providerLibraryState)
      .set({ selectedModelId, selectedProviderId })
      .where(eq(providerLibraryState.id, 1))
      .run()
  })()
}

function syncProviderModels(
  database: ProviderDatabase,
  { models, provider }: SyncModelsRequest,
  createId: () => string
): void {
  database.connection.transaction(() => {
    const existingModels = database.db
      .select()
      .from(providerModels)
      .where(eq(providerModels.providerId, provider))
      .all()
    const existingByModelId = new Map(existingModels.map((model) => [model.modelId, model]))
    const fetchedModelIds = new Set(models.map(({ modelId }) => modelId))
    const selectedId = readState(database.db)?.selectedModelId

    for (const model of existingModels) {
      if (fetchedModelIds.has(model.modelId) || model.manual) continue
      database.db.delete(providerModels).where(eq(providerModels.id, model.id)).run()
      if (model.id === selectedId)
        database.db
          .update(providerLibraryState)
          .set({ selectedModelId: null })
          .where(eq(providerLibraryState.id, 1))
          .run()
    }
    for (const [discoveryOrder, model] of models.entries()) {
      const existing = existingByModelId.get(model.modelId)
      if (existing)
        database.db
          .update(providerModels)
          .set({
            displayName:
              existing.displayName === existing.modelId ? model.displayName : existing.displayName,
            discoveryOrder
          })
          .where(eq(providerModels.id, existing.id))
          .run()
      else {
        const discoveredParameters = buildDiscoveredParameters(model)
        database.db
          .insert(providerModels)
          .values({
            id: createId(),
            providerId: provider,
            modelId: model.modelId,
            displayName: model.displayName,
            parameters: serializeOptionalJson(discoveredParameters),
            capabilities: serializeOptionalJson(model.capabilities),
            pricing: serializeOptionalJson(model.pricing),
            enabled: false,
            manual: false,
            discoveryOrder,
            enabledOrder: null
          })
          .run()
      }
    }
  })()
}

function addProviderModel(
  database: ProviderDatabase['db'],
  model: AddModelRequest,
  createId: () => string
): ModelEntry {
  const providerRow = database
    .select()
    .from(providers)
    .where(eq(providers.id, model.provider))
    .get()
  const format =
    providerRow?.kind === 'custom' ? providerRow.apiFormat : (providerRow?.id ?? model.provider)
  if (
    format === 'anthropic-compatible' &&
    model.parameters?.temperature !== undefined &&
    model.parameters.temperature > 1
  ) {
    throw new Error('Anthropic-compatible models require temperature between 0 and 1.')
  }

  const findEntry = () =>
    database
      .select()
      .from(providerModels)
      .where(
        and(
          eq(providerModels.providerId, model.provider),
          eq(providerModels.modelId, model.modelId)
        )
      )
      .get()
  const existing = findEntry()
  if (existing) return toModelEntry(existing)

  database
    .insert(providerModels)
    .values({
      id: createId(),
      providerId: model.provider,
      modelId: model.modelId,
      displayName: model.displayName ?? model.modelId,
      parameters: serializeOptionalJson(model.parameters),
      capabilities: serializeOptionalJson(model.capabilities),
      pricing: serializeOptionalJson(model.pricing),
      enabled: false,
      manual: true,
      // New manual entries lead the inactive list, making the next activation easy to find.
      discoveryOrder: getFirstDiscoveryOrder(database, model.provider),
      enabledOrder: null
    })
    .run()
  const saved = findEntry()
  if (!saved) throw new Error('Provider model was not saved.')
  return toModelEntry(saved)
}

/** Resolve the global selection or a specific entry in a single query, applying both enablement checks. */
function findEnabledModel(
  database: ProviderDatabase['db'],
  modelEntryId: string | null,
  codec?: SecretCodec
) {
  const query = database
    .select({
      modelEntryId: providerModels.id,
      modelId: providerModels.modelId,
      parameters: providerModels.parameters,
      capabilities: providerModels.capabilities,
      provider: providers
    })
    .from(providerModels)
    .innerJoin(providers, eq(providerModels.providerId, providers.id))
  const enabled = and(eq(providerModels.enabled, true), eq(providers.enabled, true))
  const row =
    modelEntryId === null
      ? query
          .innerJoin(
            providerLibraryState,
            eq(providerLibraryState.selectedModelId, providerModels.id)
          )
          .where(and(eq(providerLibraryState.id, 1), enabled))
          .get()
      : query.where(and(eq(providerModels.id, modelEntryId), enabled)).get()
  if (!row) return null
  return {
    modelEntryId: row.modelEntryId,
    modelId: row.modelId,
    parameters: parseParameters(row.parameters),
    capabilities: parseCapabilities(row.capabilities),
    providerDisplayName: row.provider.name ?? row.provider.id,
    configuration:
      row.provider.kind === 'builtin'
        ? toConfiguration(row.provider, codec)
        : toCustomProviderConfiguration(toCustomProvider(row.provider, codec))
  }
}

function listProviderSecretConsumers(
  database: ProviderDatabase['db'],
  secretId: string
): SecretConsumer[] {
  const rows = database.select().from(providers).all()
  const consumers: SecretConsumer[] = []
  for (const row of rows) {
    const secretHeaders = parseSecretHeaders(row.secretHeaders)
    const referencesSecret =
      row.apiKeySecretId === secretId || secretHeaders.some((item) => item.secretId === secretId)
    if (!referencesSecret) continue
    consumers.push({
      kind: 'provider',
      id: row.id,
      name: row.name ?? (row.id === 'ollama' ? 'Ollama' : row.id)
    })
  }
  return consumers
}

function toConfiguration(
  row: typeof providers.$inferSelect,
  codec?: SecretCodec
): ProviderConfiguration {
  const headers = parseHeaders(row.headers)
  const secretHeaders = parseSecretHeaders(row.secretHeaders)
  const apiKey = decryptApiKey(row.apiKey, codec)
  switch (row.id) {
    case 'ollama': {
      const configuration: Extract<ProviderConfiguration, { provider: 'ollama' }> = {
        provider: 'ollama' as const,
        baseUrl: row.baseUrl,
        enabled: row.enabled
      }
      if (Object.keys(headers).length) configuration.headers = headers
      if (secretHeaders.length) configuration.secretHeaders = secretHeaders
      return configuration
    }
    case 'openai-responses': {
      const configuration: Extract<ProviderConfiguration, { provider: 'openai-responses' }> = {
        provider: 'openai-responses' as const,
        baseUrl: row.baseUrl,
        enabled: row.enabled
      }
      if (row.apiKeySecretId) configuration.apiKeySecretId = row.apiKeySecretId
      else if (apiKey) configuration.apiKey = apiKey
      if (Object.keys(headers).length) configuration.headers = headers
      if (secretHeaders.length) configuration.secretHeaders = secretHeaders
      return configuration
    }
    case 'openai-compatible': {
      const configuration: Extract<ProviderConfiguration, { provider: 'openai-compatible' }> = {
        provider: 'openai-compatible' as const,
        baseUrl: row.baseUrl,
        enabled: row.enabled
      }
      if (row.apiKeySecretId) configuration.apiKeySecretId = row.apiKeySecretId
      else if (apiKey) configuration.apiKey = apiKey
      if (Object.keys(headers).length) configuration.headers = headers
      if (secretHeaders.length) configuration.secretHeaders = secretHeaders
      return configuration
    }
    case 'anthropic-compatible': {
      const configuration: Extract<ProviderConfiguration, { provider: 'anthropic-compatible' }> = {
        provider: 'anthropic-compatible' as const,
        baseUrl: row.baseUrl,
        enabled: row.enabled
      }
      if (row.apiKeySecretId) configuration.apiKeySecretId = row.apiKeySecretId
      else if (apiKey) configuration.apiKey = apiKey
      if (Object.keys(headers).length) configuration.headers = headers
      if (secretHeaders.length) configuration.secretHeaders = secretHeaders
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

function toProviderValues(configuration: ProviderConfiguration, codec?: SecretCodec) {
  const apiKeySecretId =
    'apiKeySecretId' in configuration ? (configuration.apiKeySecretId ?? null) : null
  const rawApiKey =
    !apiKeySecretId && 'apiKey' in configuration ? (configuration.apiKey ?? null) : null
  return {
    apiFormat: null,
    apiKey: encryptApiKey(rawApiKey, codec),
    apiKeySecretId,
    baseUrl: configuration.baseUrl,
    enabled: configuration.enabled ?? false,
    headers: JSON.stringify(configuration.headers ?? {}),
    secretHeaders: JSON.stringify(configuration.secretHeaders ?? []),
    icon: null,
    maxTokens:
      configuration.provider === 'anthropic-compatible' ? (configuration.maxTokens ?? null) : null,
    name: null
  }
}

function toCustomProvider(row: typeof providers.$inferSelect, codec?: SecretCodec): CustomProvider {
  if (!row.apiFormat || !row.icon || !row.name)
    throw new Error(`Custom provider '${row.id}' is incomplete.`)
  const apiKey = decryptApiKey(row.apiKey, codec)
  const secretHeaders = parseSecretHeaders(row.secretHeaders)
  return CustomProviderSchema.parse({
    apiFormat: row.apiFormat,
    apiKey: row.apiKeySecretId ? undefined : (apiKey ?? undefined),
    apiKeySecretId: row.apiKeySecretId ?? undefined,
    baseUrl: row.baseUrl,
    enabled: row.enabled,
    headers: parseHeaders(row.headers),
    secretHeaders: secretHeaders.length ? secretHeaders : undefined,
    icon: row.icon,
    id: row.id,
    name: row.name
  })
}

function toCustomProviderValues(provider: CustomProvider, codec?: SecretCodec) {
  const apiKeySecretId = provider.apiKeySecretId ?? null
  return {
    id: provider.id,
    kind: 'custom' as const,
    apiFormat: provider.apiFormat,
    apiKey: apiKeySecretId ? null : encryptApiKey(provider.apiKey ?? null, codec),
    apiKeySecretId,
    baseUrl: provider.baseUrl,
    enabled: provider.enabled ?? false,
    headers: JSON.stringify(provider.headers),
    secretHeaders: JSON.stringify(provider.secretHeaders ?? []),
    icon: provider.icon,
    maxTokens: null,
    name: provider.name
  }
}

function serializeOptionalJson(
  value: ModelParameters | ModelCapabilities | ModelPricing | undefined
): string | null {
  if (!value) return null
  const definedEntries = Object.entries(value).filter(([, entryValue]) => entryValue !== undefined)
  if (definedEntries.length === 0) return null
  return JSON.stringify(Object.fromEntries(definedEntries))
}

function buildDiscoveredParameters(
  model: SyncModelsRequest['models'][number]
): ModelEntry['parameters'] {
  const candidate: Partial<ModelParameters> = {}
  if (model.contextWindow !== undefined) candidate.contextWindow = model.contextWindow
  if (model.maxTokens !== undefined) candidate.maxTokens = model.maxTokens
  if (Object.keys(candidate).length === 0) return undefined
  const parsed = ModelParametersSchema.safeParse(candidate)
  if (parsed.success) return parsed.data
  if (model.contextWindow !== undefined) {
    const contextOnly = ModelParametersSchema.safeParse({ contextWindow: model.contextWindow })
    return contextOnly.success ? contextOnly.data : undefined
  }
  return undefined
}

function parseParameters(value: string | null): ModelEntry['parameters'] {
  return value === null ? undefined : ModelParametersSchema.parse(JSON.parse(value))
}

function parseCapabilities(value: string | null): ModelEntry['capabilities'] {
  return value === null ? undefined : ModelCapabilitiesSchema.parse(JSON.parse(value))
}

function parsePricing(value: string | null): ModelEntry['pricing'] {
  return value === null ? undefined : ModelPricingSchema.parse(JSON.parse(value))
}

function toModelEntry(model: typeof providerModels.$inferSelect): ModelEntry {
  const entry: ModelEntry = {
    id: model.id,
    provider: model.providerId,
    modelId: model.modelId,
    displayName: model.displayName,
    enabled: model.enabled
  }
  const parameters = parseParameters(model.parameters)
  if (parameters !== undefined) entry.parameters = parameters
  const capabilities = parseCapabilities(model.capabilities)
  if (capabilities !== undefined) entry.capabilities = capabilities
  const pricing = parsePricing(model.pricing)
  if (pricing !== undefined) entry.pricing = pricing
  if (model.manual) entry.manual = true
  return entry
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

function parseSecretHeaders(value: string): ProviderSecretHeader[] {
  try {
    return ProviderSecretHeadersSchema.safeParse(JSON.parse(value)).data ?? []
  } catch {
    return []
  }
}

export {
  addProviderModel,
  encryptStoredApiKeys,
  findEnabledModel,
  listProviderSecretConsumers,
  readLibrary,
  replaceLibrary,
  syncProviderModels
}
