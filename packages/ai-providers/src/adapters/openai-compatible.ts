import * as z from 'zod'

import type {
  ChatProvider,
  ChatProviderConfiguration,
  ChatProviderDependencies,
  ChatProviderMessage,
  ChatProviderReasoningPart,
  ChatProviderTool,
  ProviderFinishReason,
  ProviderStreamPart,
  ProviderUsage
} from '../provider/contracts'
import { providerFinish } from '../provider/contracts'
import { clampPromptCacheKey } from '../replay/identifiers'
import { parseEvent } from '../streaming/event-parse'
import { createStreamSequencer } from '../streaming/sequencer'
import { parseSse } from '../streaming/sse'
import { createTaggedThinkingExtractor } from '../streaming/tagged-thinking'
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

type OpenAICompatibleConfiguration = Extract<
  ChatProviderConfiguration,
  { provider: 'openai-compatible' }
>
type OpenAICompatibleRequest = {
  model: string
  messages: ReturnType<typeof toMessages>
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
  tools?: Array<{
    type: 'function'
    function: {
      name: string
      description: string
      parameters: ChatProviderTool['inputSchema']
    }
  }>
}
const optionalCount = z
  .number()
  .nonnegative()
  .nullable()
  .optional()
  .transform((value) => value ?? undefined)
const optionalGatewayCount = z
  .number()
  .finite()
  .nonnegative()
  .nullable()
  .optional()
  .catch(undefined)
  .transform((value) => value ?? undefined)

// Compatible servers disagree on documented shapes: reasoning fields arrive as
// null, single tool calls omit the index, multimodal servers stream content as
// parts, and gateways send in-stream errors as a plain string. Accept those
// variants instead of failing the stream.
const EventSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z
              .union([
                z.string(),
                z
                  .array(z.object({ text: z.string().optional() }))
                  .transform((parts) => parts.map((part) => part.text ?? '').join(''))
              ])
              .nullable()
              .optional()
              .transform((content) => content ?? undefined),
            reasoning: z.string().nullable().optional(),
            reasoning_content: z.string().nullable().optional(),
            reasoning_text: z.string().nullable().optional(),
            tool_calls: z
              .array(
                z.object({
                  // Only merges concurrent anonymous calls, which no known
                  // compatible server emits alongside an omitted index.
                  index: z.number().int().optional(),
                  id: z.string().optional(),
                  function: z
                    .object({ name: z.string().optional(), arguments: z.string().optional() })
                    .optional()
                })
              )
              .optional()
          })
          .nullable()
          .optional(),
        finish_reason: z.string().nullable().optional()
      })
    )
    .nullable()
    .optional(),
  usage: z
    .object({
      prompt_tokens: optionalCount,
      completion_tokens: optionalCount,
      total_tokens: optionalCount,
      cache_creation_input_tokens: optionalGatewayCount,
      cache_write_tokens: optionalGatewayCount,
      prompt_tokens_details: z
        .object({
          cached_tokens: optionalCount,
          cache_creation_input_tokens: optionalGatewayCount,
          cache_write_tokens: optionalGatewayCount
        })
        .nullable()
        .optional(),
      completion_tokens_details: z.object({ reasoning_tokens: optionalCount }).nullable().optional()
    })
    .nullable()
    .optional(),
  error: z
    .union([
      z.string().transform((message) => ({ message })),
      z.object({
        message: z.string().optional(),
        code: z
          .union([z.string(), z.number().transform((value) => String(value))])
          .nullable()
          .optional(),
        type: z.string().nullable().optional()
      })
    ])
    .optional()
})

type OpenAICompatibleAssistantMessage = {
  role: 'assistant'
  content: string | null
  reasoning_content?: string
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
}
type OpenAICompatibleMessage =
  | { role: 'system' | 'user'; content: string }
  | OpenAICompatibleAssistantMessage
  | { role: 'tool'; tool_call_id: string; content: string }

function toMessages(messages: readonly ChatProviderMessage[]): OpenAICompatibleMessage[] {
  const result: OpenAICompatibleMessage[] = []
  for (const message of messages) {
    if (message.role === 'tool') {
      for (const part of message.parts)
        if (part.type === 'tool-result')
          result.push({ role: 'tool', tool_call_id: part.toolCallId, content: part.output })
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
        if (hasReasoningMetadata && reasoningText)
          assistantMessage.reasoning_content = reasoningText
        result.push(assistantMessage)
      }
      continue
    }
    if (content) result.push({ role: message.role, content })
  }
  return result
}

function toTools(tools: readonly ChatProviderTool[]) {
  return tools.map((tool) => ({
    type: 'function' as const,
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema }
  }))
}

