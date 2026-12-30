import { createHash } from 'node:crypto'

import type {
  ChatProvider,
  ChatProviderConfiguration,
  ChatProviderMessage,
  ChatProviderModelParameters,
  DiscoveredModel,
  ModelReasoningCapabilities,
  ProviderTestResult
} from '@mico/ai-providers'
import {
  applyReasoningCapabilityOverrides,
  createChatProvider,
  discoverModels,
  testChatProvider
} from '@mico/ai-providers'
import { ModelSelectionError, type ModelSelection } from '@mico/agent-runtime'
import type { ExecutionProfileSnapshot } from '@mico/protocol'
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
import type { SecretCodec, SecretResolver } from '@main/security/secret-vault'
import { ProviderDatabase } from '@main/data/providers/database'
import {
  addProviderModel,
  encryptStoredApiKeys,
  findEnabledModel,
  listProviderSecretConsumers,
  readLibrary,
  replaceLibrary,
  syncProviderModels
} from './provider-library'
import { ProviderCache, type CreateProvider } from './provider-cache'

type ResolvedEntry = {
  modelEntryId: string
  configuration: ChatProviderConfiguration
}

type FastModelCandidateRow = {
  model_entry_id: string
  model_id: string
  provider_id: string
  provider_kind: 'builtin' | 'custom'
  provider_api_format: string | null
  provider_base_url: string
}

type FastModelSelection = {
  provider: ChatProvider
  configuration: ChatProviderConfiguration
  modelEntryId: string
}

const FAST_TIER_MODEL_RE =
  /(?:^|[-_./:\s])(haiku|mini|flash|nano|fast|lite|small)(?:$|[-_./:\s0-9])/i

function isFastTierModelId(modelId: string): boolean {
  return FAST_TIER_MODEL_RE.test(modelId.trim())
}

function normalizeEndpointUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase()
}

type ModelsDependencies = {
  createId?: () => string
  database?: ProviderDatabase
  getUserDataPath?: () => string
  discoverModels?: (configuration: ProviderConfiguration) => Promise<DiscoveredModel[]>
  testModel?: (
    configuration: ChatProviderConfiguration,
    messages: ChatProviderMessage[]
  ) => Promise<ProviderTestResult | void>
  createChatProvider?: CreateProvider
  secretResolver?: SecretResolver
  secretCodec?: SecretCodec
}

function scrubSecretsFromError(cause: unknown, secrets: readonly string[]): Error {
  const raw = cause instanceof Error ? cause.message : String(cause)
  let message = raw
  for (const secret of secrets) {
    if (secret.length >= 4 && message.includes(secret)) {
      message = message.replaceAll(secret, '[REDACTED]')
    }
  }
  if (cause instanceof Error && message === cause.message) return cause
  const sanitized = new Error(message)
  if (cause instanceof Error) sanitized.name = cause.name
  return sanitized
}

interface ResolvedConfigurationSecrets {
  resolved: ProviderConfiguration
  secretValues: string[]
}

