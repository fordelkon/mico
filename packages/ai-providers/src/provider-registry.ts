import * as z from 'zod'
import { createAnthropicHeaders } from './adapters/anthropic-auth'
import { createAnthropicCompatibleProvider } from './adapters/anthropic-compatible'
import { createOllamaProvider } from './adapters/ollama'
import { createOpenAICompatibleProvider } from './adapters/openai-compatible'
import { createOpenAIResponsesProvider } from './adapters/openai-responses'
import {
  type ChatProvider,
  type ChatProviderConfiguration,
  type ChatProviderDependencies,
  type DiscoverableProviderId,
  type ModelCapabilitiesMetadata,
  type ModelDiscoveryInput,
  type ModelPricingMetadata,
  THINKING_EFFORTS,
  type ThinkingEffort
} from './provider/contracts'
import {
  normalizeAnthropicToolCallId,
  normalizeOpenAIResponsesToolCallId,
  normalizeOpenAIToolCallId
} from './replay/identifiers'
import type { TransformMessagesOptions } from './replay/transform-messages'
import { getNativeApiUrl, getVersionedApiUrl, getVersionedSiblingApiUrl } from './transport/url'

type ModelCandidate = {
  modelId?: string
  displayName?: string
  contextWindow?: number
  maxTokens?: number
  capabilities?: ModelCapabilitiesMetadata
  pricing?: ModelPricingMetadata
}

const ModelStringSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1))
  .optional()
  .catch(undefined)

const PositiveIntSchema = z.number().int().positive().optional().catch(undefined)

const NumericValueSchema = z
  .union([
    z.number().finite(),
    z
      .string()
      .trim()
      .min(1)
      .transform((value) => Number(value))
      .pipe(z.number().finite())
  ])
  .optional()
  .catch(undefined)

function toPerMTok(rawPerToken: number | undefined): number | undefined {
  if (rawPerToken === undefined || rawPerToken < 0) return undefined
  const perMillion = Math.round(rawPerToken * 1_000_000 * 10_000) / 10_000
  return perMillion >= 0 && perMillion <= 100_000 ? perMillion : undefined
}

function toDirectPerMTok(raw: number | undefined): number | undefined {
  if (raw === undefined || raw < 0 || raw > 100_000) return undefined
  return Math.round(raw * 10_000) / 10_000
}

const OpenAIModelItemSchema = z.object({
  id: ModelStringSchema,
  display_name: ModelStringSchema,
  name: ModelStringSchema,
  context_length: PositiveIntSchema,
  context_window: PositiveIntSchema,
  max_model_len: PositiveIntSchema,
  max_completion_tokens: PositiveIntSchema,
  max_output_tokens: PositiveIntSchema,
  top_provider: z
    .object({
      context_length: PositiveIntSchema,
      max_completion_tokens: PositiveIntSchema
    })
    .nullable()
    .optional()
    .catch(undefined),
  architecture: z
    .object({
      modality: z.string().optional().catch(undefined),
      input_modalities: z.array(z.string()).optional().catch(undefined)
    })
    .nullable()
    .optional()
    .catch(undefined),
  supported_parameters: z.array(z.string()).optional().catch(undefined),
  supported_reasoning_levels: z.array(z.string()).optional().catch(undefined),
  reasoning_levels: z.array(z.string()).optional().catch(undefined),
  capabilities: z
    .object({
      vision: z.boolean().optional().catch(undefined),
      tool_calling: z.boolean().optional().catch(undefined),
      function_calling: z.boolean().optional().catch(undefined),
      reasoning: z.boolean().optional().catch(undefined),
      supported_reasoning_levels: z.array(z.string()).optional().catch(undefined),
      reasoning_levels: z.array(z.string()).optional().catch(undefined)
    })
    .nullable()
    .optional()
    .catch(undefined),
  pricing: z
    .object({
      prompt: NumericValueSchema,
      completion: NumericValueSchema,
      input_cache_read: NumericValueSchema,
      input_cache_write: NumericValueSchema,
      inputPerMTok: NumericValueSchema,
      outputPerMTok: NumericValueSchema,
      cacheReadPerMTok: NumericValueSchema,
      cacheWritePerMTok: NumericValueSchema
    })
    .nullable()
    .optional()
    .catch(undefined)
})

function parseReasoningLevels(raw: readonly string[] | undefined): ThinkingEffort[] | undefined {
  if (!raw?.length) return undefined
  const seen = new Set(raw.map((level) => level.trim().toLowerCase()))
  const ordered = THINKING_EFFORTS.filter((effort) => seen.has(effort))
  return ordered.length > 0 ? ordered : undefined
}

