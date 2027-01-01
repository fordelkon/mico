import * as z from 'zod'

import type {
  ChatProvider,
  ChatProviderConfiguration,
  ChatProviderDependencies,
  ChatProviderMessage,
  ChatProviderReasoningPart,
  ChatProviderTool,
  JsonObject,
  ProviderMetadata,
  ProviderStreamPart,
  ProviderUsage
} from '../provider/contracts'
import { providerFinish } from '../provider/contracts'
import { clampPromptCacheKey } from '../replay/identifiers'
import { isSameModel } from '../replay/transform-messages'
import { parseEvent } from '../streaming/event-parse'
import { createReasoningChunkEmitter, type ReasoningChunkEmitter } from '../streaming/parts'
import { parseSse } from '../streaming/sse'
import { createTextChunkEmitter } from '../streaming/text-chunks'
import { createToolCallAssembler } from '../streaming/tool-calls'
import { getOptimisticThinkingCapabilities } from '../provider/thinking-preferences'
import {
  assertProviderResponse,
  ProviderError,
  providerApiError
} from '../transport/provider-error'
import {
  applyExtraBody,
  createOpenAIRequestHeaders,
  mergeHeaderRecords
} from '../transport/request-context'
import {
  createRequestNegotiator,
  type OptionalRequestFeature
} from '../transport/request-negotiator'

type OpenAIResponsesConfiguration = Extract<
  ChatProviderConfiguration,
  { provider: 'openai-responses' }
>
const SummaryTextSchema = z.object({
  type: z.literal('summary_text'),
  text: z.string()
})
const OpenAIEventSchema = z.object({
  delta: z.string().optional(),
  message: z.string().optional(),
  type: z.string().nullable().optional(),
  code: z
    .union([z.string(), z.number().transform((value) => String(value))])
    .nullable()
    .optional(),
  output_index: z.number().int().nonnegative().optional(),
  response: z
    .object({
      id: z.string().optional(),
      error: z.json().optional(),
      incomplete_details: z.object({ reason: z.string().optional() }).nullable().optional(),
      status: z.string().optional(),
      // Usage is null until the response completes, per the Responses protocol.
      usage: z
        .object({
          input_tokens: z.number().nonnegative().optional(),
          input_tokens_details: z
            .object({ cached_tokens: z.number().nonnegative().optional() })
            .nullable()
            .optional(),
          output_tokens: z.number().nonnegative().optional(),
          output_tokens_details: z
            .object({ reasoning_tokens: z.number().nonnegative().optional() })
            .nullable()
            .optional(),
          total_tokens: z.number().nonnegative().optional()
        })
        .nullable()
        .optional()
    })
    .optional(),
  // Some gateways send the error event as a plain string instead of an object.
  error: z
    .union([
      z.string().transform((message) => ({ message })),
      z.object({
        message: z.string().optional(),
        type: z.string().nullable().optional(),
        code: z
          .union([z.string(), z.number().transform((value) => String(value))])
          .nullable()
          .optional()
      })
    ])
    .optional(),
  item: z
    .object({
      type: z.string().optional(),
      id: z.string().optional(),
      call_id: z.string().optional(),
      name: z.string().optional(),
      arguments: z.string().optional(),
      encrypted_content: z.string().optional(),
      summary: z.array(SummaryTextSchema).optional()
    })
    .optional()
})
const EncryptedReasoningMetadataSchema = z.object({
  itemId: z.string().optional(),
  id: z.string().optional(),
  reasoningEncryptedContent: z.string().optional(),
  encrypted_content: z.string().optional(),
  summary: z.array(SummaryTextSchema).optional()
})

type OpenAIReasoningInputItem = {
  type: 'reasoning'
  id?: string
  encrypted_content: string
  summary: Array<{ type: 'summary_text'; text: string }>
}
type OpenAIInputItem =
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
type OpenAIResponsesRequest = {
  model: string
  previous_response_id?: string
  instructions?: string
  stream: true
  input: OpenAIInputItem[]
  tool_choice?: 'auto' | 'none'
  tools?: ReturnType<typeof toTools>
  max_output_tokens?: number
  temperature?: number
  top_p?: number
  prompt_cache_key?: string
  prompt_cache_retention?: '24h'
  include?: Array<'reasoning.encrypted_content'>
  reasoning?: { effort: string; summary: 'auto' }
}

