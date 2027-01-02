import { createHash } from 'node:crypto'

import type { SecretResolver } from '@main/security/secret-vault'
import {
  type ChatProvider,
  type ChatProviderConfiguration,
  type ChatProviderModelParameters,
  type ProviderTestResult,
  testChatProvider
} from '@mico/ai-providers'
import { redactSecrets } from '@mico/coding-agent/knowledge'
import type { ExecutionProfileSnapshot } from '@mico/protocol'
import type { ModelEntry, ProviderConfiguration } from '@shared/data/schemas/provider'

const FAST_TIER_MODEL_RE =
  /(?:^|[-_./:\s])(haiku|mini|flash|nano|fast|lite|small)(?:$|[-_./:\s0-9])/i

function isFastTierModelId(modelId: string): boolean {
  return FAST_TIER_MODEL_RE.test(modelId.trim())
}

function normalizeEndpointUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase()
}

function scrubSecretsFromError(cause: unknown, secrets: readonly string[]): Error {
  const raw = cause instanceof Error ? cause.message : String(cause)
  const message = redactSecrets(raw, secrets).text
  if (cause instanceof Error && message === cause.message) return cause
  const sanitized = new Error(message)
  if (cause instanceof Error) sanitized.name = cause.name
  return sanitized
}

interface ResolvedConfigurationSecrets {
  resolved: ProviderConfiguration
  secretValues: string[]
}

interface ResolveConfigurationSecretsOptions {
  providerLabel?: string
  createError?: (message: string) => Error
}

function resolveConfigurationSecrets(
  configuration: ProviderConfiguration,
  secretResolver?: SecretResolver,
  options: ResolveConfigurationSecretsOptions = {}
): ResolvedConfigurationSecrets {
  const createError = options.createError ?? ((message: string) => new Error(message))
  const secretValues: string[] = []
  const label = options.providerLabel ?? configuration.provider
  const mergedHeaders = { ...configuration.headers }

  if (configuration.secretHeaders?.length) {
    if (!secretResolver) {
      throw createError(
        `Secrets vault is unavailable for provider “${label}”. Update credentials in Providers settings.`
      )
    }
    for (const item of configuration.secretHeaders) {
      const value = secretResolver.resolve(item.secretId)
      if (!value) {
        throw createError(
          `A secret referenced by provider “${label}” is missing. Update credentials in Providers settings.`
        )
      }
      secretValues.push(value)
      // Remove any case-insensitive plain duplicate so secret bindings always win on conflict.
      const lowerName = item.name.toLowerCase()
      for (const existingKey of Object.keys(mergedHeaders)) {
        if (existingKey.toLowerCase() === lowerName) {
          delete mergedHeaders[existingKey]
        }
      }
      mergedHeaders[item.name] = `${item.prefix}${value}`
    }
  }

  let resolvedApiKey: string | undefined
  if ('apiKeySecretId' in configuration && configuration.apiKeySecretId) {
    if (!secretResolver) {
      throw createError(
        `Secrets vault is unavailable for provider “${label}”. Update credentials in Providers settings.`
      )
    }
    const value = secretResolver.resolve(configuration.apiKeySecretId)
    if (!value) {
      throw createError(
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

function toProfile(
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

function testModelWithMetrics(
  resolveChatProvider: (configuration: ChatProviderConfiguration) => ChatProvider,
  createId: () => string
): (configuration: ChatProviderConfiguration) => Promise<ProviderTestResult> {
  return (configuration) =>
    testChatProvider(configuration, {
      fetch,
      createId,
      createProvider: (config) => resolveChatProvider(config)
    })
}

export type { ResolveConfigurationSecretsOptions, ResolvedConfigurationSecrets }
export {
  isFastTierModelId,
  normalizeEndpointUrl,
  resolveConfigurationSecrets,
  scrubSecretsFromError,
  testModelWithMetrics,
  toChatProviderConfiguration,
  toProfile
}