function extractDiscoveredMetadata(item: z.infer<typeof OpenAIModelItemSchema>): ModelCandidate {
  const candidate: ModelCandidate = {
    modelId: item.id,
    displayName: item.display_name ?? item.name
  }

  const contextWindow =
    item.context_length ??
    item.context_window ??
    item.max_model_len ??
    item.top_provider?.context_length
  const maxTokens =
    item.top_provider?.max_completion_tokens ?? item.max_completion_tokens ?? item.max_output_tokens
  if (contextWindow !== undefined && contextWindow >= 2) candidate.contextWindow = contextWindow
  if (maxTokens !== undefined && (contextWindow === undefined || maxTokens < contextWindow)) {
    candidate.maxTokens = maxTokens
  }

  const caps: ModelCapabilitiesMetadata = {}
  const inputModalities = item.architecture?.input_modalities?.map((m) => m.toLowerCase()) ?? []
  const modalityText = item.architecture?.modality?.toLowerCase() ?? ''
  if (
    item.capabilities?.vision === true ||
    inputModalities.includes('image') ||
    modalityText.includes('image')
  ) {
    caps.vision = true
  }
  const params = new Set((item.supported_parameters ?? []).map((p) => p.toLowerCase()))
  if (
    item.capabilities?.tool_calling === true ||
    item.capabilities?.function_calling === true ||
    params.has('tools') ||
    params.has('functions')
  ) {
    caps.toolCalling = true
  }
  const reasoningLevels =
    parseReasoningLevels(item.supported_reasoning_levels) ??
    parseReasoningLevels(item.reasoning_levels) ??
    parseReasoningLevels(item.capabilities?.supported_reasoning_levels) ??
    parseReasoningLevels(item.capabilities?.reasoning_levels)
  if (
    item.capabilities?.reasoning === true ||
    params.has('reasoning') ||
    params.has('include_reasoning') ||
    params.has('reasoning_effort') ||
    (reasoningLevels !== undefined && item.capabilities?.reasoning !== false)
  ) {
    caps.reasoning = true
  }
  if (reasoningLevels && item.capabilities?.reasoning !== false) {
    caps.reasoningLevels = reasoningLevels
  }
  if (Object.keys(caps).length > 0) candidate.capabilities = caps

  if (item.pricing) {
    const pricing: ModelPricingMetadata = {}
    const input = toDirectPerMTok(item.pricing.inputPerMTok) ?? toPerMTok(item.pricing.prompt)
    const output = toDirectPerMTok(item.pricing.outputPerMTok) ?? toPerMTok(item.pricing.completion)
    const cacheRead =
      toDirectPerMTok(item.pricing.cacheReadPerMTok) ?? toPerMTok(item.pricing.input_cache_read)
    const cacheWrite =
      toDirectPerMTok(item.pricing.cacheWritePerMTok) ?? toPerMTok(item.pricing.input_cache_write)
    if (input !== undefined) pricing.inputPerMTok = input
    if (output !== undefined) pricing.outputPerMTok = output
    if (cacheRead !== undefined) pricing.cacheReadPerMTok = cacheRead
    if (cacheWrite !== undefined) pricing.cacheWritePerMTok = cacheWrite
    if (Object.keys(pricing).length > 0) candidate.pricing = pricing
  }

  return candidate
}

const OllamaModelsSchema = z
  .object({ models: z.array(z.object({ name: ModelStringSchema })).catch([]) })
  .transform(({ models }) => models.map(({ name }) => ({ modelId: name })))
const OpenAIModelsSchema = z
  .object({
    data: z.array(OpenAIModelItemSchema).catch([])
  })
  .transform(({ data }) => data.map(extractDiscoveredMetadata))

function createModelParser(schema: z.ZodType<ModelCandidate[]>) {
  return async (response: Response): Promise<ModelCandidate[]> => {
    const payload: unknown = await response.json()
    const parsed = schema.safeParse(payload)
    return parsed.success ? parsed.data : []
  }
}

function getBearerHeaders(
  apiKey: string | undefined,
  customHeaders: Record<string, string> | undefined
): Headers {
  const headers = new Headers()
  if (apiKey) headers.set('authorization', `Bearer ${apiKey}`)
  for (const [name, value] of Object.entries(customHeaders ?? {})) headers.set(name, value)
  return headers
}

/** The protocol chat endpoint of each provider, appended beneath the configured base URL. */
const chatEndpoints = {
  'openai-responses': 'responses',
  'openai-compatible': 'chat/completions',
  'anthropic-compatible': 'messages',
  ollama: 'api/chat'
} satisfies Record<DiscoverableProviderId, string>

