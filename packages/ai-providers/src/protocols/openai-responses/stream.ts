import type { JsonObject, ProviderMetadata } from '@mico/protocol'
import * as z from 'zod'
import { ProviderError } from '../../contracts/errors'
import {
  type ProviderPerformanceMetrics,
  type ProviderStreamPart,
  type ProviderUsage,
  providerFinish
} from '../../contracts/stream'
import {
  createReasoningChunkEmitter,
  createTextChunkEmitter,
  type ReasoningChunkEmitter
} from '../../streaming/chunk-emitters'
import { createToolCallAssembler } from '../../streaming/tool-calls'
import { parseEvent, parseSse } from '../../streaming/wire-codec'
import { providerApiError } from '../../transport/http-errors'

export const SummaryTextSchema = z.object({
  type: z.literal('summary_text'),
  text: z.string()
})

const OpenAIResponsesUsageSchema = z.object({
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

export const OpenAIEventSchema = z.object({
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
      usage: OpenAIResponsesUsageSchema.nullable().optional()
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

export function toOpenAIResponsesUsage(
  usage: z.infer<typeof OpenAIResponsesUsageSchema> | null | undefined
): ProviderUsage | undefined {
  if (!usage) return undefined
  const cachedTokens = usage.input_tokens_details?.cached_tokens
  const reasoningTokens = usage.output_tokens_details?.reasoning_tokens
  const result: ProviderUsage = {}
  if (usage.input_tokens !== undefined) {
    result.inputTokens = Math.max(0, usage.input_tokens - (cachedTokens ?? 0))
  }
  if (cachedTokens !== undefined) result.cachedInputTokens = cachedTokens
  if (usage.output_tokens !== undefined) result.outputTokens = usage.output_tokens
  if (reasoningTokens !== undefined) result.reasoningTokens = reasoningTokens
  if (usage.total_tokens !== undefined) result.totalTokens = usage.total_tokens
  return Object.keys(result).length > 0 ? result : undefined
}

export interface OpenAIResponsesStreamOptions {
  createId: () => string
  onPerformanceMetrics?: (metrics: ProviderPerformanceMetrics) => void
}

export async function* streamOpenAIResponsesEvents(
  stream: ReadableStream<Uint8Array>,
  options: OpenAIResponsesStreamOptions
): AsyncIterable<ProviderStreamPart> {
  const { createId, onPerformanceMetrics } = options
  const text = createTextChunkEmitter(createId)
  const reasoning = new Map<number | undefined, ReasoningChunkEmitter>()
  const assembler = createToolCallAssembler('The OpenAI provider returned invalid tool arguments.')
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

  // Responses uses a different stream vocabulary from Chat Completions, so
  // reasoning summaries and output text are parsed from response.* events.
  for await (const event of parseSse(stream)) {
    const data = parseEvent(OpenAIEventSchema, 'OpenAI', event.data)
    if (event.event === 'response.reasoning_summary_text.delta' && data.delta) {
      yield* text.finish()
      let emitter = reasoning.get(data.output_index)
      if (!emitter) {
        yield* finishAllReasoning()
        emitter = createReasoningChunkEmitter(createId)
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
        const id = createId()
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
      if (data.response?.usage?.output_tokens !== undefined) {
        onPerformanceMetrics?.({ outputTokens: data.response.usage.output_tokens })
      }
      yield* finishAllReasoning()
      yield* text.finish()
      const finish = providerFinish({ reason: emittedToolCalls ? 'tool-calls' : 'stop' })
      if (data.response?.id) {
        finish.continuation = { provider: 'openai-responses', responseId: data.response.id }
      }
      const usage = toOpenAIResponsesUsage(data.response?.usage)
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
      const usage = toOpenAIResponsesUsage(data.response?.usage)
      if (usage) finish.usage = usage
      if (data.response?.id && !hasAbandonedToolCalls) {
        finish.continuation = { provider: 'openai-responses', responseId: data.response.id }
      }
      yield finish
      return
    }
    if (event.event === 'error' || event.event === 'response.failed') {
      throw providerApiError(data.response?.error ?? data.error ?? data)
    }
  }
  throw new ProviderError('incomplete_stream')
}