function resolveConfigurationSecrets(
  configuration: ProviderConfiguration,
  secretResolver?: SecretResolver,
  providerLabel?: string
): ResolvedConfigurationSecrets {
  const secretValues: string[] = []
  const label = providerLabel ?? configuration.provider
  const mergedHeaders = { ...configuration.headers }

  if (configuration.secretHeaders?.length) {
    if (!secretResolver) {
      throw new ModelSelectionError(
        `Secrets vault is unavailable for provider “${label}”. Update credentials in Providers settings.`
      )
    }
    for (const item of configuration.secretHeaders) {
      const value = secretResolver.resolve(item.secretId)
      if (!value) {
        throw new ModelSelectionError(
          `A secret referenced by provider “${label}” is missing. Update credentials in Providers settings.`
        )
      }
      secretValues.push(value)
      mergedHeaders[item.name] = `${item.prefix}${value}`
    }
  }

  let resolvedApiKey: string | undefined
  if ('apiKeySecretId' in configuration && configuration.apiKeySecretId) {
    if (!secretResolver) {
      throw new ModelSelectionError(
        `Secrets vault is unavailable for provider “${label}”. Update credentials in Providers settings.`
      )
    }
    const value = secretResolver.resolve(configuration.apiKeySecretId)
    if (!value) {
      throw new ModelSelectionError(
        `The API key secret referenced by provider “${label}” is missing. Update credentials in Providers settings.`
      )
    }
    secretValues.push(value)
    resolvedApiKey = value
  } else if ('apiKey' in configuration && configuration.apiKey) {
    resolvedApiKey = configuration.apiKey
    secretValues.push(configuration.apiKey)
  }

  const hasHeaders = Object.keys(mergedHeaders).length > 0
  switch (configuration.provider) {
    case 'ollama': {
      const next: Extract<ProviderConfiguration, { provider: 'ollama' }> = {
        provider: 'ollama',
        baseUrl: configuration.baseUrl
      }
      if (configuration.enabled !== undefined) next.enabled = configuration.enabled
      if (hasHeaders) next.headers = mergedHeaders
      return { resolved: next, secretValues }
    }
    case 'openai-responses': {
      const next: Extract<ProviderConfiguration, { provider: 'openai-responses' }> = {
        provider: 'openai-responses',
        baseUrl: configuration.baseUrl
      }
      if (configuration.enabled !== undefined) next.enabled = configuration.enabled
      if (resolvedApiKey) next.apiKey = resolvedApiKey
      if (hasHeaders) next.headers = mergedHeaders
      return { resolved: next, secretValues }
    }
    case 'openai-compatible': {
      const next: Extract<ProviderConfiguration, { provider: 'openai-compatible' }> = {
        provider: 'openai-compatible',
        baseUrl: configuration.baseUrl
      }
      if (configuration.enabled !== undefined) next.enabled = configuration.enabled
      if (resolvedApiKey) next.apiKey = resolvedApiKey
      if (hasHeaders) next.headers = mergedHeaders
      return { resolved: next, secretValues }
    }
    case 'anthropic-compatible': {
      const next: Extract<ProviderConfiguration, { provider: 'anthropic-compatible' }> = {
        provider: 'anthropic-compatible',
        baseUrl: configuration.baseUrl
      }
      if (configuration.enabled !== undefined) next.enabled = configuration.enabled
      if (resolvedApiKey) next.apiKey = resolvedApiKey
      if (hasHeaders) next.headers = mergedHeaders
      if (configuration.maxTokens !== undefined) next.maxTokens = configuration.maxTokens
      return { resolved: next, secretValues }
    }
  }
}

function testModelWithMetrics(
  resolveChatProvider: CreateProvider,
  createId: () => string
): (configuration: ChatProviderConfiguration) => Promise<ProviderTestResult> {
  return (configuration) =>
    testChatProvider(configuration, {
      fetch,
      createId,
      createProvider: (config) => resolveChatProvider(config)
    })
}

