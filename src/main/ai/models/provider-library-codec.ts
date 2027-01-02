import type { SecretCodec } from '@main/security/secret-vault'
import type {
  CustomProvider,
  ModelCapabilities,
  ModelEntry,
  ModelParameters,
  ModelPricing,
  ProviderConfiguration,
  ProviderSecretHeader
} from '@shared/data/schemas/provider'
import {
  CustomProviderSchema,
  ModelCapabilitiesSchema,
  ModelParametersSchema,
  ModelPricingSchema,
  ProviderHeadersSchema,
  ProviderSecretHeadersSchema
} from '@shared/data/schemas/provider'
import type { SyncModelsRequest } from '@shared/ipc/schemas/providers'

type ProviderRow = {
  id: string
  kind: 'builtin' | 'custom'
  api_format: string | null
  api_key: string | null
  api_key_secret_id: string | null
  base_url: string
  enabled: number
  enabled_order: number | null
  headers: string
  secret_headers: string
  icon: string | null
  max_tokens: number | null
  name: string | null
}

type ProviderModelRow = {
  id: string
  provider_id: string
  model_id: string
  display_name: string
  parameters: string | null
  capabilities: string | null
  pricing: string | null
  enabled: number
  manual: number
  discovery_order: number
  enabled_order: number | null
}

type ProviderLibraryStateRow = {
  id: number
  selected_model_id: string | null
  selected_provider_id: string | null
}

type EnabledModelRow = ProviderRow & {
  model_entry_id: string
  model_id: string
  model_parameters: string | null
  model_capabilities: string | null
}

type ProviderSecretRow = {
  id: string
  name: string | null
  api_key_secret_id: string | null
  secret_headers: string
}

