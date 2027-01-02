import type { JsonObject, ProviderMetadata } from '@mico/protocol'
import type { ProviderContinuation } from './stream'

type ChatProviderTextPart = { type: 'text'; text: string }

type ChatProviderToolCallPart = {
  type: 'tool-call'
  toolCallId: string
  toolName: string
  argumentsJson: string
}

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
  provider?: ProviderContinuation['provider']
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

export type {
  ChatProviderAssistantMessage,
  ChatProviderMessage,
  ChatProviderReasoningPart,
  ChatProviderTextPart,
  ChatProviderTool,
  ChatProviderToolCallPart,
  ChatProviderToolResultPart,
  ChatToolChoice
}
