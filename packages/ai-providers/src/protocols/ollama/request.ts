import type { JsonObject, ModelReasoningCapabilities, ThinkingSelection } from '@mico/protocol'
import * as z from 'zod'
import { safeParseJsonObject } from '../../contracts/json'
import type { ChatProviderMessage } from '../../contracts/messages'
import {
  type ChatProviderConfiguration,
  type ChatProviderDependencies,
  type ChatProviderStreamInput,
  getOptimisticThinkingCapabilities
} from '../../contracts/provider'
import { assertProviderResponse } from '../../transport/http-errors'
import { mergeHeaderRecords } from '../../transport/request-context'
import { getNativeApiUrl } from '../../transport/url'
import { type OpenAIFunctionTool, toOpenAIFunctionTools } from '../shared'

type OllamaConfiguration = Extract<ChatProviderConfiguration, { provider: 'ollama' }>
type OllamaMessage = {
  role: ChatProviderMessage['role']
  content: string
  thinking?: string
  tool_calls?: Array<{
    id?: string
    type: 'function'
    function: { name: string; arguments: JsonObject }
  }>
  tool_name?: string
}
type OllamaRequestOptions = {
  num_ctx?: number
  num_predict?: number
  temperature?: number
  top_p?: number
  top_k?: number
  frequency_penalty?: number
  presence_penalty?: number
  seed?: number
  stop?: string[]
}
type OllamaRequest = {
  model: string
  messages: OllamaMessage[]
  stream: true
  think?: boolean | string
  options?: OllamaRequestOptions
  tools?: readonly OpenAIFunctionTool[]
}

const ModelDetailsSchema = z.object({ capabilities: z.array(z.string()) })

function getModelDetailsUrl(baseUrl: string): string {
  return getNativeApiUrl(baseUrl, 'api/show')
}

function createOllamaHeaders(customHeaders: Record<string, string> | undefined): Headers {
  const headers = new Headers(customHeaders)
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  return headers
}

function toOllamaMessages(messages: readonly ChatProviderMessage[]): OllamaMessage[] {
  return messages.flatMap((message): OllamaMessage[] => {
    if (message.role === 'tool')
      return message.parts.flatMap((part) =>
        part.type === 'tool-result'
          ? [{ role: 'tool', content: part.output, tool_name: part.toolName }]
          : []
      )
    const result: OllamaMessage = {
      role: message.role,
      content: message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
    }
    const thinking = message.parts
      .flatMap((part) => (part.type === 'reasoning' ? [part.text] : []))
      .join('\n')
    if (message.role === 'assistant' && thinking) result.thinking = thinking
    if (message.role === 'assistant') {
      const calls = message.parts.flatMap((part) =>
        part.type === 'tool-call'
          ? [
              {
                id: part.toolCallId,
                type: 'function' as const,
                function: {
                  name: part.toolName,
                  arguments: safeParseJsonObject(part.argumentsJson)
                }
              }
            ]
          : []
      )
      if (calls.length) result.tool_calls = calls
    }
    return [result]
  })
}

function toOllamaThink(selection: ThinkingSelection): boolean | string | undefined {
  // Ollama accepts false to disable thinking and uses max for its highest
  // supported level; the other shared preferences are passed through directly.
  if (selection === 'none') return false
  if (selection === 'auto') return true
  if (selection === 'default') return undefined
  return selection === 'xhigh' ? 'max' : selection
}

function buildOllamaRequest(
  configuration: OllamaConfiguration,
  input: ChatProviderStreamInput
): OllamaRequest {
  const think = toOllamaThink(input.thinkingEffort ?? 'none')
  const body: OllamaRequest = {
    model: configuration.modelId,
    messages: toOllamaMessages(input.messages),
    stream: true
  }
  // Ollama /api/chat has no native tool_choice: 'none', so omit tool declarations.
  if (input.toolChoice !== 'none') {
    const serializedTools = toOpenAIFunctionTools(input.tools)
    if (serializedTools?.length) body.tools = serializedTools
  }
  if (think !== undefined) body.think = think
  const contextWindow = configuration.parameters?.contextWindow
  const requestOptions: OllamaRequestOptions = {}
  if (contextWindow !== undefined) requestOptions.num_ctx = contextWindow
  if (input.maxTokens !== undefined) requestOptions.num_predict = input.maxTokens
  if (input.temperature !== undefined) requestOptions.temperature = input.temperature
  if (input.topP !== undefined) requestOptions.top_p = input.topP
  if (input.topK !== undefined) requestOptions.top_k = input.topK
  if (input.frequencyPenalty !== undefined)
    requestOptions.frequency_penalty = input.frequencyPenalty
  if (input.presencePenalty !== undefined) requestOptions.presence_penalty = input.presencePenalty
  if (input.seed !== undefined) requestOptions.seed = input.seed
  if (input.stopSequences?.length) requestOptions.stop = [...input.stopSequences]
  if (Object.keys(requestOptions).length > 0) body.options = requestOptions
  return body
}

async function fetchOllamaModelCapabilities(
  configuration: OllamaConfiguration,
  dependencies: ChatProviderDependencies,
  signal?: AbortSignal
): Promise<ModelReasoningCapabilities | null> {
  const response = await dependencies.fetch(getModelDetailsUrl(configuration.baseUrl), {
    method: 'POST',
    headers: createOllamaHeaders(
      mergeHeaderRecords(configuration.headers, configuration.parameters?.customHeaders)
    ),
    body: JSON.stringify({ model: configuration.modelId }),
    signal
  })
  await assertProviderResponse(response, signal)
  const details = ModelDetailsSchema.safeParse(await response.json())
  if (!details.success) throw new Error('Ollama returned invalid model capabilities.')
  return details.data.capabilities.includes('thinking') ? getOptimisticThinkingCapabilities() : null
}

export type { OllamaConfiguration }
export { buildOllamaRequest, createOllamaHeaders, fetchOllamaModelCapabilities }
