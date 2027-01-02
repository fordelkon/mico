import * as z from 'zod'
import { ProviderError } from '../../contracts/errors'
import {
  type ProviderFinishReason,
  type ProviderPerformanceMetrics,
  type ProviderStreamPart,
  type ProviderUsage,
  providerFinish
} from '../../contracts/stream'
import { createStreamSequencer } from '../../streaming/chunk-emitters'
import { createTaggedThinkingExtractor } from '../../streaming/tagged-thinking'
import { createToolCallAssembler } from '../../streaming/tool-calls'
import { parseEvent, parseSse } from '../../streaming/wire-codec'
import { providerApiError } from '../../transport/http-errors'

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
export const EventSchema = z.object({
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

export function toOpenAICompatibleUsage(
  usage: z.infer<typeof EventSchema>['usage']
): ProviderUsage | undefined {
  if (!usage) return undefined
  const cachedTokens = usage.prompt_tokens_details?.cached_tokens
  const cacheWriteTokens =
    usage.cache_creation_input_tokens ??
    usage.cache_write_tokens ??
    usage.prompt_tokens_details?.cache_creation_input_tokens ??
    usage.prompt_tokens_details?.cache_write_tokens
  const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens
  const result: ProviderUsage = {}
  if (usage.prompt_tokens !== undefined) {
    result.inputTokens = Math.max(
      0,
      usage.prompt_tokens - (cachedTokens ?? 0) - (cacheWriteTokens ?? 0)
    )
  }
  if (cachedTokens !== undefined) result.cachedInputTokens = cachedTokens
  if (cacheWriteTokens !== undefined) result.cacheWriteTokens = cacheWriteTokens
  if (usage.completion_tokens !== undefined) result.outputTokens = usage.completion_tokens
  if (reasoningTokens !== undefined) result.reasoningTokens = reasoningTokens
  if (usage.total_tokens !== undefined) result.totalTokens = usage.total_tokens
  return Object.keys(result).length > 0 ? result : undefined
}

export function pickReasoningDelta(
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

function mapFinishReason(nativeFinishReason: string): ProviderFinishReason {
  if (nativeFinishReason === 'length') return 'length'
  if (nativeFinishReason === 'content_filter') return 'content-filter'
  if (nativeFinishReason === 'tool_calls') return 'tool-calls'
  if (nativeFinishReason === 'stop') return 'stop'
  return 'unknown'
}

export interface OpenAICompatibleStreamOptions {
  createId: () => string
  onPerformanceMetrics?: (metrics: ProviderPerformanceMetrics) => void
}

export async function* streamOpenAICompatibleEvents(
  stream: ReadableStream<Uint8Array>,
  options: OpenAICompatibleStreamOptions
): AsyncIterable<ProviderStreamPart> {
  const { createId, onPerformanceMetrics } = options
  const seq = createStreamSequencer(createId)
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
    if (parsed.usage?.completion_tokens !== undefined) {
      onPerformanceMetrics?.({ outputTokens: parsed.usage.completion_tokens })
    }
    const chunkUsage = toOpenAICompatibleUsage(parsed.usage)
    if (chunkUsage) latestUsage = chunkUsage
    const delta = parsed.choices?.[0]?.delta
    const nativeFinishReason = parsed.choices?.find(
      (choice) => choice.finish_reason !== null && choice.finish_reason !== undefined
    )?.finish_reason
    if (nativeFinishReason) {
      completed = true
      finishReason = mapFinishReason(nativeFinishReason)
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
        for (const inputTextDelta of current.pendingDeltas) {
          yield* assembler.delta(current.id, inputTextDelta)
        }
        current.pendingDeltas = []
      }
      if (call.function?.arguments) {
        current.argumentsJson += call.function.arguments
        if (current.id && isStarted) {
          yield* assembler.delta(current.id, call.function.arguments)
        } else {
          current.pendingDeltas.push(call.function.arguments)
        }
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
}