/** Resolves global and stored model selections without owning session state. */
class Models {
  readonly #createId: () => string
  readonly #database: ProviderDatabase
  readonly #discoverModels: (configuration: ProviderConfiguration) => Promise<DiscoveredModel[]>
  readonly #customTestModel?: NonNullable<ModelsDependencies['testModel']>
  readonly #defaultTestModel: (
    configuration: ChatProviderConfiguration
  ) => Promise<ProviderTestResult>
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
    this.#customTestModel = dependencies.testModel
    this.#defaultTestModel = testModelWithMetrics(createProvider, this.#createId)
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
      this.#secretResolver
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
      this.#secretResolver
    )
    const chatConfig = toChatProviderConfiguration(resolved, modelId, parameters, capabilities)
    const startedAt = performance.now()
    try {
      if (this.#customTestModel) {
        const result = await this.#customTestModel(chatConfig, [
          { role: 'user', parts: [{ type: 'text', text: 'Reply with OK.' }] }
        ])
        return result ?? { durationMs: Math.max(0, performance.now() - startedAt) }
      }
      return await this.#defaultTestModel(chatConfig)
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
  ): FastModelSelection | undefined {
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
    const rows = this.#database.connection
      .prepare<[], FastModelCandidateRow>(
        `SELECT
           m.id AS model_entry_id,
           m.model_id AS model_id,
           p.id AS provider_id,
           p.kind AS provider_kind,
           p.api_format AS provider_api_format,
           p.base_url AS provider_base_url
         FROM provider_models m
         INNER JOIN providers p ON m.provider_id = p.id
         WHERE m.enabled = 1 AND p.enabled = 1
         ORDER BY COALESCE(m.enabled_order, 2147483647) ASC, m.discovery_order ASC, m.id ASC`
      )
      .all()

    const endpointMatches = rows.filter((row) => {
      const protocol = row.provider_kind === 'builtin' ? row.provider_id : row.provider_api_format
      return (
        protocol === activeConfiguration.provider &&
        normalizeEndpointUrl(row.provider_base_url) === targetBaseUrl
      )
    })
    if (endpointMatches.length === 0) return undefined

    const exactActiveRow = endpointMatches.find(
      (row) => row.model_id === activeConfiguration.modelId
    )
    const distinctProviderIds = new Set(endpointMatches.map((row) => row.provider_id))
    let matchedProviderId: string | undefined
    if (exactActiveRow) {
      matchedProviderId = exactActiveRow.provider_id
    } else if (distinctProviderIds.size === 1) {
      matchedProviderId = endpointMatches[0]?.provider_id
    }
    if (!matchedProviderId) return undefined

    const sameProviderFastRows = endpointMatches.filter(
      (row) => row.provider_id === matchedProviderId && isFastTierModelId(row.model_id)
    )
    if (sameProviderFastRows.length === 0) return undefined

    // If the active model itself is already fast-tier, prefer it to preserve prompt cache sharing.
    const orderedCandidates = sameProviderFastRows.sort((left, right) => {
      const leftIsActive = left.model_id === activeConfiguration.modelId ? 0 : 1
      const rightIsActive = right.model_id === activeConfiguration.modelId ? 0 : 1
      return leftIsActive - rightIsActive
    })

    for (const candidate of orderedCandidates) {
      try {
        const entry = this.#lookupModelEntry(candidate.model_entry_id)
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
    const safeConfiguration = { ...configuration }
    if ('apiKey' in safeConfiguration) delete safeConfiguration.apiKey
    // Strip auth/credential header values so rotating a secret never invalidates retry digests.
    if (safeConfiguration.headers) {
      safeConfiguration.headers = redactAuthHeaders(safeConfiguration.headers)
    }
    if (safeConfiguration.parameters?.customHeaders) {
      safeConfiguration.parameters = {
        ...safeConfiguration.parameters,
        customHeaders: redactAuthHeaders(safeConfiguration.parameters.customHeaders)
      }
    }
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
    const entry = findEnabledModel(this.#database.connection, modelEntryId, this.#secretCodec)
    if (!entry) return null
    const { resolved } = resolveConfigurationSecrets(
      entry.configuration,
      this.#secretResolver,
      entry.providerDisplayName
    )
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

function redactAuthHeaders(
  headers: NonNullable<ChatProviderConfiguration['headers']>
): NonNullable<ChatProviderConfiguration['headers']> {
  const entries = Object.entries(headers).map(([key, value]) => {
    const lower = key.toLowerCase()
    const redacted =
      lower === 'authorization' ||
      lower === 'x-api-key' ||
      lower === 'api-key' ||
      lower.includes('token') ||
      lower.includes('secret')
        ? '[REDACTED]'
        : value
    return [key, redacted] as const
  })
  return Object.fromEntries(entries)
}

/**
 * Extracts only wire-affecting model parameters and reasoning overrides into
 * ChatProviderConfiguration so non-wire metadata (pricing, display capability
 * badges like vision/toolCalling) never alters retry digests or evicts cache.
 */
function buildWireParameters(
  parameters: ModelEntry['parameters'],
  capabilities: ModelEntry['capabilities']
): ChatProviderModelParameters | undefined {
  const wire: ChatProviderModelParameters = {}
  if (parameters) {
    Object.assign(wire, parameters)
  }
  if (capabilities?.reasoning !== undefined) {
    wire.reasoningEnabled = capabilities.reasoning
  }
  if (capabilities?.reasoningLevels?.length) {
    wire.reasoningLevels = [...capabilities.reasoningLevels]
  }
  return Object.keys(wire).length > 0 ? wire : undefined
}

function toChatProviderConfiguration(
  configuration: ProviderConfiguration,
  modelId: string,
  parameters: ModelEntry['parameters'],
  capabilities?: ModelEntry['capabilities']
): ChatProviderConfiguration {
  const { enabled: _enabled, secretHeaders: _secretHeaders, ...rest } = configuration
  const wireParameters = buildWireParameters(parameters, capabilities)
  if (rest.provider === 'ollama') {
    const config: Extract<ChatProviderConfiguration, { provider: 'ollama' }> = {
      provider: 'ollama',
      baseUrl: rest.baseUrl,
      modelId
    }
    if (rest.headers) config.headers = rest.headers
    if (wireParameters) config.parameters = wireParameters
    return config
  }
  const { apiKeySecretId: _apiKeySecretId, ...connection } = rest
  const config: ChatProviderConfiguration = { ...connection, modelId }
  if (wireParameters) config.parameters = wireParameters
  return config
}

export type { FastModelSelection, ModelsDependencies }
export { isFastTierModelId, Models }
