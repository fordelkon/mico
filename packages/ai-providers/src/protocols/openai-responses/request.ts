import type { ThinkingSelection } from '@mico/protocol'
import * as z from 'zod'
import type {
  ChatProviderMessage,
  ChatProviderReasoningPart,
  ChatProviderTool,
  ChatToolChoice
} from '../../contracts/messages'
import type { ChatProviderConfiguration } from '../../contracts/provider'
import type { RequestVariant } from '../../negotiation/candidate-planner'
import type { OpenAIResponsesPreviousAnchor } from './continuation'

export type OpenAIResponsesConfiguration = Extract<
  ChatProviderConfiguration,
  { provider: 'openai-responses' }
>

const ReasoningSummaryTextSchema = z.object({
  type: z.literal('summary_text'),
  text: z.string()
})

export const EncryptedReasoningMetadataSchema = z.object({
  itemId: z.string().optional(),
  id: z.string().optional(),
  reasoningEncryptedContent: z.string().optional(),
  encrypted_content: z.string().optional(),
  summary: z.array(ReasoningSummaryTextSchema).optional()
})

export type OpenAIReasoningInputItem = {
  type: 'reasoning'
  id?: string
  encrypted_content: string
  summary: Array<{ type: 'summary_text'; text: string }>
}

export type OpenAIInputItem =
  | {
      role: 'user'
      content: Array<{ type: 'input_text'; text: string }>
    }
  | {
      role: 'assistant'
      content: Array<{ type: 'output_text'; text: string }>
    }
  | OpenAIReasoningInputItem
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string }

export interface OpenAIResponsesTool {
  readonly type: 'function'
  readonly name: string
  readonly description: string
  readonly parameters: ChatProviderTool['inputSchema']
}

export type OpenAIResponsesRequest = {
  model: string
  previous_response_id?: string
  instructions?: string
  stream: true
  input: OpenAIInputItem[]
  tool_choice?: 'auto' | 'none'
  tools?: readonly OpenAIResponsesTool[]
  max_output_tokens?: number
  temperature?: number
  top_p?: number
  prompt_cache_key?: string
  prompt_cache_retention?: '24h'
  include?: Array<'reasoning.encrypted_content'>
  reasoning?: { effort: string; summary: 'auto' }
}

export interface OpenAIResponsesRequestInput {
  configuration: OpenAIResponsesConfiguration
  messages: readonly ChatProviderMessage[]
  previousResponse?: OpenAIResponsesPreviousAnchor
  tools?: readonly ChatProviderTool[]
  toolChoice?: ChatToolChoice
  maxTokens?: number
  temperature?: number
  topP?: number
  promptCacheKey?: string
  promptCacheRetention?: '24h'
  thinkingEffort: ThinkingSelection
}

export function shouldIncludeEncryptedReasoning(
  configuration: OpenAIResponsesConfiguration,
  thinkingEffort: ThinkingSelection,
  hasPreviousResponse: boolean
): boolean {
  return (
    !hasPreviousResponse &&
    thinkingEffort !== 'none' &&
    configuration.parameters?.reasoningEnabled !== false
  )
}

export function extractOpenAIResponsesInstructions(
  messages: readonly ChatProviderMessage[]
): string {
  return messages
    .filter((message) => message.role === 'system')
    .flatMap((message) =>
      message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
    )
    .join('\n\n')
}

export function toEncryptedReasoningItem(
  part: ChatProviderReasoningPart
): OpenAIReasoningInputItem | undefined {
  const rawMetadata = part.providerMetadata?.openai ?? part.providerMetadata?.['openai-responses']
  const parsed = EncryptedReasoningMetadataSchema.safeParse(rawMetadata)
  if (!parsed.success) return undefined
  const encryptedContent = parsed.data.reasoningEncryptedContent ?? parsed.data.encrypted_content
  if (!encryptedContent) return undefined
  const item: OpenAIReasoningInputItem = {
    type: 'reasoning',
    encrypted_content: encryptedContent,
    summary: parsed.data.summary ?? (part.text ? [{ type: 'summary_text', text: part.text }] : [])
  }
  const id = parsed.data.itemId ?? parsed.data.id
  if (id) item.id = id
  return item
}

