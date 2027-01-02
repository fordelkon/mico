import * as z from 'zod'
import { ProviderError } from '../../contracts/errors'
import {
  type ProviderPerformanceMetrics,
  type ProviderStreamPart,
  type ProviderUsage,
  providerFinish
} from '../../contracts/stream'
import { createStreamSequencer } from '../../streaming/chunk-emitters'
import { createToolCallAssembler } from '../../streaming/tool-calls'
import { parseNdjson } from '../../streaming/wire-codec'
import { providerApiError } from '../../transport/http-errors'

const ChunkSchema = z.object({
  message: z
    .object({
      content: z.string().optional(),
      thinking: z.string().optional(),
      tool_calls: z
        .array(
          z.object({
            id: z.string().optional(),
            function: z.object({
              name: z.string(),
              arguments: z.json()
            })
          })
        )
        .optional()
    })
    .optional(),
  done: z.boolean().optional(),
  done_reason: z.string().optional(),
  prompt_eval_count: z.number().nonnegative().optional(),
  eval_count: z.number().nonnegative().optional(),
  eval_duration: z.number().positive().optional(),
  error: z.string().optional()
})

type OllamaStreamOptions = {
  stream: ReadableStream<Uint8Array>
  createId: () => string
  onPerformanceMetrics?: (metrics: ProviderPerformanceMetrics) => void
}

async function* streamOllamaEvents({
  stream,
  createId,
  onPerformanceMetrics
}: OllamaStreamOptions): AsyncIterable<ProviderStreamPart> {
  const seq = createStreamSequencer(createId)
  const assembler = createToolCallAssembler('The Ollama provider returned invalid tool arguments.')
  let finishReason: 'length' | 'stop' | 'unknown' = 'stop'
  let completed = false
  let usage: ProviderUsage | undefined
  for await (const value of parseNdjson(stream)) {
    const parsed = ChunkSchema.safeParse(value)
    if (!parsed.success) throw new ProviderError('provider')
    if (parsed.data.error) throw providerApiError(parsed.data.error)
    if (parsed.data.message?.thinking) yield* seq.emitReasoning(parsed.data.message.thinking)
    if (parsed.data.message?.content) yield* seq.emitText(parsed.data.message.content)
    for (const call of parsed.data.message?.tool_calls ?? []) {
      const toolCallId = call.id ?? createId()
      yield* assembler.start(toolCallId, call.function.name)
      yield* assembler.completeValue(toolCallId, call.function.name, call.function.arguments)
    }
    if (parsed.data.done) {
      completed = true
      finishReason =
        parsed.data.done_reason === 'length'
          ? 'length'
          : parsed.data.done_reason === 'stop' || !parsed.data.done_reason
            ? 'stop'
            : 'unknown'
      if (parsed.data.prompt_eval_count !== undefined || parsed.data.eval_count !== undefined) {
        const nextUsage: ProviderUsage = {}
        if (parsed.data.prompt_eval_count !== undefined)
          nextUsage.inputTokens = parsed.data.prompt_eval_count
        if (parsed.data.eval_count !== undefined) nextUsage.outputTokens = parsed.data.eval_count
        nextUsage.totalTokens = (parsed.data.prompt_eval_count ?? 0) + (parsed.data.eval_count ?? 0)
        usage = nextUsage
      }
      if (parsed.data.eval_count !== undefined) {
        const metrics: ProviderPerformanceMetrics = {
          outputTokens: parsed.data.eval_count
        }
        if (parsed.data.eval_duration !== undefined)
          metrics.tokensPerSecond =
            (parsed.data.eval_count * 1_000_000_000) / parsed.data.eval_duration
        onPerformanceMetrics?.(metrics)
      }
      break
    }
  }
  if (!completed) throw new ProviderError('incomplete_stream')
  yield* seq.finish()
  const finish = providerFinish({ reason: finishReason })
  if (usage) finish.usage = usage
  yield finish
}

export { streamOllamaEvents }
