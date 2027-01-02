import type { ThinkingSelection } from '@mico/protocol'
import type { ChatToolChoice } from '../../contracts/messages'
import {
  type CacheRetention,
  type ChatProviderConfiguration,
  type ChatProviderStreamInput,
  isNegotiatedThinkingSelection
} from '../../contracts/provider'
import type { RequestVariant } from '../../negotiation/candidate-planner'
import type { OptionalRequestFeature } from '../../negotiation/rejection-hints'
import {
  type AnthropicMessage,
  type AnthropicSystemBlock,
  type AnthropicTool,
  applyCacheControlToMessages,
  applyCacheControlToTools,
  extractAnthropicSystemText,
  toAnthropicMessages,
  toAnthropicTools,
  toCacheControl
} from './wire-framing'

type AnthropicConfiguration = Extract<
  ChatProviderConfiguration,
  { provider: 'anthropic-compatible' }
>
type AnthropicEffort = 'low' | 'medium' | 'high' | 'max'
type AnthropicRequest = {
  model: string
  max_tokens: number
  messages: readonly AnthropicMessage[]
  stream: true
  system?: string | AnthropicSystemBlock[]
  temperature?: number
  top_p?: number
  top_k?: number
  stop_sequences?: string[]
  thinking?:
    | { type: 'adaptive' }
    | { type: 'disabled' }
    | { type: 'enabled'; budget_tokens: number }
  output_config?: { effort: AnthropicEffort }
  tool_choice?: { type: 'auto' | 'none' }
  tools?: readonly AnthropicTool[]
}
type AnthropicPreparedRequest = {
  readonly modelId: string
  readonly effectiveMaxTokens: number
  readonly hasExplicitMaxTokens: boolean
  readonly system: string
  readonly messages: readonly AnthropicMessage[]
  readonly baseTools?: readonly AnthropicTool[]
  readonly cacheRetention?: CacheRetention
  readonly wantsCacheControl: boolean
  readonly wantsCacheControlTtl: boolean
  readonly toolChoice?: ChatToolChoice
  readonly negotiatedThinkingEffort: ThinkingSelection | null
  readonly fallbackAdaptiveEffort?: 'high'
  readonly thinkingBudget?: number
  readonly temperature?: number
  readonly topP?: number
  readonly topK?: number
  readonly stopSequences?: readonly string[]
  readonly features: readonly OptionalRequestFeature[]
}

// 8192 is a conservative fallback, not a universal model limit. Callers can
// provide maxTokens when their endpoint/model has a different output ceiling.
const DEFAULT_MAX_TOKENS = 8192
// Anthropic requires an enabled thinking budget to be at least 1024 and below max_tokens.
const MIN_THINKING_BUDGET = 1024
// A thinking budget and max_tokens share one output allowance. Reserving this
// capacity prevents maximum thinking from consuming the entire user-visible answer.
const RESERVED_ANSWER_TOKENS = 1024
const thinkingBudgetRatios = new Map<ThinkingSelection, number>([
  ['minimal', 0.125],
  ['low', 0.25],
  ['medium', 0.5],
  ['high', 0.75],
  ['xhigh', 0.875],
  ['max', 1]
])

function getThinkingBudget(selection: ThinkingSelection, maxTokens: number): number | undefined {
  const ratio = thinkingBudgetRatios.get(selection)
  const maxBudget = maxTokens - RESERVED_ANSWER_TOKENS
  if (!ratio || maxBudget < MIN_THINKING_BUDGET) return undefined

  // Preference levels are ratios here because Anthropic controls thinking by
  // token budget, rather than accepting the effort enum used by other protocols.
  return Math.min(maxBudget, Math.max(MIN_THINKING_BUDGET, Math.floor(maxTokens * ratio)))
}

function toAdaptiveEffort(selection: ThinkingSelection): AnthropicEffort | undefined {
  if (selection === 'minimal' || selection === 'low') return 'low'
  if (selection === 'medium') return 'medium'
  if (selection === 'high') return 'high'
  if (selection === 'xhigh' || selection === 'max') return 'max'
  return undefined
}

function resolveExplicitThinkingBudget(
  explicitBudget: number,
  effectiveMaxTokens: number,
  hasExplicitMaxTokens: boolean
): { budgetTokens: number; maxTokens: number } | undefined {
  const requested = Math.max(MIN_THINKING_BUDGET, Math.floor(explicitBudget))
  if (!hasExplicitMaxTokens) {
    return {
      budgetTokens: requested,
      maxTokens: Math.max(effectiveMaxTokens, requested + RESERVED_ANSWER_TOKENS)
    }
  }
  if (effectiveMaxTokens <= MIN_THINKING_BUDGET) return undefined
  const reservedLimit = effectiveMaxTokens - RESERVED_ANSWER_TOKENS
  const ceiling = reservedLimit >= MIN_THINKING_BUDGET ? reservedLimit : effectiveMaxTokens - 1
  return {
    budgetTokens: Math.min(ceiling, requested),
    maxTokens: effectiveMaxTokens
  }
}

