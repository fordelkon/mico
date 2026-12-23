import { ModelEntryIdSchema } from '@mico/coding-agent/contracts'
import * as z from 'zod'

const ProviderIdSchema = z.enum([
  'ollama',
  'openai-responses',
  'openai-compatible',
  'anthropic-compatible'
])
const ModelProviderSchema = z.string().trim().min(1)
const ProviderBaseUrlSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    if (!URL.canParse(value)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Enter a valid HTTP or HTTPS base URL.'
      })
      return
    }
    const { protocol } = new URL(value)
    if (protocol !== 'http:' && protocol !== 'https:') {
      ctx.addIssue({
        code: 'custom',
        message: 'Base URL must use HTTP or HTTPS.'
      })
    }
  })
const ProviderApiKeySchema = z.string().trim().min(1)
const ProviderHeadersSchema = z.record(z.string(), z.string())
const ProviderSecretHeaderSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/, 'Enter a valid HTTP header name.'),
  secretId: z.uuid(),
  prefix: z.enum(['', 'Bearer ', 'Basic ']).default('')
})
const ProviderSecretHeadersSchema = z
  .array(ProviderSecretHeaderSchema)
  .max(16)
  .refine(
    (items) => new Set(items.map((item) => item.name.toLowerCase())).size === items.length,
    'Duplicate secret header name.'
  )
const ProviderMaxTokensSchema = z.number().int().positive()
const CustomProviderIdSchema = z.string().trim().min(1)
const CustomProviderIconSchema = z
  .string()
  .regex(
    /^(?:default|cloud|server|terminal|[a-z0-9]+(?:-[a-z0-9]+)*)$/,
    'Custom provider icon must be a supported icon identifier.'
  )
const CustomProviderApiFormatSchema = z.enum([
  'openai-compatible',
  'openai-responses',
  'anthropic-compatible'
])
const CustomProviderBaseSchema = z.object({
  apiFormat: CustomProviderApiFormatSchema,
  apiKey: ProviderApiKeySchema.optional(),
  apiKeySecretId: z.uuid().optional(),
  baseUrl: ProviderBaseUrlSchema,
  enabled: z.boolean().optional(),
  headers: z.record(z.string(), z.string()),
  secretHeaders: ProviderSecretHeadersSchema.optional(),
  icon: CustomProviderIconSchema,
  id: CustomProviderIdSchema,
  name: z.string().trim().min(1)
})
const CustomProviderSchema = CustomProviderBaseSchema.refine(
  ({ apiKey, apiKeySecretId }) => !(apiKey && apiKeySecretId),
  {
    message: 'Choose either a manual API key or a saved secret, not both.',
    path: ['apiKeySecretId']
  }
)
const CustomProviderInputSchema = CustomProviderBaseSchema.omit({ id: true }).refine(
  ({ apiKey, apiKeySecretId }) => !(apiKey && apiKeySecretId),
  {
    message: 'Choose either a manual API key or a saved secret, not both.',
    path: ['apiKeySecretId']
  }
)
const CustomProviderUpdateSchema = CustomProviderBaseSchema.omit({ id: true })
  .partial()
  .refine(({ apiKey, apiKeySecretId }) => !(apiKey && apiKeySecretId), {
    message: 'Choose either a manual API key or a saved secret, not both.',
    path: ['apiKeySecretId']
  })
const ProviderConfigurationSchema = z.discriminatedUnion('provider', [
  z.object({
    provider: z.literal('ollama'),
    baseUrl: ProviderBaseUrlSchema,
    enabled: z.boolean().optional(),
    headers: ProviderHeadersSchema.optional(),
    secretHeaders: ProviderSecretHeadersSchema.optional()
  }),
  z
    .object({
      provider: z.literal('openai-responses'),
      baseUrl: ProviderBaseUrlSchema,
      apiKey: ProviderApiKeySchema.optional(),
      apiKeySecretId: z.uuid().optional(),
      enabled: z.boolean().optional(),
      headers: ProviderHeadersSchema.optional(),
      secretHeaders: ProviderSecretHeadersSchema.optional()
    })
    .refine(({ apiKey, apiKeySecretId }) => !(apiKey && apiKeySecretId), {
      message: 'Choose either a manual API key or a saved secret, not both.',
      path: ['apiKeySecretId']
    }),
  z
    .object({
      provider: z.literal('openai-compatible'),
      baseUrl: ProviderBaseUrlSchema,
      apiKey: ProviderApiKeySchema.optional(),
      apiKeySecretId: z.uuid().optional(),
      enabled: z.boolean().optional(),
      headers: ProviderHeadersSchema.optional(),
      secretHeaders: ProviderSecretHeadersSchema.optional()
    })
    .refine(({ apiKey, apiKeySecretId }) => !(apiKey && apiKeySecretId), {
      message: 'Choose either a manual API key or a saved secret, not both.',
      path: ['apiKeySecretId']
    }),
  z
    .object({
      provider: z.literal('anthropic-compatible'),
      baseUrl: ProviderBaseUrlSchema,
      apiKey: ProviderApiKeySchema.optional(),
      apiKeySecretId: z.uuid().optional(),
      enabled: z.boolean().optional(),
      headers: ProviderHeadersSchema.optional(),
      secretHeaders: ProviderSecretHeadersSchema.optional(),
      maxTokens: ProviderMaxTokensSchema.optional()
    })
    .refine(({ apiKey, apiKeySecretId }) => !(apiKey && apiKeySecretId), {
      message: 'Choose either a manual API key or a saved secret, not both.',
      path: ['apiKeySecretId']
    })
])
const ProviderModelIdSchema = z.string().trim().min(1)
const ModelDisplayNameSchema = z.string().trim().min(1)
const ModelParametersSchema = z
  .object({
    contextWindow: z.number().int().min(2).optional(),
    maxTokens: ProviderMaxTokensSchema.optional(),
    temperature: z.number().min(0).max(2).optional()
  })
  .refine(
    ({ contextWindow, maxTokens }) =>
      contextWindow === undefined || maxTokens === undefined || maxTokens < contextWindow,
    {
      message: 'Set max output below the context window to leave room for input.',
      path: ['maxTokens']
    }
  )
