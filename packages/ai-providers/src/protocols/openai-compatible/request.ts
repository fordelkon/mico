import type { ThinkingSelection } from '@mico/protocol'
import type {
  ChatProviderMessage,
  ChatProviderReasoningPart,
  ChatProviderTool,
  ChatToolChoice
} from '../../contracts/messages'
import type { ChatProviderConfiguration } from '../../contracts/provider'
import type { RequestVariant } from '../../negotiation/candidate-planner'
import { type OpenAIFunctionTool, toOpenAIFunctionTools } from '../shared'

export type OpenAICompatibleConfiguration = Extract<
  ChatProviderConfiguration,
  { provider: 'openai-compatible' }
>

export type OpenAICompatibleAssistantMessage = {
  role: 'assistant'
  content: string | null
  reasoning_content?: string
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
}

export type OpenAICompatibleMessage =
  | { role: 'system' | 'user'; content: string }
  | OpenAICompatibleAssistantMessage
  | { role: 'tool'; tool_call_id: string; content: string }

export type OpenAICompatibleRequest = {
  model: string
  messages: OpenAICompatibleMessage[]
  stream: true
  stream_options?: { include_usage: true }
  max_tokens?: number
  max_completion_tokens?: number
  temperature?: number
  top_p?: number
  frequency_penalty?: number
  presence_penalty?: number
  stop?: string[]
  seed?: number
  prompt_cache_key?: string
  reasoning_effort?: string
  tool_choice?: 'auto' | 'none'
  tools?: readonly OpenAIFunctionTool[]
}

export interface OpenAICompatibleRequestInput {
  modelId: string
  messages: readonly ChatProviderMessage[]
  tools?: readonly ChatProviderTool[]
  toolChoice?: ChatToolChoice
  includeUsage: boolean
  maxTokens?: number
  useMaxCompletionTokens?: boolean
  temperature?: number
  topP?: number
  frequencyPenalty?: number
  presencePenalty?: number
  stopSequences?: readonly string[]
  seed?: number
  promptCacheKey?: string
  thinkingEffort: ThinkingSelection
}

export function toOpenAICompatibleMessages(
  messages: readonly ChatProviderMessage[]
): OpenAICompatibleMessage[] {
  const result: OpenAICompatibleMessage[] = []
  for (const message of messages) {
    if (message.role === 'tool') {
      for (const part of message.parts) {
        if (part.type === 'tool-result') {
          result.push({ role: 'tool', tool_call_id: part.toolCallId, content: part.output })
        }
      }
      continue
    }
    const content = message.parts
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('\n')
    if (message.role === 'assistant') {
      const toolCalls = message.parts.flatMap((part) =>
        part.type === 'tool-call'
          ? [
              {
                id: part.toolCallId,
                type: 'function' as const,
                function: { name: part.toolName, arguments: part.argumentsJson }
              }
            ]
          : []
      )
      const reasoningParts = message.parts.filter(
        (part): part is ChatProviderReasoningPart =>
          part.type === 'reasoning' && part.text.length > 0
      )
      const reasoningText = reasoningParts.map((part) => part.text).join('\n')
      const hasReasoningMetadata = reasoningParts.some(
        (part) => part.providerMetadata !== undefined
      )
      if (toolCalls.length > 0) {
        const assistantMessage: OpenAICompatibleAssistantMessage = {
          role: 'assistant',
          content: content || null,
          tool_calls: toolCalls
        }
        if (reasoningText) assistantMessage.reasoning_content = reasoningText
        result.push(assistantMessage)
        continue
      }
      if (content || (hasReasoningMetadata && reasoningText)) {
        const assistantMessage: OpenAICompatibleAssistantMessage = {
          role: 'assistant',
          content: content || null
        }
        if (hasReasoningMetadata && reasoningText) {
          assistantMessage.reasoning_content = reasoningText
        }
        result.push(assistantMessage)
      }
      continue
    }
    if (content) result.push({ role: message.role, content })
  }
  return result
}

export function buildOpenAICompatibleRequest(
  input: OpenAICompatibleRequestInput,
  variant: RequestVariant
): OpenAICompatibleRequest {
  const serializedTools = toOpenAIFunctionTools(input.tools)
  const body: OpenAICompatibleRequest = {
    model: input.modelId,
    messages: toOpenAICompatibleMessages(input.messages),
    stream: true
  }
  if (serializedTools) {
    body.tools = serializedTools
    if (input.toolChoice === 'auto') body.tool_choice = 'auto'
    else if (input.toolChoice === 'none' && !variant.disabledFeatures?.has('toolChoiceNone')) {
      body.tool_choice = 'none'
    }
  }
  if (input.includeUsage && !variant.disabledFeatures?.has('streamOptions')) {
    body.stream_options = { include_usage: true }
  }
  if (input.maxTokens !== undefined) {
    if (input.useMaxCompletionTokens) body.max_completion_tokens = input.maxTokens
    else body.max_tokens = input.maxTokens
  }
  const effectiveEffort = variant.thinkingEffortOverride ?? input.thinkingEffort
  const reasoningEnabled = variant.includeThinking && effectiveEffort !== 'none'
  // Reasoning models reject explicit sampling controls when reasoning is enabled.
  if (!reasoningEnabled) {
    if (input.temperature !== undefined) body.temperature = input.temperature
    if (input.topP !== undefined) body.top_p = input.topP
  }
  if (input.frequencyPenalty !== undefined) body.frequency_penalty = input.frequencyPenalty
  if (input.presencePenalty !== undefined) body.presence_penalty = input.presencePenalty
  if (input.stopSequences?.length) body.stop = [...input.stopSequences]
  if (input.seed !== undefined) body.seed = input.seed
  if (input.promptCacheKey && !variant.disabledFeatures?.has('promptCacheKey')) {
    body.prompt_cache_key = input.promptCacheKey
  }
  if (variant.includeThinking) body.reasoning_effort = effectiveEffort
  return body
}
