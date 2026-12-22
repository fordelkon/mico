import * as z from 'zod'

import type {
  ModelEntry,
  ProviderConfiguration,
  ProviderId,
  ProviderLibrary
} from '../../data/schemas/provider'
import {
  ModelDisplayNameSchema,
  ModelParametersSchema,
  ModelProviderSchema,
  ProviderConfigurationSchema,
  ProviderModelIdSchema
} from '../../data/schemas/provider'

const DiscoveredModelSchema = z.object({
  modelId: ProviderModelIdSchema,
  displayName: ModelDisplayNameSchema
})
const AddModelRequestSchema = z.object({
  provider: ModelProviderSchema,
  parameters: ModelParametersSchema.optional(),
  modelId: ProviderModelIdSchema,
  displayName: ModelDisplayNameSchema.optional()
})
const SyncModelsRequestSchema = z.object({
  provider: ModelProviderSchema,
  models: z.array(DiscoveredModelSchema)
})
const TestModelRequestSchema = z.object({
  configuration: ProviderConfigurationSchema,
  parameters: ModelParametersSchema.optional(),
  modelId: ProviderModelIdSchema
})

type AddModelRequest = z.infer<typeof AddModelRequestSchema>
type DiscoveredModel = z.infer<typeof DiscoveredModelSchema>
type SyncModelsRequest = z.infer<typeof SyncModelsRequestSchema>
type TestModelRequest = z.infer<typeof TestModelRequestSchema>

export {
  AddModelRequestSchema,
  DiscoveredModelSchema,
  SyncModelsRequestSchema,
  TestModelRequestSchema
}
export type {
  AddModelRequest,
  DiscoveredModel,
  SyncModelsRequest,
  TestModelRequest,
  ModelEntry,
  ProviderConfiguration,
  ProviderId,
  ProviderLibrary
}