function prepareAnthropicRequest(
  configuration: AnthropicConfiguration,
  input: ChatProviderStreamInput,
  isCacheControlRejected: boolean
): AnthropicPreparedRequest {
  const configuredMaxTokens = configuration.maxTokens ?? DEFAULT_MAX_TOKENS
  const hasExplicitMaxTokens =
    input.maxTokens !== undefined || configuration.maxTokens !== undefined
  const effectiveMaxTokens = input.maxTokens ?? configuredMaxTokens
  const system = extractAnthropicSystemText(input.messages)
  const messages = toAnthropicMessages(input.messages)
  const baseTools = toAnthropicTools(input.tools)
  const wantsCacheControl = input.cacheRetention !== undefined && input.cacheRetention !== 'none'
  const wantsCacheControlTtl = input.cacheRetention === 'long' && !isCacheControlRejected

  const features: OptionalRequestFeature[] = []
  if (baseTools && input.toolChoice === 'none') features.push('toolChoiceNone')
  if (wantsCacheControlTtl) features.push('cacheControlTtl')
  if (wantsCacheControl) features.push('cacheControl')

  const thinkingEffort = input.thinkingEffort ?? 'none'
  const negotiatedThinkingEffort = isNegotiatedThinkingSelection(thinkingEffort)
    ? thinkingEffort
    : null
  const fallbackAdaptiveEffort =
    input.thinkingBudget === undefined &&
    negotiatedThinkingEffort !== null &&
    negotiatedThinkingEffort !== 'none' &&
    toAdaptiveEffort(negotiatedThinkingEffort) === 'max'
      ? ('high' as const)
      : undefined

  return {
    modelId: configuration.modelId,
    effectiveMaxTokens,
    hasExplicitMaxTokens,
    system,
    messages,
    baseTools,
    cacheRetention: input.cacheRetention,
    wantsCacheControl,
    wantsCacheControlTtl,
    toolChoice: input.toolChoice,
    negotiatedThinkingEffort,
    fallbackAdaptiveEffort,
    thinkingBudget: input.thinkingBudget,
    temperature: input.temperature,
    topP: input.topP,
    topK: input.topK,
    stopSequences: input.stopSequences,
    features
  }
}

function buildAnthropicRequest(
  prepared: AnthropicPreparedRequest,
  variant: RequestVariant
): AnthropicRequest {
  const allowCacheControl =
    prepared.wantsCacheControl && !variant.disabledFeatures?.has('cacheControl')
  const allowCacheControlTtl =
    prepared.wantsCacheControlTtl && !variant.disabledFeatures?.has('cacheControlTtl')
  const activeCacheControl = allowCacheControl
    ? toCacheControl(prepared.cacheRetention, allowCacheControlTtl)
    : undefined

  const body: AnthropicRequest = {
    model: prepared.modelId,
    max_tokens: prepared.effectiveMaxTokens,
    messages: activeCacheControl
      ? applyCacheControlToMessages(prepared.messages, activeCacheControl)
      : prepared.messages,
    stream: true
  }
  if (prepared.system) {
    body.system = activeCacheControl
      ? [{ type: 'text', text: prepared.system, cache_control: activeCacheControl }]
      : prepared.system
  }
  if (prepared.baseTools) {
    body.tools = activeCacheControl
      ? applyCacheControlToTools(prepared.baseTools, activeCacheControl)
      : prepared.baseTools
    if (prepared.toolChoice === 'auto') {
      body.tool_choice = { type: 'auto' }
    } else if (prepared.toolChoice === 'none' && !variant.disabledFeatures?.has('toolChoiceNone')) {
      body.tool_choice = { type: 'none' }
    }
  }

  const effectiveEffort = variant.thinkingEffortOverride ?? prepared.negotiatedThinkingEffort
  let thinkingEnabled = false
  if (variant.includeThinking && effectiveEffort !== null) {
    if (effectiveEffort === 'none') {
      body.thinking = { type: 'disabled' }
    } else if (prepared.negotiatedThinkingEffort === 'none') {
      // Mandatory-thinking bounded fallback from 'none' -> 'low':
      // try adaptive low first, then minimal 1024-token budget.
      if (!variant.useFallbackThinking) {
        body.thinking = { type: 'adaptive' }
        const effort = toAdaptiveEffort(effectiveEffort)
        if (effort) body.output_config = { effort }
        thinkingEnabled = true
      } else if (prepared.effectiveMaxTokens > MIN_THINKING_BUDGET) {
        body.thinking = { type: 'enabled', budget_tokens: MIN_THINKING_BUDGET }
        thinkingEnabled = true
      }
    } else if (prepared.thinkingBudget !== undefined) {
      const resolved = resolveExplicitThinkingBudget(
        prepared.thinkingBudget,
        prepared.effectiveMaxTokens,
        prepared.hasExplicitMaxTokens
      )
      if (resolved) {
        body.max_tokens = resolved.maxTokens
        body.thinking = { type: 'enabled', budget_tokens: resolved.budgetTokens }
        thinkingEnabled = true
      }
    } else if (!variant.useFallbackThinking) {
      body.thinking = { type: 'adaptive' }
      const effort = toAdaptiveEffort(effectiveEffort)
      if (effort) body.output_config = { effort }
      thinkingEnabled = true
    } else {
      const budgetTokens = getThinkingBudget(effectiveEffort, prepared.effectiveMaxTokens)
      if (budgetTokens) {
        body.thinking = { type: 'enabled', budget_tokens: budgetTokens }
        thinkingEnabled = true
      }
    }
  }

  // Anthropic rejects explicit temperature/top_p/top_k when thinking is enabled,
  // and rejects sending both temperature and top_p together on newer models.
  if (!thinkingEnabled) {
    if (prepared.temperature !== undefined) {
      body.temperature = prepared.temperature
    } else if (prepared.topP !== undefined) {
      body.top_p = prepared.topP
    }
    if (prepared.topK !== undefined) body.top_k = prepared.topK
  }
  if (prepared.stopSequences?.length) body.stop_sequences = [...prepared.stopSequences]
  return body
}

export type { AnthropicConfiguration }
export { buildAnthropicRequest, prepareAnthropicRequest }
