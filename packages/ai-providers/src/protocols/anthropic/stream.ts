import type { JsonValue, ProviderMetadata } from '@mico/protocol'
import * as z from 'zod'
import { ProviderError } from '../../contracts/errors'
import {
  type ProviderFinishReason,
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

const UsageSchema = z.object({
  input_tokens: z.number().nonnegative().optional(),
  output_tokens: z.number().nonnegative().optional(),
  cache_read_input_tokens: z.number().nonnegative().optional(),
  cache_creation_input_tokens: z.number().nonnegative().optional()
})

const EventSchema = z.object({
  index: z.number().int().optional(),
  message: z.object({ usage: UsageSchema.optional() }).optional(),
  content_block: z
    .object({
      type: z.enum(['text', 'thinking', 'redacted_thinking', 'tool_use']),
      id: z.string().optional(),
      name: z.string().optional(),
      input: z.json().optional(),
      text: z.string().optional(),
      thinking: z.string().optional(),
      data: z.string().optional()
    })
    .optional(),
  delta: z
    .object({
      type: z.string().optional(),
      text: z.string().optional(),
      thinking: z.string().optional(),
      signature: z.string().optional(),
      partial_json: z.string().optional(),
      stop_reason: z.string().optional()
    })
    .optional(),
  usage: UsageSchema.optional(),
  error: z
    .object({
      message: z.string().optional(),
      type: z.string().optional(),
      code: z
        .union([z.string(), z.number().transform((value) => String(value))])
        .nullable()
        .optional()
    })
    .optional()
})

function mapStopReason(stopReason: string | undefined): ProviderFinishReason {
  if (stopReason === 'max_tokens') return 'length'
  if (stopReason === 'tool_use') return 'tool-calls'
  if (stopReason === 'refusal' || stopReason === 'sensitive') return 'content-filter'
  return 'stop'
}

type AnthropicStreamOptions = {
  stream: ReadableStream<Uint8Array>
  createId: () => string
  onPerformanceMetrics?: (metrics: ProviderPerformanceMetrics) => void
}

async function* streamAnthropicEvents({
  stream,
  createId,
  onPerformanceMetrics
}: AnthropicStreamOptions): AsyncIterable<ProviderStreamPart> {
  // Anthropic reasoning blocks interleave with text by content-block index,
  // so each block owns a reasoning emitter and text never closes them; only
  // the tool-call lifecycle is shared with the other linear protocols.
  const text = createTextChunkEmitter(createId)
  const assembler = createToolCallAssembler(
    'The Anthropic-compatible provider returned invalid tool arguments.'
  )
  const reasoning = new Map<number, ReasoningChunkEmitter>()
  const redactedReasoning = new Map<number, { id: string; metadata: ProviderMetadata }>()
  const signatures = new Map<number, string>()
  const toolUses = new Map<
    number,
    { id?: string; name?: string; argumentsJson: string; initialInput?: JsonValue }
  >()
  const getReasoningEmitter = (index: number): ReasoningChunkEmitter => {
    const existing = reasoning.get(index)
    if (existing) return existing
    const created = createReasoningChunkEmitter(createId)
    reasoning.set(index, created)
    return created
  }

  let inputTokens: number | undefined
  let outputTokens: number | undefined
  let cachedInputTokens: number | undefined
  let cacheWriteTokens: number | undefined
  const recordUsage = (raw: z.infer<typeof UsageSchema> | undefined): void => {
    if (!raw) return
    if (raw.input_tokens !== undefined) inputTokens = raw.input_tokens
    if (raw.output_tokens !== undefined) {
      outputTokens = raw.output_tokens
      onPerformanceMetrics?.({ outputTokens: raw.output_tokens })
    }
    if (raw.cache_read_input_tokens !== undefined) cachedInputTokens = raw.cache_read_input_tokens
    if (raw.cache_creation_input_tokens !== undefined)
      cacheWriteTokens = raw.cache_creation_input_tokens
  }

  let stopReason: string | undefined
  let completed = false
  for await (const event of parseSse(stream)) {
    if (event.data === '[DONE]') {
      if (toolUses.size > 0) throw new ProviderError('incomplete_stream')
      break
    }
    const parsed = parseEvent(EventSchema, 'Anthropic-compatible', event.data)
    if (parsed.error) throw providerApiError(parsed.error)
    recordUsage(parsed.message?.usage)
    recordUsage(parsed.usage)
    if (event.event === 'message_delta') stopReason = parsed.delta?.stop_reason
    const index = parsed.index ?? 0
    if (event.event === 'content_block_start' && parsed.content_block?.type === 'thinking') {
      const emitter = getReasoningEmitter(index)
      if (parsed.content_block.thinking) yield* emitter.emitDelta(parsed.content_block.thinking)
    }
    if (
      event.event === 'content_block_start' &&
      parsed.content_block?.type === 'redacted_thinking' &&
      parsed.content_block.data !== undefined
    ) {
      const id = createId()
      const metadata: ProviderMetadata = {
        anthropic: { redactedData: parsed.content_block.data, redacted: true }
      }
      redactedReasoning.set(index, { id, metadata })
      yield { type: 'reasoning-start', id, providerMetadata: metadata }
    }
    if (
      event.event === 'content_block_delta' &&
      parsed.delta?.type === 'thinking_delta' &&
      parsed.delta.thinking
    )
      yield* getReasoningEmitter(index).emitDelta(parsed.delta.thinking)
    if (
      event.event === 'content_block_delta' &&
      parsed.delta?.type === 'signature_delta' &&
      parsed.delta.signature
    )
      signatures.set(index, (signatures.get(index) ?? '') + parsed.delta.signature)
    if (
      event.event === 'content_block_delta' &&
      parsed.delta?.type === 'text_delta' &&
      parsed.delta.text
    )
      yield* text.emitDelta(parsed.delta.text)
    if (event.event === 'content_block_start' && parsed.content_block?.type === 'tool_use') {
      const toolUse = {
        id: parsed.content_block.id,
        name: parsed.content_block.name,
        argumentsJson: '',
        initialInput: parsed.content_block.input
      }
      toolUses.set(index, toolUse)
      if (toolUse.id && toolUse.name) yield* assembler.start(toolUse.id, toolUse.name)
    }
    if (event.event === 'content_block_delta' && parsed.delta?.type === 'input_json_delta') {
      const tool = toolUses.get(index)
      const delta = parsed.delta.partial_json ?? ''
      if (tool) {
        tool.argumentsJson += delta
        if (tool.id && delta) yield* assembler.delta(tool.id, delta)
      }
    }
    if (event.event === 'content_block_stop') {
      const redacted = redactedReasoning.get(index)
      if (redacted) {
        redactedReasoning.delete(index)
        yield {
          type: 'reasoning-end',
          id: redacted.id,
          providerMetadata: redacted.metadata
        }
      }
      const signature = signatures.get(index)
      yield* reasoning
        .get(index)
        ?.finish(
          signature ? ({ anthropic: { signature } } satisfies ProviderMetadata) : undefined
        ) ?? []
      const tool = toolUses.get(index)
      if (tool) {
        if (!tool.id || !tool.name) throw new ProviderError('incomplete_stream')
        if (!tool.argumentsJson && tool.initialInput === undefined)
          throw new ProviderError('incomplete_stream')
        const argumentsJson = tool.argumentsJson || JSON.stringify(tool.initialInput)
        yield* assembler.start(tool.id, tool.name)
        yield* assembler.completeJson(tool.id, tool.name, argumentsJson)
        toolUses.delete(index)
      }
    }
    if (event.event === 'error') throw providerApiError(parsed.error)
    if (event.event === 'message_stop') {
      completed = true
      if (toolUses.size > 0) throw new ProviderError('incomplete_stream')
      break
    }
  }
  if (toolUses.size > 0) throw new ProviderError('incomplete_stream')
  if (!completed) throw new ProviderError('incomplete_stream')
  for (const redacted of redactedReasoning.values()) {
    yield {
      type: 'reasoning-end',
      id: redacted.id,
      providerMetadata: redacted.metadata
    }
  }
  for (const [index, emitter] of reasoning) {
    const signature = signatures.get(index)
    yield* emitter.finish(signature !== undefined ? { anthropic: { signature } } : undefined)
  }
  yield* text.finish()

  const finish = providerFinish({ reason: mapStopReason(stopReason) })
  if (
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    cachedInputTokens !== undefined ||
    cacheWriteTokens !== undefined
  ) {
    const usage: ProviderUsage = {}
    if (inputTokens !== undefined) usage.inputTokens = inputTokens
    if (outputTokens !== undefined) usage.outputTokens = outputTokens
    if (cachedInputTokens !== undefined) usage.cachedInputTokens = cachedInputTokens
    if (cacheWriteTokens !== undefined) usage.cacheWriteTokens = cacheWriteTokens
    usage.totalTokens =
      (inputTokens ?? 0) + (cachedInputTokens ?? 0) + (cacheWriteTokens ?? 0) + (outputTokens ?? 0)
    finish.usage = usage
  }
  if (signatures.size > 0) {
    const reasoningSignatures: Record<string, string> = {}
    for (const [index, signature] of signatures) reasoningSignatures[String(index)] = signature
    finish.continuation = { provider: 'anthropic-compatible', reasoningSignatures }
  }
  // `max_tokens` is an incomplete response, not a successful finish.
  // The main-process runner consumes this signal and performs one bounded continuation.
  yield finish
}

export { streamAnthropicEvents }
