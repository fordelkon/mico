import type { ThinkingEffort } from '@mico/protocol'
import type { DiscoverableProviderId } from './provider'

type ModelCapabilitiesMetadata = {
  vision?: boolean
  toolCalling?: boolean
  reasoning?: boolean
  reasoningLevels?: ThinkingEffort[]
}

type ModelPricingMetadata = {
  inputPerMTok?: number
  outputPerMTok?: number
  cacheReadPerMTok?: number
  cacheWritePerMTok?: number
}

type DiscoveredModel = {
  modelId: string
  displayName: string
  contextWindow?: number
  maxTokens?: number
  capabilities?: ModelCapabilitiesMetadata
  pricing?: ModelPricingMetadata
}

type ModelDiscoveryInput = {
  provider: DiscoverableProviderId
  baseUrl: string
  apiKey?: string
  headers?: Record<string, string>
  signal?: AbortSignal
}

type ModelDiscoveryDependencies = { fetch?: typeof fetch }

export type {
  DiscoveredModel,
  ModelCapabilitiesMetadata,
  ModelDiscoveryDependencies,
  ModelDiscoveryInput,
  ModelPricingMetadata
}