function toUsage(usage: z.infer<typeof EventSchema>['usage']): ProviderUsage | undefined {
  if (!usage) return undefined
  const cachedTokens = usage.prompt_tokens_details?.cached_tokens
  const cacheWriteTokens =
    usage.cache_creation_input_tokens ??
    usage.cache_write_tokens ??
    usage.prompt_tokens_details?.cache_creation_input_tokens ??
    usage.prompt_tokens_details?.cache_write_tokens
  const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens
  const result: ProviderUsage = {}
  if (usage.prompt_tokens !== undefined)
    result.inputTokens = Math.max(
      0,
      usage.prompt_tokens - (cachedTokens ?? 0) - (cacheWriteTokens ?? 0)
    )
  if (cachedTokens !== undefined) result.cachedInputTokens = cachedTokens
  if (cacheWriteTokens !== undefined) result.cacheWriteTokens = cacheWriteTokens
  if (usage.completion_tokens !== undefined) result.outputTokens = usage.completion_tokens
  if (reasoningTokens !== undefined) result.reasoningTokens = reasoningTokens
  if (usage.total_tokens !== undefined) result.totalTokens = usage.total_tokens
  return Object.keys(result).length > 0 ? result : undefined
}

function pickReasoningDelta(
  delta:
    | {
        reasoning_content?: string | null
        reasoning?: string | null
        reasoning_text?: string | null
      }
    | null
    | undefined
): string | undefined {
  if (!delta) return undefined
  // Some gateways (such as chutes.ai) mirror reasoning across multiple alias
  // fields in the same delta chunk or leave an earlier alias empty. Pick the
  // first non-empty string so reasoning is neither dropped nor emitted twice.
  for (const candidate of [delta.reasoning_content, delta.reasoning, delta.reasoning_text]) {
    if (candidate) return candidate
  }
  return undefined
}

