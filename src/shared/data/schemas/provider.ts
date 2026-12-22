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
const CustomProviderSchema = z.object({
  apiFormat: CustomProviderApiFormatSchema,
  apiKey: ProviderApiKeySchema.optional(),
  baseUrl: ProviderBaseUrlSchema,
  enabled: z.boolean().optional(),
  headers: z.record(z.string(), z.string()),
  icon: CustomProviderIconSchema,
  id: CustomProviderIdSchema,
  name: z.string().trim().min(1)
})
const ProviderConfigurationSchema = z.discriminatedUnion('provider', [
  z.object({
    provider: z.literal('ollama'),
    baseUrl: ProviderBaseUrlSchema,
    enabled: z.boolean().optional(),
    headers: ProviderHeadersSchema.optional()
  }),
  z.object({
    provider: z.literal('openai-responses'),
    baseUrl: ProviderBaseUrlSchema,
    apiKey: ProviderApiKeySchema.optional(),
    enabled: z.boolean().optional(),
    headers: ProviderHeadersSchema.optional()
  }),
  z.object({
    provider: z.literal('openai-compatible'),
    baseUrl: ProviderBaseUrlSchema,
    apiKey: ProviderApiKeySchema.optional(),
    enabled: z.boolean().optional(),
    headers: ProviderHeadersSchema.optional()
  }),
  z.object({
    provider: z.literal('anthropic-compatible'),
    baseUrl: ProviderBaseUrlSchema,
    apiKey: ProviderApiKeySchema.optional(),
    enabled: z.boolean().optional(),
    headers: ProviderHeadersSchema.optional(),
    maxTokens: ProviderMaxTokensSchema.optional()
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
  enabled: z.boolean().default(false)
})
// Removal drafts can retain selections that main clears before persisting.
const ProviderLibraryDraftSchema = z.object({
  configurations: z.array(ProviderConfigurationSchema),
  customProviders: z.array(CustomProviderSchema).default([]),
  enabledProviderIds: z.array(ModelProviderSchema).default([]),
  models: z.array(ModelEntrySchema),
  selectedModelId: ModelEntryIdSchema.nullable(),
  selectedProviderId: ModelProviderSchema.nullable()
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
type ProviderId = z.infer<typeof ProviderIdSchema>
type ProviderLibrary = z.infer<typeof ProviderLibrarySchema>

function toCustomProviderConfiguration(
  provider: Pick<CustomProvider, 'apiFormat' | 'apiKey' | 'baseUrl' | 'headers'>
): ProviderConfiguration {
  switch (provider.apiFormat) {
    case 'openai-compatible': {
      const configuration: Extract<ProviderConfiguration, { provider: 'openai-compatible' }> = {
        provider: 'openai-compatible',
        baseUrl: provider.baseUrl,
        headers: provider.headers
      }
      if (provider.apiKey) configuration.apiKey = provider.apiKey
      return configuration
    }
    case 'openai-responses': {
      const configuration: Extract<ProviderConfiguration, { provider: 'openai-responses' }> = {
        provider: 'openai-responses',
        baseUrl: provider.baseUrl,
        headers: provider.headers
      }
      if (provider.apiKey) configuration.apiKey = provider.apiKey
      return configuration
    }
    case 'anthropic-compatible': {
      const configuration: Extract<ProviderConfiguration, { provider: 'anthropic-compatible' }> = {
        provider: 'anthropic-compatible',
        baseUrl: provider.baseUrl,
        headers: provider.headers
      }
      if (provider.apiKey) configuration.apiKey = provider.apiKey
      return configuration
    }
  }
}

export {
  ModelDisplayNameSchema,
  CustomProviderApiFormatSchema,
  CustomProviderIconSchema,
  CustomProviderIdSchema,
  CustomProviderSchema,
  ModelEntrySchema,
  ModelParametersSchema,
  ProviderBaseUrlSchema,
  ProviderApiKeySchema,
  ProviderConfigurationSchema,
  ProviderHeadersSchema,
  ProviderIdSchema,
  ModelProviderSchema,
  ProviderLibraryDraftSchema,
  ProviderLibrarySchema,
  ProviderMaxTokensSchema,
  ProviderModelIdSchema,
  toCustomProviderConfiguration
}
export type {
  CustomProvider,
  ModelEntry,
  ModelProvider,
  ProviderConfiguration,
  ProviderId,
  ProviderLibrary
}