const ModelEntrySchema = z.object({
  id: ModelEntryIdSchema,
  provider: ModelProviderSchema,
  modelId: ProviderModelIdSchema,
  displayName: ModelDisplayNameSchema,
  parameters: ModelParametersSchema.optional(),
  enabled: z.boolean().default(false),
  manual: z.boolean().optional()
})
// Removal drafts can retain selections that main clears before persisting.
const ProviderLibraryDraftSchema = z
  .object({
    configurations: z.array(ProviderConfigurationSchema),
    customProviders: z.array(CustomProviderSchema).default([]),
    enabledProviderIds: z.array(ModelProviderSchema).default([]),
    models: z.array(ModelEntrySchema),
    selectedModelId: ModelEntryIdSchema.nullable(),
    selectedProviderId: ModelProviderSchema.nullable()
  })
  .superRefine(({ customProviders, models }, ctx) => {
    const customFormats = new Map(customProviders.map((item) => [item.id, item.apiFormat]))
    for (let index = 0; index < models.length; index += 1) {
      const model = models[index]
      const format =
        model.provider === 'anthropic-compatible'
          ? 'anthropic-compatible'
          : customFormats.get(model.provider)
      if (
        format === 'anthropic-compatible' &&
        model.parameters?.temperature !== undefined &&
        model.parameters.temperature > 1
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Anthropic-compatible models require temperature between 0 and 1.',
          path: ['models', index, 'parameters', 'temperature']
        })
      }
    }
  })
const ProviderLibrarySchema = ProviderLibraryDraftSchema.refine(
  ({ models, selectedModelId }) =>
    selectedModelId === null || models.some(({ id }) => id === selectedModelId),
  { message: 'Selected model must exist in the library.', path: ['selectedModelId'] }
)

type ModelEntry = z.infer<typeof ModelEntrySchema>
type ModelProvider = z.infer<typeof ModelProviderSchema>
type CustomProvider = z.infer<typeof CustomProviderSchema>
type ProviderConfiguration = z.infer<typeof ProviderConfigurationSchema>
type ProviderSecretHeader = z.infer<typeof ProviderSecretHeaderSchema>
type ProviderId = z.infer<typeof ProviderIdSchema>
type ProviderLibrary = z.infer<typeof ProviderLibrarySchema>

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

export {
  ModelDisplayNameSchema,
  CustomProviderApiFormatSchema,
  CustomProviderIconSchema,
  CustomProviderIdSchema,
  CustomProviderInputSchema,
  CustomProviderSchema,
  CustomProviderUpdateSchema,
  ModelEntrySchema,
  ModelParametersSchema,
  ProviderBaseUrlSchema,
  ProviderApiKeySchema,
  ProviderConfigurationSchema,
  ProviderHeadersSchema,
  ProviderSecretHeaderSchema,
  ProviderSecretHeadersSchema,
  ProviderIdSchema,
  ModelProviderSchema,
  ProviderLibraryDraftSchema,
  ProviderLibrarySchema,
  ProviderMaxTokensSchema,
  ProviderModelIdSchema,
  toBuiltinOllamaConfiguration,
  toCustomProviderConfiguration
}
export type {
  CustomProvider,
  ModelEntry,
  ModelProvider,
  ProviderConfiguration,
  ProviderSecretHeader,
  ProviderId,
  ProviderLibrary
}