type FastModelCandidateRow = {
  model_entry_id: string
  model_id: string
  provider_id: string
  provider_kind: 'builtin' | 'custom'
  provider_api_format: string | null
  provider_base_url: string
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

/** Returns the selection when it still exists among the given ids, else null. */
function sanitizeSelection(selection: string | null, existingIds: string[]): string | null {
  return selection !== null && existingIds.includes(selection) ? selection : null
}

function toConfiguration(row: ProviderRow, codec?: SecretCodec): ProviderConfiguration {
  const headers = parseHeaders(row.headers)
  const secretHeaders = parseSecretHeaders(row.secret_headers)
  const apiKey = decryptApiKey(row.api_key, codec)
  const enabled = row.enabled !== 0
  const optionalHeaders = Object.keys(headers).length ? headers : undefined
  const optionalSecretHeaders = secretHeaders.length ? secretHeaders : undefined
  switch (row.id) {
    case 'ollama': {
      const configuration: Extract<ProviderConfiguration, { provider: 'ollama' }> = {
        provider: 'ollama',
        baseUrl: row.base_url,
        enabled
      }
      if (optionalHeaders) configuration.headers = optionalHeaders
      if (optionalSecretHeaders) configuration.secretHeaders = optionalSecretHeaders
      return configuration
    }
    case 'openai-responses':
    case 'openai-compatible': {
      const configuration: Extract<
        ProviderConfiguration,
        { provider: 'openai-responses' | 'openai-compatible' }
      > = {
        provider: row.id,
        baseUrl: row.base_url,
        enabled
      }
      if (row.api_key_secret_id) configuration.apiKeySecretId = row.api_key_secret_id
      else if (apiKey) configuration.apiKey = apiKey
      if (optionalHeaders) configuration.headers = optionalHeaders
      if (optionalSecretHeaders) configuration.secretHeaders = optionalSecretHeaders
      return configuration
    }
    case 'anthropic-compatible': {
      const configuration: Extract<ProviderConfiguration, { provider: 'anthropic-compatible' }> = {
        provider: 'anthropic-compatible',
        baseUrl: row.base_url,
        enabled
      }
      if (row.api_key_secret_id) configuration.apiKeySecretId = row.api_key_secret_id
      else if (apiKey) configuration.apiKey = apiKey
      if (optionalHeaders) configuration.headers = optionalHeaders
      if (optionalSecretHeaders) configuration.secretHeaders = optionalSecretHeaders
      if (row.max_tokens !== null) configuration.maxTokens = row.max_tokens
      return configuration
    }
    default:
      throw new Error(`Unknown built-in provider '${row.id}'.`)
  }
}

function toProviderValues(
  configuration: ProviderConfiguration,
  enabledOrder: number | null,
  codec?: SecretCodec
): ProviderRow {
  const apiKeySecretId =
    'apiKeySecretId' in configuration ? (configuration.apiKeySecretId ?? null) : null
  const rawApiKey =
    !apiKeySecretId && 'apiKey' in configuration ? (configuration.apiKey ?? null) : null
  return {
    id: configuration.provider,
    kind: 'builtin',
    api_format: null,
    api_key: encryptApiKey(rawApiKey, codec),
    api_key_secret_id: apiKeySecretId,
    base_url: configuration.baseUrl,
    enabled: configuration.enabled ? 1 : 0,
    enabled_order: enabledOrder,
    headers: JSON.stringify(configuration.headers ?? {}),
    secret_headers: JSON.stringify(configuration.secretHeaders ?? []),
    icon: null,
    max_tokens:
      configuration.provider === 'anthropic-compatible' ? (configuration.maxTokens ?? null) : null,
    name: null
  }
}

function toCustomProvider(row: ProviderRow, codec?: SecretCodec): CustomProvider {
  if (!row.api_format || !row.icon || !row.name)
    throw new Error(`Custom provider '${row.id}' is incomplete.`)
  const apiKey = decryptApiKey(row.api_key, codec)
  const secretHeaders = parseSecretHeaders(row.secret_headers)
  return CustomProviderSchema.parse({
    apiFormat: row.api_format,
    apiKey: row.api_key_secret_id ? undefined : (apiKey ?? undefined),
    apiKeySecretId: row.api_key_secret_id ?? undefined,
    baseUrl: row.base_url,
    enabled: row.enabled !== 0,
    headers: parseHeaders(row.headers),
    secretHeaders: secretHeaders.length ? secretHeaders : undefined,
    icon: row.icon,
    id: row.id,
    name: row.name
  })
}

function toCustomProviderValues(
  provider: CustomProvider,
  enabledOrder: number | null,
  codec?: SecretCodec
): ProviderRow {
  const apiKeySecretId = provider.apiKeySecretId ?? null
  return {
    id: provider.id,
    kind: 'custom',
    api_format: provider.apiFormat,
    api_key: apiKeySecretId ? null : encryptApiKey(provider.apiKey ?? null, codec),
    api_key_secret_id: apiKeySecretId,
    base_url: provider.baseUrl,
    enabled: provider.enabled ? 1 : 0,
    enabled_order: enabledOrder,
    headers: JSON.stringify(provider.headers),
    secret_headers: JSON.stringify(provider.secretHeaders ?? []),
    icon: provider.icon,
    max_tokens: null,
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

function toModelEntry(model: ProviderModelRow): ModelEntry {
  const entry: ModelEntry = {
    id: model.id,
    provider: model.provider_id,
    modelId: model.model_id,
    displayName: model.display_name,
    enabled: model.enabled !== 0
  }
  const parameters = parseParameters(model.parameters)
  if (parameters !== undefined) entry.parameters = parameters
  const capabilities = parseCapabilities(model.capabilities)
  if (capabilities !== undefined) entry.capabilities = capabilities
  const pricing = parsePricing(model.pricing)
  if (pricing !== undefined) entry.pricing = pricing
  if (model.manual !== 0) entry.manual = true
  return entry
}

function sortProviders(providerRows: readonly ProviderRow[]): ProviderRow[] {
  return [...providerRows].sort((left, right) => {
    const leftEnabled = left.enabled !== 0
    const rightEnabled = right.enabled !== 0
    if (leftEnabled && rightEnabled)
      return (
        (left.enabled_order ?? Number.MAX_SAFE_INTEGER) -
        (right.enabled_order ?? Number.MAX_SAFE_INTEGER)
      )
    if (leftEnabled) return -1
    if (rightEnabled) return 1
    return 0
  })
}

function sortModels(models: readonly ProviderModelRow[]): ProviderModelRow[] {
  return [...models].sort((left, right) => {
    if (left.provider_id !== right.provider_id)
      return left.provider_id.localeCompare(right.provider_id)
    const leftEnabled = left.enabled !== 0
    const rightEnabled = right.enabled !== 0
    if (leftEnabled && rightEnabled) return (left.enabled_order ?? 0) - (right.enabled_order ?? 0)
    if (leftEnabled) return -1
    if (rightEnabled) return 1
    return left.discovery_order - right.discovery_order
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

export type {
  EnabledModelRow,
  FastModelCandidateRow,
  ProviderLibraryStateRow,
  ProviderModelRow,
  ProviderRow,
  ProviderSecretRow
}
export {
  buildDiscoveredParameters,
  parseCapabilities,
  parseParameters,
  parseSecretHeaders,
  sanitizeSelection,
  serializeOptionalJson,
  sortModels,
  sortProviders,
  toConfiguration,
  toCustomProvider,
  toCustomProviderValues,
  toModelEntry,
  toProviderValues
}