function createOpenAICompatibleProvider(
  configuration: OpenAICompatibleConfiguration,
  dependencies: ChatProviderDependencies,
  chatUrl: string
): ChatProvider {
  const negotiate = createRequestNegotiator({
    supportsFallbackAuth: false,
    supportsFallbackThinking: false
  })
  return {
    getProtocolCapabilities: () => ({
      thinkingMode: 'none',
      supportsStatefulContinuation: false,
      continuationRequiresOriginalToolCallIds: false
    }),
    resetNegotiation: () => negotiate.reset(),
    getModelCapabilities: async () => getOptimisticThinkingCapabilities(),
    stream: async ({
      cacheRetention,
      collectPerformanceMetrics,
      customHeaders,
      extraBody,
      frequencyPenalty,
      maxTokens,
      messages,
      presencePenalty,
      seed,
      sessionId,
      stopSequences,
      temperature,
      toolChoice,
      tools,
      topP,
      thinkingEffort = 'none',
      useMaxCompletionTokens,
      signal = new AbortController().signal,
      onPerformanceMetrics
    }) => {
      const serializedMessages = toMessages(messages)
      const serializedTools = tools?.length ? toTools(tools) : undefined
      const promptCacheKey =
        sessionId && cacheRetention !== 'none' ? clampPromptCacheKey(sessionId) : undefined
      const includeUsage = collectPerformanceMetrics === true
      const headers = createOpenAIRequestHeaders({
        apiKey: configuration.apiKey,
        headers: mergeHeaderRecords(configuration.headers, customHeaders),
        sessionId: promptCacheKey
      })
      const features: OptionalRequestFeature[] = []
      if (serializedTools && toolChoice === 'none') features.push('toolChoiceNone')
      if (includeUsage) features.push('streamOptions')
      if (promptCacheKey) features.push('promptCacheKey')

      const response = await negotiate({
        signal,
        thinkingEffort,
        features,
        attempt: (variant) => {
          const body: OpenAICompatibleRequest = {
            model: configuration.modelId,
            messages: serializedMessages,
            stream: true
          }
          if (serializedTools) {
            body.tools = serializedTools
            if (toolChoice === 'auto') body.tool_choice = 'auto'
            else if (toolChoice === 'none' && !variant.disabledFeatures?.has('toolChoiceNone')) {
              body.tool_choice = 'none'
            }
          }
          if (includeUsage && !variant.disabledFeatures?.has('streamOptions'))
            body.stream_options = { include_usage: true }
          if (maxTokens !== undefined) {
            if (useMaxCompletionTokens) body.max_completion_tokens = maxTokens
            else body.max_tokens = maxTokens
          }
          const effectiveEffort = variant.thinkingEffortOverride ?? thinkingEffort
          const reasoningEnabled = variant.includeThinking && effectiveEffort !== 'none'
          // Reasoning models reject explicit sampling controls when reasoning is enabled.
          if (!reasoningEnabled) {
            if (temperature !== undefined) body.temperature = temperature
            if (topP !== undefined) body.top_p = topP
          }
          if (frequencyPenalty !== undefined) body.frequency_penalty = frequencyPenalty
          if (presencePenalty !== undefined) body.presence_penalty = presencePenalty
          if (stopSequences?.length) body.stop = [...stopSequences]
          if (seed !== undefined) body.seed = seed
          if (promptCacheKey && !variant.disabledFeatures?.has('promptCacheKey'))
            body.prompt_cache_key = promptCacheKey
          if (variant.includeThinking) body.reasoning_effort = effectiveEffort
          return dependencies.fetch(chatUrl, {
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
        const seq = createStreamSequencer(dependencies.createId)
        const assembler = createToolCallAssembler(
          'The OpenAI-compatible provider returned invalid tool arguments.'
        )
        const tagged = createTaggedThinkingExtractor()
        const toolCalls = new Map<
          number,
          {
            id?: string
            name?: string
            argumentsJson: string
            pendingDeltas: string[]
          }
        >()
        let finishReason: ProviderFinishReason = 'stop'
        let completed = false
        let latestUsage: ProviderUsage | undefined
        for await (const event of parseSse(stream)) {
          if (event.data === '[DONE]') {
            if (toolCalls.size > 0) throw new ProviderError('incomplete_stream')
            break
          }
          const parsed = parseEvent(EventSchema, 'OpenAI-compatible', event.data)
          if (parsed.error) throw providerApiError(parsed.error)
          if (parsed.usage?.completion_tokens !== undefined)
            onPerformanceMetrics?.({ outputTokens: parsed.usage.completion_tokens })
          const chunkUsage = toUsage(parsed.usage)
          if (chunkUsage) latestUsage = chunkUsage
          const delta = parsed.choices?.[0]?.delta
          const nativeFinishReason = parsed.choices?.find(
            (choice) => choice.finish_reason !== null && choice.finish_reason !== undefined
          )?.finish_reason
          if (nativeFinishReason) {
            completed = true
            finishReason =
              nativeFinishReason === 'length'
                ? 'length'
                : nativeFinishReason === 'content_filter'
                  ? 'content-filter'
                  : nativeFinishReason === 'tool_calls'
                    ? 'tool-calls'
                    : nativeFinishReason === 'stop'
                      ? 'stop'
                      : 'unknown'
          }
          const nativeReasoning = pickReasoningDelta(delta)
          // Compatible servers disagree on the reasoning field name, while the
          // application deliberately has one reasoning stream representation.
          if (nativeReasoning) yield* seq.emitReasoning(nativeReasoning)
          for (const part of tagged.push(delta?.content ?? '')) {
            if (part.type === 'reasoning') yield* seq.emitReasoning(part.delta)
            else yield* seq.emitText(part.delta)
          }
          for (const call of delta?.tool_calls ?? []) {
            const callIndex = call.index ?? 0
            const current = toolCalls.get(callIndex) ?? {
              argumentsJson: '',
              pendingDeltas: []
            }
            if (call.id) current.id = call.id
            if (call.function?.name) current.name = call.function.name
            const isStarted = Boolean(current.id && current.name)
            if (current.id && current.name) {
              // assembler.start is idempotent, so it can run on every delta once
              // the id and name are known; buffered deltas flush right after it.
              yield* assembler.start(current.id, current.name)
              for (const inputTextDelta of current.pendingDeltas)
                yield* assembler.delta(current.id, inputTextDelta)
              current.pendingDeltas = []
            }
            if (call.function?.arguments) {
              current.argumentsJson += call.function.arguments
              if (current.id && isStarted)
                yield* assembler.delta(current.id, call.function.arguments)
              else current.pendingDeltas.push(call.function.arguments)
            }
            toolCalls.set(callIndex, current)
          }
          if (parsed.choices?.some((choice) => choice.finish_reason === 'tool_calls')) {
            for (const call of toolCalls.values()) {
              if (!call.id || !call.name) throw new ProviderError('incomplete_stream')
              yield* assembler.start(call.id, call.name)
              yield* assembler.completeJson(call.id, call.name, call.argumentsJson)
            }
            toolCalls.clear()
          } else if (parsed.choices?.some((choice) => choice.finish_reason === 'length')) {
            // Native output limits permit continuation, but partial tool arguments
            // have no executable completion boundary and must remain deltas.
            toolCalls.clear()
          }
        }
        if (toolCalls.size > 0) throw new ProviderError('incomplete_stream')
        if (!completed) throw new ProviderError('incomplete_stream')
        for (const part of tagged.finish()) {
          if (part.type === 'reasoning') yield* seq.emitReasoning(part.delta)
          else yield* seq.emitText(part.delta)
        }
        yield* seq.finish()
        const finish = providerFinish({ reason: finishReason })
        if (latestUsage) finish.usage = latestUsage
        yield finish
      })()
    }
  }
}

export { createOpenAICompatibleProvider }