function toEncryptedReasoningItem(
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

function toOpenAIInput(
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

interface OpenAIResponsesStrippedAnchor {
  readonly index: number
  readonly responseId: string
  readonly provider?: string
  readonly modelId?: string
}

interface OpenAIResponsesChainPlan {
  readonly previousResponseId: string | null
  readonly anchorIndex?: number
  readonly deltaStartIndex?: number
  readonly strippedAnchors: readonly OpenAIResponsesStrippedAnchor[]
}

function getOpenAIResponsesAnchorId(message: ChatProviderMessage | undefined): string | undefined {
  if (
    message?.role === 'assistant' &&
    message.replay?.provider === 'openai-responses' &&
    message.replay.responseId
  ) {
    return message.replay.responseId
  }
  return undefined
}

function createStrippedAnchor(
  index: number,
  responseId: string,
  provider: string | undefined,
  modelId: string | undefined
): OpenAIResponsesStrippedAnchor {
  if (provider !== undefined && modelId !== undefined) {
    return { index, responseId, provider, modelId }
  }
  if (provider !== undefined) return { index, responseId, provider }
  if (modelId !== undefined) return { index, responseId, modelId }
  return { index, responseId }
}

/**
 * Resolves the effective OpenAI Responses `previous_response_id` continuation chain using
 * the exact `isSameModel` compatibility predicate enforced by `transformMessages`.
 * Incompatible anchors from other providers/models are recorded in `strippedAnchors` while
 * scanning continues backward to find the latest compatible anchor.
 */
function resolveOpenAIResponsesChain(
  messages: readonly ChatProviderMessage[],
  targetModelId?: string
): OpenAIResponsesChainPlan {
  const strippedAnchors: OpenAIResponsesStrippedAnchor[] = []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    const responseId = getOpenAIResponsesAnchorId(message)
    if (responseId === undefined || message?.role !== 'assistant') continue
    if (!isSameModel(message, { targetProvider: 'openai-responses', targetModelId })) {
      strippedAnchors.push(
        createStrippedAnchor(index, responseId, message.provider, message.modelId)
      )
      continue
    }
    return {
      previousResponseId: responseId,
      anchorIndex: index,
      deltaStartIndex: index + 1,
      strippedAnchors
    }
  }
  return {
    previousResponseId: null,
    strippedAnchors
  }
}

function getPreviousResponse(
  messages: readonly ChatProviderMessage[],
  targetModelId?: string
): { historyStart: number; responseId: string } | undefined {
  const plan = resolveOpenAIResponsesChain(messages, targetModelId)
  if (plan.previousResponseId === null || plan.deltaStartIndex === undefined) {
    return undefined
  }
  return {
    historyStart: plan.deltaStartIndex,
    responseId: plan.previousResponseId
  }
}

function toTools(tools: readonly ChatProviderTool[]) {
  return tools.map((tool) => ({
    type: 'function' as const,
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema
  }))
}

function createOpenAIResponsesProvider(
  configuration: OpenAIResponsesConfiguration,
  dependencies: ChatProviderDependencies,
  chatUrl: string
): ChatProvider {
  const responsesUrl = chatUrl
  const negotiate = createRequestNegotiator({
    supportsFallbackAuth: false,
    supportsFallbackThinking: false
  })
  return {
    getProtocolCapabilities: () => ({
      thinkingMode: 'none',
      supportsStatefulContinuation: true,
      continuationRequiresOriginalToolCallIds: true
    }),
    resetNegotiation: () => negotiate.reset(),
    getModelCapabilities: async () => getOptimisticThinkingCapabilities(),
    stream: async ({
      cacheRetention,
      customHeaders,
      extraBody,
      maxTokens,
      messages,
      sessionId,
      temperature,
      toolChoice,
      tools,
      topP,
      thinkingEffort = 'none',
      signal = new AbortController().signal,
      onPerformanceMetrics
    }) => {
      const previousResponse = getPreviousResponse(messages, configuration.modelId)
      // Responses does not inherit instructions through previous_response_id.
      // Read the current system text before trimming provider-owned history.
      const instructions = messages
        .filter((message) => message.role === 'system')
        .flatMap((message) =>
          message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
        )
        .join('\n\n')
      // Responses owns the prior assistant state behind responseId. Re-sending
      // that history would duplicate reasoning and tool calls in the new turn.
      const inputMessages = previousResponse
        ? messages.slice(previousResponse.historyStart)
        : messages
      const promptCacheKey =
        sessionId && cacheRetention !== 'none' ? clampPromptCacheKey(sessionId) : undefined
      const promptCacheRetention = cacheRetention === 'long' ? ('24h' as const) : undefined
      const includeEncryptedReasoning =
        !previousResponse &&
        thinkingEffort !== 'none' &&
        configuration.parameters?.reasoningEnabled !== false
      const features: OptionalRequestFeature[] = []
      if (tools?.length && toolChoice === 'none') features.push('toolChoiceNone')
      if (promptCacheRetention) features.push('promptCacheRetention')
      if (promptCacheKey) features.push('promptCacheKey')
      if (includeEncryptedReasoning) features.push('reasoningEncryptedContent')

      const serializedInput = toOpenAIInput(inputMessages, { includeEncryptedReasoning })
      const mergedHeaders = mergeHeaderRecords(configuration.headers, customHeaders)

      // Responses uses a different stream vocabulary from Chat Completions, so
      // reasoning summaries and output text are parsed from response.* events below.
      const response = await negotiate({
        signal,
        thinkingEffort,
        features,
        attempt: (variant) => {
          const body: OpenAIResponsesRequest = {
            model: configuration.modelId,
            stream: true,
            input: serializedInput
          }
          if (instructions) body.instructions = instructions
          if (previousResponse) body.previous_response_id = previousResponse.responseId
          if (tools?.length) {
            body.tools = toTools(tools)
            if (toolChoice === 'auto') body.tool_choice = 'auto'
            else if (toolChoice === 'none' && !variant.disabledFeatures?.has('toolChoiceNone')) {
              body.tool_choice = 'none'
            }
          }
          if (maxTokens !== undefined) body.max_output_tokens = maxTokens
          const effectiveEffort = variant.thinkingEffortOverride ?? thinkingEffort
          const reasoningEnabled = variant.includeThinking && effectiveEffort !== 'none'
          // Reasoning models reject explicit sampling controls when reasoning is enabled.
          if (!reasoningEnabled) {
            if (temperature !== undefined) body.temperature = temperature
            if (topP !== undefined) body.top_p = topP
          }
          if (promptCacheKey && !variant.disabledFeatures?.has('promptCacheKey')) {
            body.prompt_cache_key = promptCacheKey
          }
          if (promptCacheRetention && !variant.disabledFeatures?.has('promptCacheRetention')) {
            body.prompt_cache_retention = promptCacheRetention
          }
          if (
            includeEncryptedReasoning &&
            !variant.disabledFeatures?.has('reasoningEncryptedContent')
          ) {
            body.include = ['reasoning.encrypted_content']
          }
          if (variant.includeThinking) body.reasoning = { effort: effectiveEffort, summary: 'auto' }

          const headers = createOpenAIRequestHeaders({
            apiKey: configuration.apiKey,
            headers: mergedHeaders,
            sessionId: promptCacheKey
          })
          return dependencies.fetch(responsesUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(applyExtraBody(body, extraBody)),
            signal
          })
        }
      })
      await assertProviderResponse(response, signal)
      const stream = response.body!
      return (async function* (): AsyncIterable<ProviderStreamPart> {
        const text = createTextChunkEmitter(dependencies.createId)
        const reasoning = new Map<number | undefined, ReasoningChunkEmitter>()
        const assembler = createToolCallAssembler(
          'The OpenAI provider returned invalid tool arguments.'
        )
        const calls = new Map<number, { id?: string; name?: string; argumentsJson: string }>()
        let emittedToolCalls = false

        const finishAllReasoning = function* (): Generator<ProviderStreamPart> {
          for (const emitter of reasoning.values()) {
            yield* emitter.finish()
          }
          reasoning.clear()
        }

        const takeReasoningEmitter = (
          outputIndex: number | undefined
        ): ReasoningChunkEmitter | undefined => {
          if (outputIndex !== undefined && reasoning.has(outputIndex)) {
            const emitter = reasoning.get(outputIndex)
            reasoning.delete(outputIndex)
            return emitter
          }
          if (reasoning.has(undefined)) {
            const emitter = reasoning.get(undefined)
            reasoning.delete(undefined)
            return emitter
          }
          if (outputIndex === undefined && reasoning.size === 1) {
            const entry = reasoning.entries().next()
            if (!entry.done) {
              const [key, emitter] = entry.value
              reasoning.delete(key)
              return emitter
            }
          }
          return undefined
        }

        for await (const event of parseSse(stream)) {
          const data = parseEvent(OpenAIEventSchema, 'OpenAI', event.data)
          if (event.event === 'response.reasoning_summary_text.delta' && data.delta) {
            yield* text.finish()
            let emitter = reasoning.get(data.output_index)
            if (!emitter) {
              yield* finishAllReasoning()
              emitter = createReasoningChunkEmitter(dependencies.createId)
              reasoning.set(data.output_index, emitter)
            }
            yield* emitter.emitDelta(data.delta)
          }
          if (event.event === 'response.output_text.delta' && data.delta) {
            yield* finishAllReasoning()
            yield* text.emitDelta(data.delta)
          }
          const outputIndex = data.output_index ?? 0
          if (event.event === 'response.output_item.added' && data.item?.type === 'function_call') {
            const call = {
              id: data.item.call_id,
              name: data.item.name,
              argumentsJson: data.item.arguments ?? ''
            }
            if (call.id && call.name) yield* assembler.start(call.id, call.name)
            calls.set(outputIndex, call)
          }
          if (event.event === 'response.function_call_arguments.delta' && data.delta) {
            const call = calls.get(outputIndex)
            if (call) {
              call.argumentsJson += data.delta
              if (call.id) yield* assembler.delta(call.id, data.delta)
            }
          }
          if (event.event === 'response.output_item.done' && data.item?.type === 'reasoning') {
            let providerMetadata: ProviderMetadata | undefined
            if (data.item.encrypted_content) {
              const openaiMetadata: JsonObject = {
                reasoningEncryptedContent: data.item.encrypted_content
              }
              if (data.item.id) openaiMetadata.itemId = data.item.id
              if (data.item.summary) openaiMetadata.summary = data.item.summary
              providerMetadata = { openai: openaiMetadata }
            }
            const emitter = takeReasoningEmitter(data.output_index)
            if (emitter) {
              yield* emitter.finish(providerMetadata)
            } else if (providerMetadata) {
              yield* finishAllReasoning()
              yield* text.finish()
              const id = dependencies.createId()
              yield { type: 'reasoning-start', id, providerMetadata }
              yield { type: 'reasoning-end', id, providerMetadata }
            }
          }
          if (event.event === 'response.output_item.done' && data.item?.type === 'function_call') {
            const call = calls.get(outputIndex) ?? { argumentsJson: '' }
            call.id = data.item.call_id ?? call.id
            call.name = data.item.name ?? call.name
            if (data.item.arguments !== undefined) call.argumentsJson = data.item.arguments
            if (!call.id || !call.name) throw new ProviderError('incomplete_stream')
            yield* assembler.start(call.id, call.name)
            yield* assembler.completeJson(call.id, call.name, call.argumentsJson)
            emittedToolCalls = true
            calls.delete(outputIndex)
          }
          if (event.event === 'response.completed') {
            if (calls.size > 0) throw new ProviderError('incomplete_stream')
            if (data.response?.usage?.output_tokens !== undefined)
              onPerformanceMetrics?.({ outputTokens: data.response.usage.output_tokens })
            yield* finishAllReasoning()
            yield* text.finish()
            const finish = providerFinish({ reason: emittedToolCalls ? 'tool-calls' : 'stop' })
            if (data.response?.id)
              finish.continuation = { provider: 'openai-responses', responseId: data.response.id }
            const usage = toUsage(data.response?.usage)
            if (usage) finish.usage = usage
            yield finish
            return
          }
          if (event.event === 'response.incomplete') {
            // Native output limits permit continuation, but pending arguments
            // have no executable completion boundary and must remain deltas.
            // Omit continuation when partial tool calls are abandoned so the
            // next turn does not chain previous_response_id onto unanswered calls.
            const hasAbandonedToolCalls = calls.size > 0
            calls.clear()
            yield* finishAllReasoning()
            yield* text.finish()
            const reason = data.response?.incomplete_details?.reason
            const finish = providerFinish({
              reason: reason === 'max_output_tokens' ? 'length' : 'unknown'
            })
            const usage = toUsage(data.response?.usage)
            if (usage) finish.usage = usage
            if (data.response?.id && !hasAbandonedToolCalls)
              finish.continuation = { provider: 'openai-responses', responseId: data.response.id }
            yield finish
            return
          }
          if (event.event === 'error' || event.event === 'response.failed')
            throw providerApiError(data.response?.error ?? data.error ?? data)
        }
        if (calls.size > 0) throw new ProviderError('incomplete_stream')
        throw new ProviderError('incomplete_stream')
      })()
    }
  }
}

function toUsage(
  usage: z.infer<typeof OpenAIEventSchema>['response'] extends infer Response
    ? Response extends { usage?: infer Usage }
      ? Usage
      : undefined
    : undefined
): ProviderUsage | undefined {
  if (!usage) return undefined
  const cachedTokens = usage.input_tokens_details?.cached_tokens
  const reasoningTokens = usage.output_tokens_details?.reasoning_tokens
  const result: ProviderUsage = {}
  if (usage.input_tokens !== undefined)
    result.inputTokens = Math.max(0, usage.input_tokens - (cachedTokens ?? 0))
  if (cachedTokens !== undefined) result.cachedInputTokens = cachedTokens
  if (usage.output_tokens !== undefined) result.outputTokens = usage.output_tokens
  if (reasoningTokens !== undefined) result.reasoningTokens = reasoningTokens
  if (usage.total_tokens !== undefined) result.totalTokens = usage.total_tokens
  return Object.keys(result).length > 0 ? result : undefined
}

export { createOpenAIResponsesProvider, resolveOpenAIResponsesChain }
export type { OpenAIResponsesChainPlan, OpenAIResponsesStrippedAnchor }