export function toOpenAIInput(
  messages: readonly ChatProviderMessage[],
  options: { includeEncryptedReasoning: boolean }
): OpenAIInputItem[] {
  const input: OpenAIInputItem[] = []
  for (const message of messages) {
    if (message.role === 'system') continue
    if (message.role === 'tool') {
      for (const part of message.parts) {
        if (part.type === 'tool-result') {
          input.push({
            type: 'function_call_output',
            call_id: part.toolCallId,
            output: part.output
          })
        }
      }
      continue
    }
    if (message.role === 'assistant') {
      let bufferedText: Array<{ type: 'output_text'; text: string }> = []
      const flushAssistantText = (): void => {
        if (bufferedText.length > 0) {
          input.push({ role: 'assistant', content: bufferedText })
          bufferedText = []
        }
      }
      for (const part of message.parts) {
        if (part.type === 'text') {
          bufferedText.push({ type: 'output_text', text: part.text })
          continue
        }
        if (part.type === 'reasoning') {
          if (options.includeEncryptedReasoning) {
            const encryptedItem = toEncryptedReasoningItem(part)
            if (encryptedItem) {
              flushAssistantText()
              input.push(encryptedItem)
            }
          }
          continue
        }
        if (part.type === 'tool-call') {
          flushAssistantText()
          input.push({
            type: 'function_call',
            call_id: part.toolCallId,
            name: part.toolName,
            arguments: part.argumentsJson
          })
        }
      }
      flushAssistantText()
      continue
    }
    const content = message.parts.flatMap((part) =>
      part.type === 'text' ? [{ type: 'input_text' as const, text: part.text }] : []
    )
    if (content.length > 0) input.push({ role: 'user', content })
  }
  return input
}

export function toOpenAIResponsesTools(
  tools?: readonly ChatProviderTool[]
): readonly OpenAIResponsesTool[] | undefined {
  if (!tools?.length) return undefined
  return tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema
  }))
}

export function buildOpenAIResponsesRequest(
  input: OpenAIResponsesRequestInput,
  variant: RequestVariant
): OpenAIResponsesRequest {
  // Responses does not inherit instructions through previous_response_id.
  // Read the current system text before trimming provider-owned history.
  const instructions = extractOpenAIResponsesInstructions(input.messages)
  // Responses owns the prior assistant state behind responseId. Re-sending
  // that history would duplicate reasoning and tool calls in the new turn.
  const inputMessages = input.previousResponse
    ? input.messages.slice(input.previousResponse.historyStart)
    : input.messages
  const includeEncryptedReasoning = shouldIncludeEncryptedReasoning(
    input.configuration,
    input.thinkingEffort,
    Boolean(input.previousResponse)
  )
  const serializedTools = toOpenAIResponsesTools(input.tools)

  const body: OpenAIResponsesRequest = {
    model: input.configuration.modelId,
    stream: true,
    input: toOpenAIInput(inputMessages, { includeEncryptedReasoning })
  }
  if (instructions) body.instructions = instructions
  if (input.previousResponse) body.previous_response_id = input.previousResponse.responseId
  if (serializedTools) {
    body.tools = serializedTools
    if (input.toolChoice === 'auto') body.tool_choice = 'auto'
    else if (input.toolChoice === 'none' && !variant.disabledFeatures?.has('toolChoiceNone')) {
      body.tool_choice = 'none'
    }
  }
  if (input.maxTokens !== undefined) body.max_output_tokens = input.maxTokens
  const effectiveEffort = variant.thinkingEffortOverride ?? input.thinkingEffort
  const reasoningEnabled = variant.includeThinking && effectiveEffort !== 'none'
  // Reasoning models reject explicit sampling controls when reasoning is enabled.
  if (!reasoningEnabled) {
    if (input.temperature !== undefined) body.temperature = input.temperature
    if (input.topP !== undefined) body.top_p = input.topP
  }
  if (input.promptCacheKey && !variant.disabledFeatures?.has('promptCacheKey')) {
    body.prompt_cache_key = input.promptCacheKey
  }
  if (input.promptCacheRetention && !variant.disabledFeatures?.has('promptCacheRetention')) {
    body.prompt_cache_retention = input.promptCacheRetention
  }
  if (includeEncryptedReasoning && !variant.disabledFeatures?.has('reasoningEncryptedContent')) {
    body.include = ['reasoning.encrypted_content']
  }
  if (variant.includeThinking) body.reasoning = { effort: effectiveEffort, summary: 'auto' }
  return body
}
