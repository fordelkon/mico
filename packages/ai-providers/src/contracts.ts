import {
  THINKING_EFFORTS,
  THINKING_SELECTIONS,
  type JsonObject,
  type JsonValue,
  type ModelReasoningCapabilities,
  type ProviderMetadata,
  type ProviderStreamChunk,
  type ThinkingEffort,
  type ThinkingSelection
} from '@mico/protocol'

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

type CacheRetention = 'none' | 'short' | 'long'

type ProviderFinishReason =
  'cancelled' | 'content-filter' | 'length' | 'stop' | 'tool-calls' | 'unknown'
type ProviderUsage = {
  cachedInputTokens?: number
  cacheWriteTokens?: number
  inputTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  totalTokens?: number
}
type ProviderContinuation =
  | { provider: 'anthropic-compatible'; reasoningSignatures: Record<string, string> }
  | { provider: 'ollama' }
  | { provider: 'openai-compatible' }
  | { provider: 'openai-responses'; responseId: string }
type ProviderFinish = {
  type: 'provider-finish'
  reason: ProviderFinishReason
  continuation?: ProviderContinuation
  usage?: ProviderUsage
}
type ProviderProtocolCapabilities = {
  readonly thinkingMode: 'none' | 'budget' | 'adaptive'
  readonly supportsStatefulContinuation: boolean
  readonly continuationRequiresOriginalToolCallIds: boolean
}

type ProviderStreamPart = ProviderFinish | ProviderStreamChunk

type ChatProviderTextPart = { type: 'text'; text: string }
type ChatProviderToolCall = {
  toolCallId: string
  toolName: string
  argumentsJson: string
}
type ChatProviderToolCallPart = ChatProviderToolCall & { type: 'tool-call' }
type ChatProviderToolResultPart = {
  type: 'tool-result'
  toolCallId: string
  toolName: string
  output: string
  isError: boolean
}
type ChatProviderReasoningPart = {
  type: 'reasoning'
  text: string
  redacted?: boolean
  signature?: string
  providerMetadata?: ProviderMetadata
}

type ChatProviderAssistantMessage = {
  role: 'assistant'
  parts: Array<ChatProviderTextPart | ChatProviderReasoningPart | ChatProviderToolCallPart>
  provider?: DiscoverableProviderId
  modelId?: string
  providerMetadata?: ProviderMetadata
  replay?: ProviderContinuation
}
type ChatProviderMessage =
  | ChatProviderAssistantMessage
  | {
      role: 'system' | 'user'
      parts: Array<ChatProviderTextPart | ChatProviderReasoningPart>
      providerMetadata?: ProviderMetadata
    }
  | { role: 'tool'; parts: ChatProviderToolResultPart[]; providerMetadata?: ProviderMetadata }
type ChatProviderTool = { name: string; description: string; inputSchema: JsonObject }

type ChatToolChoice = 'auto' | 'none'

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

type ProviderPerformanceMetrics = {
  outputTokens?: number
  timeToFirstTokenMs?: number
  tokensPerSecond?: number
}

type ProviderTestResult = ProviderPerformanceMetrics & {
  durationMs: number
}

type ChatProvider = {
  readonly provider?: DiscoverableProviderId
  readonly modelId?: string
  readonly getProtocolCapabilities?: () => ProviderProtocolCapabilities
  readonly resetNegotiation?: () => void
  /** @deprecated Prefer `getProtocolCapabilities?.().thinkingMode === 'adaptive'`. */
  readonly isAdaptiveThinking?: () => boolean
  getModelCapabilities: (signal?: AbortSignal) => Promise<ModelReasoningCapabilities | null>
  stream: (input: ChatProviderStreamInput) => Promise<AsyncIterable<ProviderStreamPart>>
}

function isProviderFinish(part: ProviderStreamPart): part is ProviderFinish {
  return part.type === 'provider-finish'
}
function providerFinish(input: Omit<ProviderFinish, 'type'>): ProviderFinish {
  return { type: 'provider-finish', ...input }
}

type ChatProviderConfiguration = ChatProviderConnection & {
  parameters?: ChatProviderModelParameters
}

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

type DiscoverableProviderId = ChatProviderConfiguration['provider']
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

type ChatProviderDependencies = {
  fetch: typeof fetch
  createId: () => string
}

export { THINKING_EFFORTS, THINKING_SELECTIONS, isProviderFinish, providerFinish }
export type {
  CacheRetention,
  ChatProvider,
  ChatProviderAssistantMessage,
  ChatProviderConfiguration,
  ChatProviderDependencies,
  ChatProviderMessage,
  ChatProviderModelParameters,
  ChatProviderReasoningPart,
  ChatProviderTextPart,
  ChatProviderTool,
  ChatProviderToolCall,
  ChatProviderToolCallPart,
  ChatProviderToolResultPart,
  ChatProviderStreamInput,
  ChatToolChoice,
  DiscoveredModel,
  DiscoverableProviderId,
  JsonObject,
  JsonValue,
  ModelCapabilitiesMetadata,
  ModelDiscoveryDependencies,
  ModelDiscoveryInput,
  ModelPricingMetadata,
  ModelReasoningCapabilities,
  ProviderMetadata,
  ProviderPerformanceMetrics,
  ProviderContinuation,
  ProviderFinish,
  ProviderFinishReason,
  ProviderProtocolCapabilities,
  ProviderTestResult,
  ProviderStreamChunk,
  ProviderStreamPart,
  ProviderUsage,
  ThinkingEffort,
  ThinkingSelection
}
