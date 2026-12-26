import type {
  CustomProvider,
  ProviderConfiguration,
  ProviderSecretHeader
} from '@shared/data/schemas/provider'

type ValidationResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string; readonly field?: string }

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const CUSTOM_PROVIDER_ICON_PATTERN = /^(?:default|cloud|server|terminal|[a-z0-9]+(?:-[a-z0-9]+)*)$/
const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/

function isJsonRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return (
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === '[object Object]'
  )
}

function isJsonString(value: JsonValue): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value)
}

function toCustomProviderConfiguration(
  provider: Pick<
    CustomProvider,
    'apiFormat' | 'apiKey' | 'apiKeySecretId' | 'baseUrl' | 'headers' | 'secretHeaders'
  >
): ProviderConfiguration {
  switch (provider.apiFormat) {
    case 'openai-compatible': {
      const configuration: Extract<ProviderConfiguration, { provider: 'openai-compatible' }> = {
        provider: 'openai-compatible',
        baseUrl: provider.baseUrl,
        headers: provider.headers
      }
      if (provider.apiKey) configuration.apiKey = provider.apiKey
      if (provider.apiKeySecretId) configuration.apiKeySecretId = provider.apiKeySecretId
      if (provider.secretHeaders?.length) configuration.secretHeaders = provider.secretHeaders
      return configuration
    }
    case 'openai-responses': {
      const configuration: Extract<ProviderConfiguration, { provider: 'openai-responses' }> = {
        provider: 'openai-responses',
        baseUrl: provider.baseUrl,
        headers: provider.headers
      }
      if (provider.apiKey) configuration.apiKey = provider.apiKey
      if (provider.apiKeySecretId) configuration.apiKeySecretId = provider.apiKeySecretId
      if (provider.secretHeaders?.length) configuration.secretHeaders = provider.secretHeaders
      return configuration
    }
    case 'anthropic-compatible': {
      const configuration: Extract<ProviderConfiguration, { provider: 'anthropic-compatible' }> = {
        provider: 'anthropic-compatible',
        baseUrl: provider.baseUrl,
        headers: provider.headers
      }
      if (provider.apiKey) configuration.apiKey = provider.apiKey
      if (provider.apiKeySecretId) configuration.apiKeySecretId = provider.apiKeySecretId
      if (provider.secretHeaders?.length) configuration.secretHeaders = provider.secretHeaders
      return configuration
    }
  }
}

function toBuiltinOllamaConfiguration(config: {
  baseUrl: string
  headers?: Record<string, string>
  secretHeaders?: ProviderSecretHeader[]
}): Extract<ProviderConfiguration, { provider: 'ollama' }> {
  const configuration: Extract<ProviderConfiguration, { provider: 'ollama' }> = {
    provider: 'ollama',
    baseUrl: config.baseUrl
  }
  if (config.headers && Object.keys(config.headers).length > 0) {
    configuration.headers = config.headers
  }
  if (config.secretHeaders && config.secretHeaders.length > 0) {
    configuration.secretHeaders = config.secretHeaders
  }
  return configuration
}

function validateProviderBaseUrl(raw: string): ValidationResult<string> {
  const trimmed = raw.trim()
  if (!URL.canParse(trimmed)) {
    return { ok: false, error: 'Enter a valid HTTP or HTTPS base URL.' }
  }
  const { protocol } = new URL(trimmed)
  if (protocol !== 'http:' && protocol !== 'https:') {
    return { ok: false, error: 'Base URL must use HTTP or HTTPS.' }
  }
  return { ok: true, data: trimmed }
}

function validateHttpHeaderName(raw: string): ValidationResult<string> {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 128 || !HTTP_HEADER_NAME_PATTERN.test(trimmed)) {
    return { ok: false, error: 'Enter a valid HTTP header name.' }
  }
  return { ok: true, data: trimmed }
}

function validateProviderHeadersJson(raw: string): ValidationResult<Record<string, string>> {
  let parsed: JsonValue
  try {
    // SAFETY: JSON.parse returns a JSON value (primitive, array, or plain object) or throws SyntaxError.
    parsed = JSON.parse(raw) as JsonValue
  } catch {
    return { ok: false, error: 'Custom headers must be valid JSON.' }
  }
  if (!isJsonRecord(parsed)) {
    return { ok: false, error: 'Custom headers must be valid JSON mapping strings to strings.' }
  }
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (!isJsonString(value)) {
      return { ok: false, error: 'Custom headers must be valid JSON mapping strings to strings.' }
    }
    result[key] = value
  }
  return { ok: true, data: result }
}

function validateProviderSecretHeader(input: {
  name: string
  secretId: string
  prefix: ProviderSecretHeader['prefix']
}): ValidationResult<ProviderSecretHeader> {
  const nameCheck = validateHttpHeaderName(input.name)
  if (!nameCheck.ok) return nameCheck
  if (!isUuid(input.secretId)) {
    return { ok: false, error: 'Select a saved secret.' }
  }
  if (input.prefix !== '' && input.prefix !== 'Bearer ' && input.prefix !== 'Basic ') {
    return { ok: false, error: 'Select a valid header prefix.' }
  }
  return {
    ok: true,
    data: { name: nameCheck.data, secretId: input.secretId, prefix: input.prefix }
  }
}

