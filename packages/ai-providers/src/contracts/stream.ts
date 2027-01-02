import type { ProviderStreamChunk } from '@mico/protocol'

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

type ProviderStreamPart = ProviderFinish | ProviderStreamChunk

type ProviderPerformanceMetrics = {
  outputTokens?: number
  timeToFirstTokenMs?: number
  tokensPerSecond?: number
}

function isProviderFinish(part: ProviderStreamPart): part is ProviderFinish {
  return part.type === 'provider-finish'
}

function providerFinish(input: Omit<ProviderFinish, 'type'>): ProviderFinish {
  return { type: 'provider-finish', ...input }
}

export type {
  ProviderContinuation,
  ProviderFinish,
  ProviderFinishReason,
  ProviderPerformanceMetrics,
  ProviderStreamPart,
  ProviderUsage
}
export { isProviderFinish, providerFinish }
