import {
  type JsonObject,
  type ModelReasoningCapabilities,
  THINKING_EFFORTS,
  type ThinkingEffort,
  type ThinkingSelection
} from '@mico/protocol'
import type { ChatProviderMessage, ChatProviderTool, ChatToolChoice } from './messages'
import type { ProviderPerformanceMetrics, ProviderStreamPart } from './stream'

type CacheRetention = 'none' | 'short' | 'long'

type ChatProviderConnection =
  | {
      provider: 'openai-responses'
      baseUrl: string
      modelId: string
      apiKey?: string
      headers?: Record<string, string>
    }
  | {
      provider: 'openai-compatible'
      baseUrl: string
      modelId: string
      apiKey?: string
      headers?: Record<string, string>
    }
  | {
      provider: 'anthropic-compatible'
      baseUrl: string
      modelId: string
      apiKey?: string
      headers?: Record<string, string>
      maxTokens?: number
    }
  | {
      provider: 'ollama'
      baseUrl: string
      modelId: string
      headers?: Record<string, string>
    }

type ChatProviderModelParameters = {
  contextWindow?: number
  maxTokens?: number
  temperature?: number
  topP?: number
  topK?: number
  frequencyPenalty?: number
  presencePenalty?: number
  stopSequences?: string[]
  seed?: number
  useMaxCompletionTokens?: boolean
  thinkingBudget?: number
  reasoningEnabled?: boolean
  reasoningLevels?: ThinkingEffort[]
  customHeaders?: Record<string, string>
  extraBody?: JsonObject
}

type ChatProviderConfiguration = ChatProviderConnection & {
  parameters?: ChatProviderModelParameters
}

type DiscoverableProviderId = ChatProviderConfiguration['provider']

type ChatProviderDependencies = {
  fetch: typeof fetch
  createId: () => string
}

type ChatProviderStreamInput = {
  cacheRetention?: CacheRetention
  collectPerformanceMetrics?: boolean
  customHeaders?: Record<string, string>
  extraBody?: JsonObject
  frequencyPenalty?: number
  maxTokens?: number
  messages: ChatProviderMessage[]
  presencePenalty?: number
  seed?: number
  sessionId?: string
  stopSequences?: string[]
  temperature?: number
  thinkingBudget?: number
  toolChoice?: ChatToolChoice
  tools?: readonly ChatProviderTool[]
  topK?: number
  topP?: number
  thinkingEffort?: ThinkingSelection
  useMaxCompletionTokens?: boolean
  signal?: AbortSignal
  onPerformanceMetrics?: (metrics: ProviderPerformanceMetrics) => void
}

type ProviderProtocolCapabilities = {
  readonly thinkingMode: 'none' | 'budget' | 'adaptive'
  readonly supportsStatefulContinuation: boolean
  readonly continuationRequiresOriginalToolCallIds: boolean
}

type ChatProvider = {
  readonly provider?: DiscoverableProviderId
  readonly modelId?: string
  readonly getProtocolCapabilities?: () => ProviderProtocolCapabilities
  getModelCapabilities: (signal?: AbortSignal) => Promise<ModelReasoningCapabilities | null>
  stream: (input: ChatProviderStreamInput) => Promise<AsyncIterable<ProviderStreamPart>>
}

// Adapters without a per-model capability endpoint expose a stable five-level
// preference and learn unsupported native values at runtime.
const OPTIMISTIC_THINKING_EFFORTS: readonly ThinkingSelection[] = ['none', ...THINKING_EFFORTS]

function getOptimisticThinkingCapabilities(): ModelReasoningCapabilities {
  return {
    availability: 'unknown',
    selectableEfforts: [...OPTIMISTIC_THINKING_EFFORTS],
    defaultEffort: 'medium'
  }
}

function isNegotiatedThinkingSelection(
  selection: ThinkingSelection
): selection is Exclude<ThinkingSelection, 'default' | 'auto'> {
  return selection !== 'default' && selection !== 'auto'
}

function isExplicitThinkingEffort(
  selection: ThinkingSelection
): selection is Exclude<ThinkingSelection, 'default' | 'none' | 'auto'> {
  return selection !== 'default' && selection !== 'none' && selection !== 'auto'
}

export type {
  CacheRetention,
  ChatProvider,
  ChatProviderConfiguration,
  ChatProviderDependencies,
  ChatProviderModelParameters,
  ChatProviderStreamInput,
  DiscoverableProviderId,
  ProviderProtocolCapabilities
}
export {
  getOptimisticThinkingCapabilities,
  isExplicitThinkingEffort,
  isNegotiatedThinkingSelection
}