function validateSecretName(raw: string): ValidationResult<string> {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { ok: false, error: 'Enter a secret name.' }
  if (trimmed.length > 64) {
    return { ok: false, error: 'Secret name must be 64 characters or fewer.' }
  }
  if (!SECRET_NAME_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error:
        'Start with a letter or underscore. Use only letters, numbers, periods, hyphens, or underscores.'
    }
  }
  return { ok: true, data: trimmed }
}

function validateSecretValue(raw: string): ValidationResult<string> {
  if (raw.length === 0) return { ok: false, error: 'Enter a secret value.' }
  if (raw.length > 8192) return { ok: false, error: 'Secret value is too large.' }
  return { ok: true, data: raw }
}

function validateCustomProviderInput(
  input: Omit<CustomProvider, 'id'>
): ValidationResult<Omit<CustomProvider, 'id'>> {
  const name = input.name.trim()
  if (!name) return { ok: false, error: 'Provider name is required.' }

  const baseUrlCheck = validateProviderBaseUrl(input.baseUrl)
  if (!baseUrlCheck.ok) return baseUrlCheck

  if (!CUSTOM_PROVIDER_ICON_PATTERN.test(input.icon)) {
    return { ok: false, error: 'Custom provider icon must be a supported icon identifier.' }
  }

  const apiKey = input.apiKey !== undefined ? input.apiKey.trim() : undefined
  if (input.apiKey !== undefined && !apiKey) {
    return { ok: false, error: 'Enter a valid API key.' }
  }
  if (input.apiKeySecretId !== undefined && !isUuid(input.apiKeySecretId)) {
    return { ok: false, error: 'Select a valid saved secret.' }
  }
  if (apiKey && input.apiKeySecretId) {
    return { ok: false, error: 'Choose either a manual API key or a saved secret, not both.' }
  }

  return {
    ok: true,
    data: {
      ...input,
      name,
      baseUrl: baseUrlCheck.data,
      apiKey,
      apiKeySecretId: input.apiKeySecretId
    }
  }
}

function validateCustomProviderUpdate(
  updates: Partial<Omit<CustomProvider, 'id'>>
): ValidationResult<Partial<Omit<CustomProvider, 'id'>>> {
  const next: Partial<Omit<CustomProvider, 'id'>> = { ...updates }
  if (updates.name !== undefined) {
    const trimmed = updates.name.trim()
    if (!trimmed) return { ok: false, error: 'Provider name is required.' }
    next.name = trimmed
  }
  if (updates.baseUrl !== undefined) {
    const baseUrlCheck = validateProviderBaseUrl(updates.baseUrl)
    if (!baseUrlCheck.ok) return baseUrlCheck
    next.baseUrl = baseUrlCheck.data
  }
  if (updates.icon !== undefined && !CUSTOM_PROVIDER_ICON_PATTERN.test(updates.icon)) {
    return { ok: false, error: 'Custom provider icon must be a supported icon identifier.' }
  }
  if (updates.apiKey !== undefined) {
    const trimmed = updates.apiKey.trim()
    if (!trimmed) return { ok: false, error: 'Enter a valid API key.' }
    next.apiKey = trimmed
  }
  if (updates.apiKeySecretId !== undefined && !isUuid(updates.apiKeySecretId)) {
    return { ok: false, error: 'Select a valid saved secret.' }
  }
  if (next.apiKey && next.apiKeySecretId) {
    return { ok: false, error: 'Choose either a manual API key or a saved secret, not both.' }
  }
  if (updates.secretHeaders !== undefined) {
    if (updates.secretHeaders.length > 16) {
      return { ok: false, error: 'Up to 16 secret headers are supported per provider.' }
    }
    const seen = new Set<string>()
    const validated: ProviderSecretHeader[] = []
    for (const item of updates.secretHeaders) {
      const checked = validateProviderSecretHeader(item)
      if (!checked.ok) return checked
      const lower = checked.data.name.toLowerCase()
      if (seen.has(lower)) return { ok: false, error: 'Duplicate secret header name.' }
      seen.add(lower)
      validated.push(checked.data)
    }
    next.secretHeaders = validated
  }
  return { ok: true, data: next }
}

export {
  isJsonRecord,
  isJsonString,
  toBuiltinOllamaConfiguration,
  toCustomProviderConfiguration,
  validateCustomProviderInput,
  validateCustomProviderUpdate,
  validateHttpHeaderName,
  validateProviderBaseUrl,
  validateProviderHeadersJson,
  validateProviderSecretHeader,
  validateSecretName,
  validateSecretValue,
  type JsonValue,
  type ValidationResult
}
