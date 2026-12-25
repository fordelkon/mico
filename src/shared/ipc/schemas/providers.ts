import * as z from 'zod'

import type {
  ModelCapabilities,
  ModelEntry,
  ModelPricing,
  ProviderConfiguration,
  ProviderId,
  ProviderLibrary
} from '../../data/schemas/provider'
import {
  ModelCapabilitiesSchema,
  ModelDisplayNameSchema,
  ModelParametersSchema,
  ModelPricingSchema,
  ModelProviderSchema,
  ProviderConfigurationSchema,
  ProviderMaxTokensSchema,
  ProviderModelIdSchema
} from '../../data/schemas/provider'

const DiscoveredModelSchema = z.object({
  modelId: ProviderModelIdSchema,
  displayName: ModelDisplayNameSchema,
  contextWindow: z.number().int().min(2).optional(),
  maxTokens: ProviderMaxTokensSchema.optional(),
  capabilities: ModelCapabilitiesSchema.optional(),
  pricing: ModelPricingSchema.optional()
})
const AddModelRequestSchema = z
  .object({
    provider: ModelProviderSchema,
    parameters: ModelParametersSchema.optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
    pricing: ModelPricingSchema.optional(),
    modelId: ProviderModelIdSchema,
    displayName: ModelDisplayNameSchema.optional()
  })
  .refine(
    ({ provider, parameters }) =>
      provider !== 'anthropic-compatible' ||
      parameters?.temperature === undefined ||
      parameters.temperature <= 1,
    {
      message: 'Anthropic-compatible models require temperature between 0 and 1.',
      path: ['parameters', 'temperature']
    }
  )
const SyncModelsRequestSchema = z.object({
  provider: ModelProviderSchema,
  models: z.array(DiscoveredModelSchema)
})
const TestModelRequestSchema = z
  .object({
    configuration: ProviderConfigurationSchema,
    parameters: ModelParametersSchema.optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
    modelId: ProviderModelIdSchema
  })
  .refine(
    ({ configuration, parameters }) =>
      configuration.provider !== 'anthropic-compatible' ||
      parameters?.temperature === undefined ||
      parameters.temperature <= 1,
    {
      message: 'Anthropic-compatible models require temperature between 0 and 1.',
      path: ['parameters', 'temperature']
    }
  )
const ProviderTestResultSchema = z.strictObject({
  durationMs: z.number().finite().nonnegative(),
  timeToFirstTokenMs: z.number().finite().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  tokensPerSecond: z.number().finite().nonnegative().optional()
})

type AddModelRequest = z.infer<typeof AddModelRequestSchema>
type DiscoveredModel = z.infer<typeof DiscoveredModelSchema>
type SyncModelsRequest = z.infer<typeof SyncModelsRequestSchema>
type TestModelRequest = z.infer<typeof TestModelRequestSchema>
type ProviderTestResult = z.infer<typeof ProviderTestResultSchema>

export {
  AddModelRequestSchema,
  DiscoveredModelSchema,
  ProviderTestResultSchema,
  SyncModelsRequestSchema,
  TestModelRequestSchema
}
export type {
  AddModelRequest,
  DiscoveredModel,
  ModelCapabilities,
  ModelPricing,
  ProviderTestResult,
  SyncModelsRequest,
  TestModelRequest,
  ModelEntry,
  ProviderConfiguration,
  ProviderId,
  ProviderLibrary
}