function getChatUrl(provider: DiscoverableProviderId, baseUrl: string): string {
  // Ollama serves its chat protocol on native /api paths and never receives
  // the conventional /v1 fallback the OpenAI-style roots get.
  return provider === 'ollama'
    ? getNativeApiUrl(baseUrl, chatEndpoints[provider])
    : getVersionedApiUrl(baseUrl, chatEndpoints[provider])
}

/**
 * One descriptor per provider: the single home for its protocol endpoints,
 * discovery request shape, and adapter factory. The chat factory and model
 * discovery both consume this table instead of re-encoding provider knowledge.
 */
type ChatProviderDescriptor<C extends ChatProviderConfiguration = ChatProviderConfiguration> = {
  displayName: string
  /** Protocol-specific ID restrictions. Ollama can replay the original IDs. */
  normalizeToolCallId: TransformMessagesOptions['normalizeToolCallId']
  /** Model-list request for discovery, including the single 401 auth retry when supported. */
  planModelDiscovery: (input: ModelDiscoveryInput) => {
    url: string
    headers: Headers
    retryHeaders: Headers | null
  }
  /** Parses the native model-list payload; malformed entries are skipped by the caller. */
  parseModels: (response: Response) => Promise<ModelCandidate[]>
  createProvider: (configuration: C, dependencies: ChatProviderDependencies) => ChatProvider
}

type ProviderDescriptorTable = {
  'openai-responses': ChatProviderDescriptor<
    Extract<ChatProviderConfiguration, { provider: 'openai-responses' }>
  >
  'openai-compatible': ChatProviderDescriptor<
    Extract<ChatProviderConfiguration, { provider: 'openai-compatible' }>
  >
  'anthropic-compatible': ChatProviderDescriptor<
    Extract<ChatProviderConfiguration, { provider: 'anthropic-compatible' }>
  >
  ollama: ChatProviderDescriptor<Extract<ChatProviderConfiguration, { provider: 'ollama' }>>
}

const providerDescriptors = {
  'openai-responses': {
    displayName: 'OpenAI Responses',
    normalizeToolCallId: normalizeOpenAIResponsesToolCallId,
    planModelDiscovery: (input) => ({
      url: getVersionedSiblingApiUrl(input.baseUrl, chatEndpoints['openai-responses'], 'models'),
      headers: getBearerHeaders(input.apiKey, input.headers),
      retryHeaders: null
    }),
    parseModels: createModelParser(OpenAIModelsSchema),
    createProvider: (configuration, dependencies) =>
      createOpenAIResponsesProvider(
        configuration,
        dependencies,
        getChatUrl('openai-responses', configuration.baseUrl)
      )
  },
  'openai-compatible': {
    displayName: 'OpenAI-compatible',
    normalizeToolCallId: normalizeOpenAIToolCallId,
    planModelDiscovery: (input) => ({
      url: getVersionedSiblingApiUrl(input.baseUrl, chatEndpoints['openai-compatible'], 'models'),
      headers: getBearerHeaders(input.apiKey, input.headers),
      retryHeaders: null
    }),
    parseModels: createModelParser(OpenAIModelsSchema),
    createProvider: (configuration, dependencies) =>
      createOpenAICompatibleProvider(
        configuration,
        dependencies,
        getChatUrl('openai-compatible', configuration.baseUrl)
      )
  },
  'anthropic-compatible': {
    displayName: 'Anthropic-compatible',
    normalizeToolCallId: normalizeAnthropicToolCallId,
    planModelDiscovery: (input) => ({
      url: getVersionedSiblingApiUrl(
        input.baseUrl,
        chatEndpoints['anthropic-compatible'],
        'models'
      ),
      headers: createAnthropicHeaders(input.apiKey, input.headers),
      // A gateway that accepts x-api-key can also accept bearer; discovery
      // retries once with bearer authentication after a 401.
      retryHeaders: input.apiKey
        ? createAnthropicHeaders(input.apiKey, input.headers, 'bearer')
        : null
    }),
    parseModels: createModelParser(OpenAIModelsSchema),
    createProvider: (configuration, dependencies) =>
      createAnthropicCompatibleProvider(
        configuration,
        dependencies,
        getChatUrl('anthropic-compatible', configuration.baseUrl)
      )
  },
  ollama: {
    displayName: 'Ollama',
    normalizeToolCallId: undefined,
    planModelDiscovery: (input) => ({
      url: getNativeApiUrl(input.baseUrl, 'api/tags'),
      headers: getBearerHeaders(input.apiKey, input.headers),
      retryHeaders: null
    }),
    parseModels: createModelParser(OllamaModelsSchema),
    createProvider: (configuration, dependencies) =>
      createOllamaProvider(configuration, dependencies, getChatUrl('ollama', configuration.baseUrl))
  }
} satisfies ProviderDescriptorTable

export type { ChatProviderDescriptor, ModelCandidate }
export { providerDescriptors }
